// @ts-check

// This library is meant to be called from service workers, so we include
// webworker types and exclude DOM types (which don't exist in service workers)
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />
/// <reference path="./typedefs.js" />

import {
  getHeader,
  getAllHeaders,
  isFresh,
  isStale,
  addTimestamp,
  getInferredInvalidationPaths,
  getStrategy,
  getTTL,
  getStaleTTL,
  matchesScope,
  matchesClearCacheOnRequest,
  invalidateCache,
  clearCache,
  validateConfig,
  isOlderThanMaxAge,
  cleanupOldCacheEntries,
  setLoggingLevel,
  logInfo,
  logVerbose
} from "./helpers.js";
import {
  CACHE_CLEAR_HEADER,
  CACHE_INVALIDATE_HEADER,
  CACHE_TTL_HEADER
} from "./headers.js";

/**
 * Cache-clear session state shared by every handler that uses the same cacheName.
 * @typedef {object} CacheClearState
 * @property {number} cacheGeneration - Incremented on every cache clear so in-flight GETs can detect a session change
 * @property {number} activeCacheClears - Number of shouldClearCache requests currently in flight for this cache
 */

/** @type {Map<string, CacheClearState>} */
const cacheClearStateByName = new Map();

/**
 * Return the shared clear/generation state for a cache name, creating it on first use.
 * @param {string} cacheName
 * @returns {CacheClearState}
 */
function getCacheClearState(cacheName) {
  let state = cacheClearStateByName.get(cacheName);
  if (!state) {
    state = { cacheGeneration: 0, activeCacheClears: 0 };
    cacheClearStateByName.set(cacheName, state);
  }
  return state;
}

/**
 * Creates a request handler function for service worker fetch events.
 * The handler implements HTTP caching with configurable strategies (cache-first, network-first, stale-while-revalidate),
 * automatic cache invalidation for mutations, and periodic cache cleanup. Only handles same-origin GET requests
 * that match the configured scope.
 *
 * @param {HandleRequestConfig} config - Configuration options including cache name, scope, default strategy, and TTL settings
 * @returns {(event: FetchEvent) => Promise<Response> | null} Request handler function that can be used in service worker fetch event listeners
 */
export function createHandleRequest(config) {
  validateConfig(config);

  // Set defaults
  const cacheName = config.cacheName;
  const scope = config.scope || [];
  const defaultStrategy = /** @type {CacheStrategy} */ (
    config.defaultStrategy || "cache-first"
  );
  const defaultTTLSeconds = config.defaultTTLSeconds ?? 300;
  const defaultStaleTTLSeconds = config.defaultStaleTTLSeconds ?? 3600;
  const maxCacheAgeSeconds = config.maxCacheAgeSeconds ?? 7200;
  const inferInvalidation = config.inferInvalidation ?? true;
  const clearCacheRequests = config.clearCacheRequests ?? [];
  const customFetch = config.customFetch || fetch;
  const loggingLevel = config.loggingLevel ?? "none";

  // Set module-level logging state
  setLoggingLevel(loggingLevel);

  // Track fetch counter for periodic cleanup
  let fetchCounter = 0;

  // Shared across handlers that use this cacheName so a clear on one handler
  // invalidates in-flight GETs on another handler writing to the same cache.
  const cacheClearState = getCacheClearState(cacheName);

  /**
   * Whether cache reads and writes for a GET still belong to the current session.
   * @param {number} requestGeneration - cacheGeneration captured when the GET started
   * @returns {boolean}
   */
  function isCacheGenerationCurrent(requestGeneration) {
    return (
      cacheClearState.activeCacheClears === 0 &&
      cacheClearState.cacheGeneration === requestGeneration
    );
  }

  /**
   * Cache a successful network response when no clear started or finished during the GET.
   * Re-opens the cache so the write targets cacheName after a concurrent clear.
   * @param {Request} request
   * @param {Response} networkResponse
   * @param {number} requestGeneration - cacheGeneration captured when the GET started
   * @returns {Promise<void>}
   */
  async function putCachedResponseIfCurrent(
    request,
    networkResponse,
    requestGeneration
  ) {
    if (!networkResponse.ok || !isCacheGenerationCurrent(requestGeneration)) {
      return;
    }

    const responseToCache = addTimestamp(networkResponse.clone());
    const cache = await caches.open(cacheName);
    if (!isCacheGenerationCurrent(requestGeneration)) {
      return;
    }
    await cache.put(request, responseToCache);
  }

  /**
   * Service worker fetch event handler that implements HTTP caching strategies.
   * Handles cache invalidation for mutations, implements cache-first/network-first/stale-while-revalidate
   * strategies for GET requests, and performs automatic cache cleanup.
   *
   * @param {FetchEvent} event - The fetch event from the service worker
   * @returns {Promise<Response> | null} The cached or fetched response, or null if request shouldn't be handled
   */
  return function handleRequest(event) {
    const request = event.request;
    const url = request.url;
    const method = request.method;
    const headers = request.headers;

    // Handle cache clearing - header presence or clearCacheRequests match triggers cache clear
    const shouldClearCache =
      getHeader(headers, CACHE_CLEAR_HEADER) !== null ||
      (clearCacheRequests.length > 0 &&
        matchesClearCacheOnRequest(url, method, clearCacheRequests));

    if (shouldClearCache) {
      if (getHeader(headers, CACHE_CLEAR_HEADER) !== null) {
        logVerbose(`${CACHE_CLEAR_HEADER} header set: ${url}`);
      } else {
        logVerbose(`clearCacheRequests match: ${method} ${url}`);
      }
      return (async () => {
        cacheClearState.activeCacheClears++;
        cacheClearState.cacheGeneration++;
        try {
          await clearCache(cacheName);
          return await customFetch(request);
        } finally {
          try {
            await clearCache(cacheName);
          } finally {
            // Bump generation after the final delete so GETs that start while
            // that deletion is in flight still see a stale generation later.
            cacheClearState.cacheGeneration++;
            cacheClearState.activeCacheClears--;
          }
        }
      })();
    }

    // Handle invalidation for mutations
    // Check for explicit invalidation headers first (works even if inferInvalidation is false)
    const invalidateHeaders = getAllHeaders(headers, CACHE_INVALIDATE_HEADER);
    const isMutation = ["POST", "PATCH", "PUT", "DELETE"].includes(method);

    if (invalidateHeaders.length > 0) {
      invalidateHeaders.forEach((path) => {
        logVerbose(`${CACHE_INVALIDATE_HEADER} header set: ${path} (${url})`);
      });
    }

    if (invalidateHeaders.length > 0 || (inferInvalidation && isMutation)) {
      return (async () => {
        let pathsToInvalidate = [...invalidateHeaders];

        // Only add inferred paths if no explicit headers were provided
        // Headers take precedence over inferred paths
        if (pathsToInvalidate.length === 0 && inferInvalidation && isMutation) {
          pathsToInvalidate.push(...getInferredInvalidationPaths(url));
        }

        // Normalize relative paths to full URLs using the mutation request's origin
        if (pathsToInvalidate.length > 0) {
          try {
            const requestUrlObj = new URL(url);
            const requestOrigin = requestUrlObj.origin;
            pathsToInvalidate = pathsToInvalidate.map((path) => {
              try {
                // Try to parse as URL - if it fails, it's relative
                new URL(path);
                return path; // Already a full URL
              } catch {
                // Relative path - construct full URL using request origin
                return new URL(path, requestOrigin).toString();
              }
            });
          } catch {
            // If we can't parse the request URL, leave paths as-is
            // invalidateCache will handle it
          }
          await invalidateCache(cacheName, pathsToInvalidate);
        }

        return customFetch(request);
      })();
    }

    // Only handle GET requests
    if (method !== "GET") {
      return null;
    }

    // Only cache same-origin requests - cross-origin requests are not cached
    // In service worker context, self.location.origin is the service worker's origin
    try {
      const requestUrl = new URL(url);
      // Check if we're in a service worker context and can determine the origin
      if (
        typeof self !== "undefined" &&
        self.location &&
        self.location.origin
      ) {
        const serviceWorkerOrigin = self.location.origin;
        // If request origin doesn't match service worker origin, don't cache
        if (requestUrl.origin !== serviceWorkerOrigin) {
          return null;
        }
      }
      // In test environments where self.location might not be available,
      // we rely on the test setup to ensure proper origin handling
    } catch (error) {
      // If URL parsing fails, don't cache
      return null;
    }

    // Periodic cleanup: run on first fetch and every 100 fetches
    fetchCounter++;
    if (fetchCounter === 1 || fetchCounter % 100 === 0) {
      // Run cleanup asynchronously, don't block the fetch
      cleanupOldCacheEntries(cacheName, maxCacheAgeSeconds).catch(() => {
        // Ignore cleanup errors
      });
      if (fetchCounter % 100 === 0) {
        fetchCounter = 1; // Reset to 1 after cleanup, not 0
      }
    }

    // Check if request matches scope and should be cached
    const hasExplicitTTLHeader = getHeader(headers, CACHE_TTL_HEADER) !== null;
    const ttl = getTTL(headers, defaultTTLSeconds, url);

    // If scope doesn't match and there's no explicit TTL header, don't handle the request
    if (!matchesScope(url, scope, defaultTTLSeconds) && !hasExplicitTTLHeader) {
      return null;
    }

    // If TTL is 0 or null, don't cache
    if (ttl === null || ttl === 0) {
      return null;
    }

    const staleTTL = getStaleTTL(headers, defaultStaleTTLSeconds, url);
    const strategy = getStrategy(headers, defaultStrategy, url);

    // Handle cache-first strategy
    if (strategy === "cache-first") {
      return (async () => {
        const requestGeneration = cacheClearState.cacheGeneration;
        const cache = await caches.open(cacheName);
        /** @type {Response | undefined} */
        let cachedResponse;

        if (isCacheGenerationCurrent(requestGeneration)) {
          cachedResponse = await cache.match(request);

          if (cachedResponse) {
            if (
              isFresh(cachedResponse, ttl) &&
              isCacheGenerationCurrent(requestGeneration)
            ) {
              logInfo(`Cache hit: ${url}`);
              return cachedResponse;
            }

            // Reactive cleanup: delete if older than maxCacheAgeSeconds
            if (isOlderThanMaxAge(cachedResponse, maxCacheAgeSeconds)) {
              logVerbose(`Cache entry cleaned up (maxAge): ${url}`);
              await cache.delete(request); // Fire-and-forget cleanup
            }
          }
        }

        // No fresh cache, fetch from network
        if (!cachedResponse) {
          logVerbose(`Cache miss: ${url}`);
        } else if (!isStale(cachedResponse, ttl, staleTTL)) {
          logVerbose(`Cache miss (stale): ${url}`);
        }
        let networkResponse;
        try {
          networkResponse = await customFetch(request);
        } catch (error) {
          // Network failed, return stale cache if available
          if (
            cachedResponse &&
            isStale(cachedResponse, ttl, staleTTL) &&
            isCacheGenerationCurrent(requestGeneration)
          ) {
            logInfo(`Cache hit (stale, offline): ${url}`);
            return cachedResponse;
          }
          throw error;
        }

        // Cache the response if successful and no clear raced with this GET
        await putCachedResponseIfCurrent(
          request,
          networkResponse,
          requestGeneration
        );
        return networkResponse;
      })();
    }

    // Handle network-first strategy
    if (strategy === "network-first") {
      return (async () => {
        const requestGeneration = cacheClearState.cacheGeneration;
        const cache = await caches.open(cacheName);

        let networkResponse;
        try {
          networkResponse = await customFetch(request);
        } catch (error) {
          // Network failed, try cache unless a clear raced with this GET
          if (!isCacheGenerationCurrent(requestGeneration)) {
            throw error;
          }
          const cachedResponse = await cache.match(request);
          if (cachedResponse) {
            // Reactive cleanup: delete if older than maxCacheAgeSeconds
            if (isOlderThanMaxAge(cachedResponse, maxCacheAgeSeconds)) {
              logVerbose(`Cache entry cleaned up (maxAge): ${url}`);
              cache.delete(request); // Fire-and-forget cleanup
              throw error;
            }
            if (
              (isFresh(cachedResponse, ttl) ||
                isStale(cachedResponse, ttl, staleTTL)) &&
              isCacheGenerationCurrent(requestGeneration)
            ) {
              logInfo(`Cache hit (offline): ${url}`);
              return cachedResponse;
            }
          }
          logVerbose(`Cache miss (offline): ${url}`);
          throw error;
        }

        // Cache the response if successful and no clear raced with this GET
        await putCachedResponseIfCurrent(
          request,
          networkResponse,
          requestGeneration
        );
        return networkResponse;
      })();
    }

    // Handle stale-while-revalidate strategy
    if (strategy === "stale-while-revalidate") {
      return (async () => {
        const requestGeneration = cacheClearState.cacheGeneration;
        const cache = await caches.open(cacheName);
        /** @type {Response | undefined} */
        let cachedResponse;

        if (isCacheGenerationCurrent(requestGeneration)) {
          cachedResponse = await cache.match(request);
        }

        if (cachedResponse) {
          // Reactive cleanup: delete if older than maxCacheAgeSeconds
          if (isOlderThanMaxAge(cachedResponse, maxCacheAgeSeconds)) {
            logVerbose(`Cache entry cleaned up (maxAge): ${url}`);
            cache.delete(request); // Fire-and-forget cleanup
            // Continue to fetch from network
          } else {
            const fresh = isFresh(cachedResponse, ttl);
            const stale = isStale(cachedResponse, ttl, staleTTL);

            if (
              (fresh || stale) &&
              isCacheGenerationCurrent(requestGeneration)
            ) {
              if (fresh) {
                logInfo(`Cache hit: ${url}`);
              } else {
                logInfo(`Cache hit (stale): ${url}`);
              }
              // Return cached response immediately
              // Update cache in background if stale
              if (stale) {
                customFetch(request)
                  .then((networkResponse) => {
                    return putCachedResponseIfCurrent(
                      request,
                      networkResponse,
                      requestGeneration
                    );
                  })
                  .catch(() => {
                    // Ignore background update errors
                  });
              }
              return cachedResponse;
            }
          }
        }

        // No cache or too stale, fetch from network, no need for fallback if offline
        // because we already know if there was a cached response it won't be
        // fresh or stale if we've reached this point
        if (!cachedResponse) {
          logVerbose(`Cache miss: ${url}`);
        } else {
          logVerbose(`Cache miss (too stale): ${url}`);
        }
        const networkResponse = await customFetch(request);

        // Cache the response if successful and no clear raced with this GET
        await putCachedResponseIfCurrent(
          request,
          networkResponse,
          requestGeneration
        );
        return networkResponse;
      })();
    }

    return null;
  };
}

// Export cleanup function for manual use
export { cleanupOldCacheEntries } from "./helpers.js";

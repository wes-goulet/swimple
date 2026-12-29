// @ts-check
/**
 * E2E tests for cross-session cache races during cache clears.
 * Covers in-flight GET requests overlapping X-SW-Cache-Clear / clearCacheRequests.
 */
/// <reference path="../src/typedefs.js" />

import { test, describe } from "node:test";
import assert from "node:assert";
import { createHandleRequest } from "../src/index.js";
import "./test-setup.js";

/**
 * @param {Request} request
 * @returns {FetchEvent}
 */
function createFetchEvent(request) {
  return /** @type {FetchEvent} */ ({ request });
}

/**
 * @returns {{ promise: Promise<void>, resolve: () => void }}
 */
function createGate() {
  /** @type {() => void} */
  let resolveGate = () => {};
  const promise = new Promise((resolve) => {
    resolveGate = () => resolve();
  });
  return { promise, resolve: resolveGate };
}

/**
 * Allow queued microtasks and the background cache write to settle.
 * @returns {Promise<void>}
 */
async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

/**
 * @param {string} cacheName
 * @param {string} url
 * @returns {Promise<string | null>}
 */
async function readCachedText(cacheName, url) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(url);
  return cached ? cached.text() : null;
}

/**
 * @param {string} cacheName
 * @param {string} strategy
 * @param {typeof fetch} customFetch
 * @param {{ defaultTTLSeconds?: number, defaultStaleTTLSeconds?: number }} [overrides]
 */
function createHandler(cacheName, strategy, customFetch, overrides = {}) {
  return createHandleRequest({
    cacheName,
    scope: ["/api/"],
    defaultStrategy: /** @type {CacheStrategy} */ (strategy),
    defaultTTLSeconds: overrides.defaultTTLSeconds ?? 300,
    defaultStaleTTLSeconds: overrides.defaultStaleTTLSeconds ?? 3600,
    inferInvalidation: false,
    clearCacheRequests: [{ url: "/api/auth/logout", method: "POST" }],
    customFetch
  });
}

/**
 * Hold `cache.match` open for one cache name so a clear can finish while a
 * previous-session read is still pending. The match reads the entry before
 * waiting, so a later `caches.delete` cannot hide that entry from the read.
 * @param {string} cacheName
 */
function delayCacheMatch(cacheName) {
  const matchStarted = createGate();
  const matchGate = createGate();
  let delayMatch = false;
  const originalOpen = caches.open.bind(caches);

  caches.open = async (name) => {
    const cache = await originalOpen(name);
    if (name !== cacheName || !cache) {
      return cache;
    }

    return /** @type {Cache} */ (
      /** @type {unknown} */ ({
        match: async (/** @type {RequestInfo} */ request) => {
          const result = await cache.match(request);
          if (delayMatch) {
            matchStarted.resolve();
            await matchGate.promise;
          }
          return result;
        },
        put: (
          /** @type {RequestInfo} */ request,
          /** @type {Response} */ response
        ) => cache.put(request, response),
        delete: (
          /** @type {RequestInfo} */ request,
          /** @type {CacheQueryOptions} */ options
        ) => cache.delete(request, options),
        keys: () => cache.keys(),
        matchAll: (
          /** @type {RequestInfo} */ request,
          /** @type {CacheQueryOptions} */ options
        ) => cache.matchAll(request, options)
      })
    );
  };

  return {
    matchStarted,
    startDelaying() {
      delayMatch = true;
    },
    stopDelaying() {
      delayMatch = false;
    },
    releaseMatch() {
      matchGate.resolve();
    },
    restore() {
      caches.open = originalOpen;
    }
  };
}

describe("cache clear race conditions", () => {
  const strategies = ["cache-first", "network-first", "stale-while-revalidate"];

  for (const strategy of strategies) {
    test(`${strategy}: GET started before clear does not cache a stale response that resolves after logout`, async () => {
      const cacheName = `test-race-before-clear-${strategy}`;
      const whoamiUrl = "https://example.com/api/auth/whoami";
      const logoutUrl = "https://example.com/api/auth/logout";
      const whoamiGate = createGate();
      const whoamiFetchStarted = createGate();

      const customFetch = async (request) => {
        if (request.url === whoamiUrl) {
          whoamiFetchStarted.resolve();
          await whoamiGate.promise;
          return new Response("old-user", { status: 200 });
        }
        if (request.url === logoutUrl) {
          return new Response("logged-out", { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      };

      const handleRequest = createHandler(cacheName, strategy, customFetch);

      const getPromise = handleRequest(
        createFetchEvent(new Request(whoamiUrl))
      );
      await whoamiFetchStarted.promise;

      const logoutResult = await handleRequest(
        createFetchEvent(new Request(logoutUrl, { method: "POST" }))
      );
      assert(logoutResult, "Logout should return a response");
      assert.strictEqual(await logoutResult.text(), "logged-out");

      whoamiGate.resolve();
      const getResult = await getPromise;
      assert(getResult, "In-flight GET should still return a response");
      assert.strictEqual(await getResult.text(), "old-user");
      await flushAsyncWork();

      assert.strictEqual(
        await readCachedText(cacheName, whoamiUrl),
        null,
        "Stale GET response must not be written after the cache clear"
      );
    });

    test(`${strategy}: GET started while logout is in flight does not remain cached after logout completes`, async () => {
      const cacheName = `test-race-during-clear-${strategy}`;
      const whoamiUrl = "https://example.com/api/auth/whoami";
      const logoutUrl = "https://example.com/api/auth/logout";
      const logoutGate = createGate();
      const whoamiGate = createGate();
      const logoutFetchStarted = createGate();
      const whoamiFetchStarted = createGate();

      const customFetch = async (request) => {
        if (request.url === logoutUrl) {
          logoutFetchStarted.resolve();
          await logoutGate.promise;
          return new Response("logged-out", { status: 200 });
        }
        if (request.url === whoamiUrl) {
          whoamiFetchStarted.resolve();
          await whoamiGate.promise;
          return new Response("old-user", { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      };

      const handleRequest = createHandler(cacheName, strategy, customFetch);

      const logoutPromise = handleRequest(
        createFetchEvent(new Request(logoutUrl, { method: "POST" }))
      );
      await logoutFetchStarted.promise;

      const getPromise = handleRequest(
        createFetchEvent(new Request(whoamiUrl))
      );
      await whoamiFetchStarted.promise;

      logoutGate.resolve();
      const logoutResult = await logoutPromise;
      assert(logoutResult, "Logout should return a response");

      whoamiGate.resolve();
      const getResult = await getPromise;
      assert(getResult, "In-flight GET should still return a response");
      assert.strictEqual(await getResult.text(), "old-user");
      await flushAsyncWork();

      assert.strictEqual(
        await readCachedText(cacheName, whoamiUrl),
        null,
        "GET started during logout must not leave a cached response"
      );
    });
  }

  test("stale-while-revalidate: background revalidation started before clear does not rewrite the cache", async (testContext) => {
    testContext.mock.timers.enable({ apis: ["Date"] });

    const cacheName = "test-race-swr-background-before-clear";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const logoutUrl = "https://example.com/api/auth/logout";
    const revalidateGate = createGate();
    const revalidateStarted = createGate();
    let whoamiCalls = 0;

    const customFetch = async (request) => {
      if (request.url === whoamiUrl) {
        whoamiCalls++;
        if (whoamiCalls === 1) {
          return new Response("old-user", { status: 200 });
        }
        revalidateStarted.resolve();
        await revalidateGate.promise;
        return new Response("old-user-revalidated", { status: 200 });
      }
      if (request.url === logoutUrl) {
        return new Response("logged-out", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const handleRequest = createHandler(
      cacheName,
      "stale-while-revalidate",
      customFetch,
      {
        defaultTTLSeconds: 1,
        defaultStaleTTLSeconds: 10
      }
    );

    await handleRequest(createFetchEvent(new Request(whoamiUrl)));
    testContext.mock.timers.tick(1100);

    const staleResult = await handleRequest(
      createFetchEvent(new Request(whoamiUrl))
    );
    assert(staleResult, "Stale GET should return cached data");
    assert.strictEqual(await staleResult.text(), "old-user");
    await revalidateStarted.promise;

    await handleRequest(
      createFetchEvent(new Request(logoutUrl, { method: "POST" }))
    );

    revalidateGate.resolve();
    await flushAsyncWork();

    assert.strictEqual(
      await readCachedText(cacheName, whoamiUrl),
      null,
      "Background revalidation must not restore the previous session cache"
    );

    testContext.mock.timers.reset();
  });

  test("stale-while-revalidate: background revalidation started during logout does not remain cached", async (testContext) => {
    testContext.mock.timers.enable({ apis: ["Date"] });

    const cacheName = "test-race-swr-background-during-clear";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const logoutUrl = "https://example.com/api/auth/logout";
    const logoutGate = createGate();
    const revalidateGate = createGate();
    const logoutFetchStarted = createGate();
    const revalidateStarted = createGate();
    let whoamiCalls = 0;

    const customFetch = async (request) => {
      if (request.url === logoutUrl) {
        logoutFetchStarted.resolve();
        await logoutGate.promise;
        return new Response("logged-out", { status: 200 });
      }
      if (request.url === whoamiUrl) {
        whoamiCalls++;
        if (whoamiCalls === 1) {
          return new Response("old-user", { status: 200 });
        }
        revalidateStarted.resolve();
        await revalidateGate.promise;
        return new Response("old-user-revalidated", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const handleRequest = createHandler(
      cacheName,
      "stale-while-revalidate",
      customFetch,
      {
        defaultTTLSeconds: 1,
        defaultStaleTTLSeconds: 10
      }
    );

    await handleRequest(createFetchEvent(new Request(whoamiUrl)));
    testContext.mock.timers.tick(1100);

    const logoutPromise = handleRequest(
      createFetchEvent(new Request(logoutUrl, { method: "POST" }))
    );
    await logoutFetchStarted.promise;

    // Cache was already cleared at the start of logout, so this GET misses and
    // fetches from the network while logout is still in flight.
    const getPromise = handleRequest(createFetchEvent(new Request(whoamiUrl)));
    await revalidateStarted.promise;

    logoutGate.resolve();
    await logoutPromise;

    revalidateGate.resolve();
    const getResult = await getPromise;
    assert(getResult, "GET during logout should return a response");
    assert.strictEqual(await getResult.text(), "old-user-revalidated");
    await flushAsyncWork();

    assert.strictEqual(
      await readCachedText(cacheName, whoamiUrl),
      null,
      "SWR fetch started during logout must not remain cached"
    );

    testContext.mock.timers.reset();
  });

  test("X-SW-Cache-Clear: GET started before header clear does not cache a late stale response", async () => {
    const cacheName = "test-race-header-clear";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const whoamiGate = createGate();
    const whoamiFetchStarted = createGate();

    const customFetch = async (request) => {
      if (request.headers.get("X-SW-Cache-Clear") !== null) {
        return new Response("cleared", { status: 200 });
      }
      whoamiFetchStarted.resolve();
      await whoamiGate.promise;
      return new Response("old-user", { status: 200 });
    };

    const handleRequest = createHandleRequest({
      cacheName,
      scope: ["/api/"],
      defaultStrategy: "cache-first",
      defaultTTLSeconds: 300,
      inferInvalidation: false,
      customFetch
    });

    const getPromise = handleRequest(createFetchEvent(new Request(whoamiUrl)));
    await whoamiFetchStarted.promise;

    await handleRequest(
      createFetchEvent(
        new Request(whoamiUrl, {
          headers: { "X-SW-Cache-Clear": "true" }
        })
      )
    );

    whoamiGate.resolve();
    await getPromise;
    await flushAsyncWork();

    assert.strictEqual(
      await readCachedText(cacheName, whoamiUrl),
      null,
      "Stale GET response must not be written after X-SW-Cache-Clear"
    );
  });

  test("failed clearCacheRequests fetch resets cache clearing so later GETs cache normally", async () => {
    const cacheName = "test-race-clear-fetch-rejects";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const logoutUrl = "https://example.com/api/auth/logout";
    let whoamiCalls = 0;

    const customFetch = async (request) => {
      if (request.url === logoutUrl) {
        throw new Error("Logout network error");
      }
      if (request.url === whoamiUrl) {
        whoamiCalls++;
        return new Response(`user-${whoamiCalls}`, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const handleRequest = createHandler(cacheName, "cache-first", customFetch);

    await assert.rejects(
      async () => {
        await handleRequest(
          createFetchEvent(new Request(logoutUrl, { method: "POST" }))
        );
      },
      { message: "Logout network error" }
    );

    const firstGet = await handleRequest(
      createFetchEvent(new Request(whoamiUrl))
    );
    assert(firstGet, "GET after failed logout should return a response");
    assert.strictEqual(await firstGet.text(), "user-1");
    assert.strictEqual(
      await readCachedText(cacheName, whoamiUrl),
      "user-1",
      "GET after a failed clear should cache normally"
    );

    const secondGet = await handleRequest(
      createFetchEvent(new Request(whoamiUrl))
    );
    assert(secondGet, "Second GET should return a response");
    assert.strictEqual(await secondGet.text(), "user-1");
    assert.strictEqual(
      whoamiCalls,
      1,
      "Second GET should be served from cache after activeCacheClears resets"
    );
  });

  test("GET after a successful logout caches the new session response", async () => {
    const cacheName = "test-race-cache-after-logout";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const logoutUrl = "https://example.com/api/auth/logout";
    let currentUser = "old-user";

    const customFetch = async (request) => {
      if (request.url === logoutUrl) {
        currentUser = "new-user";
        return new Response("logged-out", { status: 200 });
      }
      if (request.url === whoamiUrl) {
        return new Response(currentUser, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const handleRequest = createHandler(cacheName, "cache-first", customFetch);

    await handleRequest(createFetchEvent(new Request(whoamiUrl)));
    assert.strictEqual(await readCachedText(cacheName, whoamiUrl), "old-user");

    await handleRequest(
      createFetchEvent(new Request(logoutUrl, { method: "POST" }))
    );
    assert.strictEqual(await readCachedText(cacheName, whoamiUrl), null);

    const newSessionGet = await handleRequest(
      createFetchEvent(new Request(whoamiUrl))
    );
    assert(newSessionGet, "New session GET should return a response");
    assert.strictEqual(await newSessionGet.text(), "new-user");
    assert.strictEqual(
      await readCachedText(cacheName, whoamiUrl),
      "new-user",
      "New session GET should be cached after logout completes"
    );
  });

  test("shared cacheName: GET on one handler does not cache a stale response after another handler clears", async () => {
    const cacheName = "test-race-shared-cache-name";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const logoutUrl = "https://example.com/api/auth/logout";
    const whoamiGate = createGate();
    const whoamiFetchStarted = createGate();

    const customFetch = async (request) => {
      if (request.url === whoamiUrl) {
        whoamiFetchStarted.resolve();
        await whoamiGate.promise;
        return new Response("old-user", { status: 200 });
      }
      if (request.url === logoutUrl) {
        return new Response("logged-out", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const handleGetRequest = createHandleRequest({
      cacheName,
      scope: ["/api/"],
      defaultStrategy: "network-first",
      defaultTTLSeconds: 300,
      inferInvalidation: false,
      customFetch
    });
    const handleClearRequest = createHandleRequest({
      cacheName,
      scope: ["/api/"],
      defaultStrategy: "network-first",
      defaultTTLSeconds: 300,
      inferInvalidation: false,
      clearCacheRequests: [{ url: "/api/auth/logout", method: "POST" }],
      customFetch
    });

    const getPromise = handleGetRequest(
      createFetchEvent(new Request(whoamiUrl))
    );
    await whoamiFetchStarted.promise;

    const logoutResult = await handleClearRequest(
      createFetchEvent(new Request(logoutUrl, { method: "POST" }))
    );
    assert(logoutResult, "Logout should return a response");
    assert.strictEqual(await logoutResult.text(), "logged-out");

    whoamiGate.resolve();
    const getResult = await getPromise;
    assert(getResult, "In-flight GET should still return a response");
    assert.strictEqual(await getResult.text(), "old-user");
    await flushAsyncWork();

    assert.strictEqual(
      await readCachedText(cacheName, whoamiUrl),
      null,
      "Stale GET from another handler must not be written after a shared cache clear"
    );
  });

  test("shared cacheName: GET started while another handler's clear is in flight does not remain cached", async () => {
    const cacheName = "test-race-shared-cache-during-clear";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const logoutUrl = "https://example.com/api/auth/logout";
    const logoutGate = createGate();
    const whoamiGate = createGate();
    const logoutFetchStarted = createGate();
    const whoamiFetchStarted = createGate();

    const customFetch = async (request) => {
      if (request.url === logoutUrl) {
        logoutFetchStarted.resolve();
        await logoutGate.promise;
        return new Response("logged-out", { status: 200 });
      }
      if (request.url === whoamiUrl) {
        whoamiFetchStarted.resolve();
        await whoamiGate.promise;
        return new Response("old-user", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const handleGetRequest = createHandleRequest({
      cacheName,
      scope: ["/api/"],
      defaultStrategy: "cache-first",
      defaultTTLSeconds: 300,
      inferInvalidation: false,
      customFetch
    });
    const handleClearRequest = createHandleRequest({
      cacheName,
      scope: ["/api/"],
      defaultStrategy: "cache-first",
      defaultTTLSeconds: 300,
      inferInvalidation: false,
      clearCacheRequests: [{ url: "/api/auth/logout", method: "POST" }],
      customFetch
    });

    const logoutPromise = handleClearRequest(
      createFetchEvent(new Request(logoutUrl, { method: "POST" }))
    );
    await logoutFetchStarted.promise;

    const getPromise = handleGetRequest(
      createFetchEvent(new Request(whoamiUrl))
    );
    await whoamiFetchStarted.promise;

    logoutGate.resolve();
    const logoutResult = await logoutPromise;
    assert(logoutResult, "Logout should return a response");
    assert.strictEqual(await logoutResult.text(), "logged-out");

    whoamiGate.resolve();
    const getResult = await getPromise;
    assert(getResult, "In-flight GET should still return a response");
    assert.strictEqual(await getResult.text(), "old-user");
    await flushAsyncWork();

    assert.strictEqual(
      await readCachedText(cacheName, whoamiUrl),
      null,
      "GET started during another handler's clear must not remain cached"
    );
  });

  test("different cache names: a clear on one handler does not block caching on another", async () => {
    const apiCacheName = "test-race-independent-api-cache";
    const fontsCacheName = "test-race-independent-fonts-cache";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const logoutUrl = "https://example.com/api/auth/logout";
    const whoamiGate = createGate();
    const whoamiFetchStarted = createGate();

    const customFetch = async (request) => {
      if (request.url === whoamiUrl) {
        whoamiFetchStarted.resolve();
        await whoamiGate.promise;
        return new Response("old-user", { status: 200 });
      }
      if (request.url === logoutUrl) {
        return new Response("logged-out", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const handleApiRequest = createHandleRequest({
      cacheName: apiCacheName,
      scope: ["/api/"],
      defaultStrategy: "network-first",
      defaultTTLSeconds: 300,
      inferInvalidation: false,
      customFetch
    });
    const handleClearRequest = createHandleRequest({
      cacheName: fontsCacheName,
      scope: ["/api/"],
      defaultStrategy: "network-first",
      defaultTTLSeconds: 300,
      inferInvalidation: false,
      clearCacheRequests: [{ url: "/api/auth/logout", method: "POST" }],
      customFetch
    });

    const getPromise = handleApiRequest(
      createFetchEvent(new Request(whoamiUrl))
    );
    await whoamiFetchStarted.promise;

    await handleClearRequest(
      createFetchEvent(new Request(logoutUrl, { method: "POST" }))
    );

    whoamiGate.resolve();
    const getResult = await getPromise;
    assert(getResult, "In-flight GET should still return a response");
    assert.strictEqual(await getResult.text(), "old-user");
    await flushAsyncWork();

    assert.strictEqual(
      await readCachedText(apiCacheName, whoamiUrl),
      "old-user",
      "A clear on a different cacheName must not skip caching for this GET"
    );
  });

  test("GET started during the final cache deletion does not remain cached after logout completes", async () => {
    const cacheName = "test-race-during-final-delete";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const logoutUrl = "https://example.com/api/auth/logout";
    const whoamiGate = createGate();
    const whoamiFetchStarted = createGate();
    const secondDeleteStarted = createGate();
    const secondDeleteGate = createGate();
    let deleteCount = 0;
    const originalDelete = caches.delete.bind(caches);

    caches.delete = async (name) => {
      if (name === cacheName) {
        deleteCount++;
        if (deleteCount === 2) {
          secondDeleteStarted.resolve();
          await secondDeleteGate.promise;
        }
      }
      return originalDelete(name);
    };

    try {
      const customFetch = async (request) => {
        if (request.url === logoutUrl) {
          return new Response("logged-out", { status: 200 });
        }
        if (request.url === whoamiUrl) {
          whoamiFetchStarted.resolve();
          await whoamiGate.promise;
          return new Response("old-user", { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      };

      const handleRequest = createHandler(
        cacheName,
        "network-first",
        customFetch
      );

      const logoutPromise = handleRequest(
        createFetchEvent(new Request(logoutUrl, { method: "POST" }))
      );
      await secondDeleteStarted.promise;

      const getPromise = handleRequest(
        createFetchEvent(new Request(whoamiUrl))
      );
      await whoamiFetchStarted.promise;

      secondDeleteGate.resolve();
      const logoutResult = await logoutPromise;
      assert(logoutResult, "Logout should return a response");
      assert.strictEqual(await logoutResult.text(), "logged-out");

      whoamiGate.resolve();
      const getResult = await getPromise;
      assert(getResult, "In-flight GET should still return a response");
      assert.strictEqual(await getResult.text(), "old-user");
      await flushAsyncWork();

      assert.strictEqual(
        await readCachedText(cacheName, whoamiUrl),
        null,
        "GET started during the final cache deletion must not remain cached"
      );
    } finally {
      caches.delete = originalDelete;
    }
  });

  for (const strategy of ["cache-first", "stale-while-revalidate"]) {
    test(`${strategy}: cache read pending across logout does not return the previous session`, async () => {
      const cacheName = `test-race-pending-read-${strategy}`;
      const whoamiUrl = "https://example.com/api/auth/whoami";
      const logoutUrl = "https://example.com/api/auth/logout";
      let currentUser = "old-user";
      const delayedMatch = delayCacheMatch(cacheName);

      try {
        const customFetch = async (request) => {
          if (request.url === logoutUrl) {
            currentUser = "new-user";
            return new Response("logged-out", { status: 200 });
          }
          if (request.url === whoamiUrl) {
            return new Response(currentUser, { status: 200 });
          }
          return new Response("Not found", { status: 404 });
        };

        const handleRequest = createHandler(cacheName, strategy, customFetch);

        const seeded = await handleRequest(
          createFetchEvent(new Request(whoamiUrl))
        );
        assert(seeded, "Seed GET should return a response");
        assert.strictEqual(await seeded.text(), "old-user");

        delayedMatch.startDelaying();
        const getPromise = handleRequest(
          createFetchEvent(new Request(whoamiUrl))
        );
        await delayedMatch.matchStarted.promise;

        const logoutResult = await handleRequest(
          createFetchEvent(new Request(logoutUrl, { method: "POST" }))
        );
        assert(logoutResult, "Logout should return a response");
        assert.strictEqual(await logoutResult.text(), "logged-out");

        delayedMatch.releaseMatch();
        const getResult = await getPromise;
        assert(
          getResult,
          "GET with a pending cache read should return a response"
        );
        assert.strictEqual(
          await getResult.text(),
          "new-user",
          "A cache read that finishes after logout must not return the previous session"
        );

        delayedMatch.stopDelaying();
        await flushAsyncWork();
        assert.strictEqual(
          await readCachedText(cacheName, whoamiUrl),
          null,
          "The previous-session cache read must not be written back after logout"
        );

        const nextGet = await handleRequest(
          createFetchEvent(new Request(whoamiUrl))
        );
        assert(nextGet, "GET after logout should return a response");
        assert.strictEqual(await nextGet.text(), "new-user");
      } finally {
        delayedMatch.releaseMatch();
        delayedMatch.restore();
      }
    });
  }

  for (const strategy of [
    "cache-first",
    "network-first",
    "stale-while-revalidate"
  ]) {
    test(`${strategy}: offline cache read pending across logout does not return the previous session`, async () => {
      const cacheName = `test-race-pending-read-offline-${strategy}`;
      const whoamiUrl = "https://example.com/api/auth/whoami";
      const logoutUrl = "https://example.com/api/auth/logout";
      let failNetwork = false;
      const delayedMatch = delayCacheMatch(cacheName);

      try {
        const customFetch = async (request) => {
          if (request.url === logoutUrl) {
            return new Response("logged-out", { status: 200 });
          }
          if (request.url === whoamiUrl) {
            if (failNetwork) {
              throw new Error("offline");
            }
            return new Response("old-user", { status: 200 });
          }
          return new Response("Not found", { status: 404 });
        };

        const handleRequest = createHandler(cacheName, strategy, customFetch);

        const seeded = await handleRequest(
          createFetchEvent(new Request(whoamiUrl))
        );
        assert(seeded, "Seed GET should return a response");
        assert.strictEqual(await seeded.text(), "old-user");

        delayedMatch.startDelaying();
        failNetwork = true;
        const getPromise = handleRequest(
          createFetchEvent(new Request(whoamiUrl))
        );
        await delayedMatch.matchStarted.promise;

        await handleRequest(
          createFetchEvent(new Request(logoutUrl, { method: "POST" }))
        );

        delayedMatch.releaseMatch();
        await assert.rejects(
          async () => {
            await getPromise;
          },
          { message: "offline" },
          "An offline cache read that finishes after logout must not return the previous session"
        );

        delayedMatch.stopDelaying();
        await flushAsyncWork();
        assert.strictEqual(
          await readCachedText(cacheName, whoamiUrl),
          null,
          "The previous-session cache must stay cleared after the pending read"
        );
      } finally {
        delayedMatch.releaseMatch();
        delayedMatch.restore();
      }
    });
  }

  test("cache-first: cache read pending while logout is in flight does not return the previous session", async () => {
    const cacheName = "test-race-pending-read-during-clear";
    const whoamiUrl = "https://example.com/api/auth/whoami";
    const logoutUrl = "https://example.com/api/auth/logout";
    const logoutGate = createGate();
    const logoutFetchStarted = createGate();
    let currentUser = "old-user";
    let whoamiCalls = 0;
    const delayedMatch = delayCacheMatch(cacheName);

    try {
      const customFetch = async (request) => {
        if (request.url === logoutUrl) {
          logoutFetchStarted.resolve();
          await logoutGate.promise;
          currentUser = "new-user";
          return new Response("logged-out", { status: 200 });
        }
        if (request.url === whoamiUrl) {
          whoamiCalls++;
          return new Response(currentUser, { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      };

      const handleRequest = createHandler(
        cacheName,
        "cache-first",
        customFetch
      );

      const seeded = await handleRequest(
        createFetchEvent(new Request(whoamiUrl))
      );
      assert(seeded, "Seed GET should return a response");
      assert.strictEqual(await seeded.text(), "old-user");
      assert.strictEqual(whoamiCalls, 1);

      delayedMatch.startDelaying();
      const getPromise = handleRequest(
        createFetchEvent(new Request(whoamiUrl))
      );
      await delayedMatch.matchStarted.promise;

      const logoutPromise = handleRequest(
        createFetchEvent(new Request(logoutUrl, { method: "POST" }))
      );
      await logoutFetchStarted.promise;

      delayedMatch.releaseMatch();
      const getResult = await getPromise;
      assert(getResult, "GET during logout should return a response");
      assert.strictEqual(
        whoamiCalls,
        2,
        "A cache read that finishes during logout must fall through to the network"
      );
      assert.strictEqual(await getResult.text(), "old-user");

      logoutGate.resolve();
      const logoutResult = await logoutPromise;
      assert(logoutResult, "Logout should return a response");
      assert.strictEqual(await logoutResult.text(), "logged-out");

      delayedMatch.stopDelaying();
      await flushAsyncWork();
      assert.strictEqual(
        await readCachedText(cacheName, whoamiUrl),
        null,
        "A GET whose cache read finished during logout must not remain cached"
      );

      const nextGet = await handleRequest(
        createFetchEvent(new Request(whoamiUrl))
      );
      assert(nextGet, "GET after logout should return a response");
      assert.strictEqual(await nextGet.text(), "new-user");
    } finally {
      delayedMatch.releaseMatch();
      delayedMatch.restore();
    }
  });
});

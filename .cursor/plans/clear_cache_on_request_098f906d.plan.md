---
name: Clear Cache on Request
overview: Add a config option `clearCacheRequests` that accepts a list of `{ url, method }` request descriptors. When an incoming request matches any descriptor (by pathname + method), the cache is cleared and the request is forwarded to the network without caching—enabling central logout-endpoint configuration without modifying each call site.
todos: []
isProject: false
---

# Clear Cache on Request Endpoints

## Design Decisions

### Matching Logic: URL + Method (Subset Match)

You're correct that we can use a "subset" match: the config specifies minimal criteria (url + method), and the incoming request matches if it satisfies those criteria. The incoming request can have extra headers, body, query params—we don't care. We only check:

1. **Method**: Incoming request method equals configured method (case-sensitive per HTTP spec)
2. **URL**: Pathname matches (see below)

Headers are irrelevant for matching—the consumer never needs to specify them.

### URL Matching: Pathname, Ignore Query

- **Match by pathname only** (ignore query string). So configured `/api/logout` matches:
  - `POST /api/logout`
  - `POST /api/logout?redirect=/home`
  - `GET /api/logout` (only if method also matches)
- **Rationale**: Logout endpoints rarely vary by query params. Aligns with `[invalidateCache](src/helpers.js)` which uses `ignoreSearch: true` for path-based matching.
- **Relative vs absolute**: Accept both. Normalize by resolving relative URLs to the incoming request's origin, then compare pathnames. Same approach as scope/invalidation path handling in [index.js lines 112-124](src/index.js).

### Config Format: Explicit `{ url, method }`

```javascript
clearCacheRequests: [
  { url: "/api/logout", method: "POST" },
  { url: "/api/logout", method: "GET" }, // some APIs use GET
  { url: "/api/session", method: "DELETE" }
];
```

- **Both fields required** for clarity—avoids ambiguity (e.g., GET vs POST logout)
- **No shorthand** like `"/api/logout"` defaulting to POST—adds parsing complexity and hides intent

### Query Params: No Special Handling Needed

The consumer's config entries do not include query params. We match incoming requests by pathname, so any query string on the incoming request is ignored. No need to support query params in the config—pathname match is sufficient.

---

## Implementation Plan

### 1. Add Config Option and Validation

**Files**: [src/typedefs.js](src/typedefs.js), [src/helpers.js](src/helpers.js)

- Add JSDoc type for descriptor:

```javascript
/**
 * Descriptor for matching incoming requests against user-configured request specs.
 * Used to identify requests by pathname and method (e.g. for cache clearing on logout).
 * @typedef RequestDescriptor
 * @property {Request["url"]} url - URL or path (e.g. "/api/logout" or "https://example.com/api/logout")
 * @property {Request["method"]} method - HTTP method (e.g. "POST", "GET", "DELETE")
 */
```

- Add `clearCacheRequests?: RequestDescriptor[]` to `HandleRequestConfig`
- In `validateConfig`: validate that each entry has `url` (string) and `method` (string), reject empty/malformed arrays

### 2. Add Matcher Helper

**File**: [src/helpers.js](src/helpers.js)

```javascript
/**
 * Check if an incoming request matches any of the given request descriptors.
 * Matches by pathname (ignores query) and method.
 * @param {string} requestUrl - Full request URL
 * @param {Request["method"]} requestMethod - Request method
 * @param {RequestDescriptor[]} descriptors
 * @returns {boolean}
 */
export function matchesClearCacheOnRequest(requestUrl, requestMethod, descriptors)
```

- Parse `requestUrl` to get pathname and origin
- For each descriptor: resolve `url` to full URL (relative → request origin), compare pathnames (exact match), compare methods (case-sensitive)
- Return true if any descriptor matches

### 3. Integrate into Request Handler

**File**: [src/index.js](src/index.js)

- Read `clearCacheRequests` from config (default `[]` or `undefined`)
- **Placement**: Right after the existing `X-SW-Cache-Clear` header check (lines 80-87). Combine into one conditional:

```javascript
const shouldClearCache =
  getHeader(headers, CACHE_CLEAR_HEADER) !== null ||
  (clearCacheRequests?.length > 0 &&
    matchesClearCacheOnRequest(url, method, clearCacheRequests));

if (shouldClearCache) {
  // existing clear + fetch logic
}
```

- When matched: clear cache, return `customFetch(request)`. Same behavior as header—no caching of the response (handler returns before GET-only logic).

### 4. Tests

**File**: [tests/index.e2e.test.js](tests/index.e2e.test.js)

- Clear cache when request matches `clearCacheRequests` (POST /api/logout)
- Clear cache with GET method when configured
- Clear cache with DELETE method
- Pathname match ignores query params (`/api/logout?x=1` matches `/api/logout`)
- No match when method differs (POST config, GET request)
- No match when path differs
- Works alongside `X-SW-Cache-Clear` (both trigger clear)
- Empty/undefined `clearCacheRequests` does nothing

**File**: [tests/helpers.unit.test.js](tests/helpers.unit.test.js)

- Unit tests for `matchesClearCacheOnRequest` with various URL/method combinations

### 5. Documentation

**File**: [README.md](README.md)

- New config option in API Reference table
- New section "Clearing the cache on logout" (expand existing) with example using `clearCacheRequests` as alternative to header
- Document that pathname match ignores query params

---

## Flow Diagram

```mermaid
flowchart TD
    subgraph RequestArrives [Incoming Request]
        Req[Request: url, method, headers]
    end

    subgraph CheckClear [Clear Cache Check]
        HeaderCheck{Header present?}
        ConfigCheck{clearCacheRequests match?}
        HeaderCheck -->|yes| ClearCache
        ConfigCheck -->|yes| ClearCache
        HeaderCheck -->|no| ConfigCheck
        ConfigCheck -->|no| NextCheck[Continue to invalidation/GET logic]
    end

    subgraph ClearCache [Clear + Fetch]
        Clear[clearCache cacheName]
        Fetch[customFetch request]
        Return[Return response]
        Clear --> Fetch --> Return
    end

    Req --> HeaderCheck
    Req --> ConfigCheck
```

---

## Edge Cases Considered

| Scenario                     | Behavior                                                                                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Same path, different methods | `/api/logout` POST and GET are different—consumer adds both if needed                                                                                                                                                               |
| Trailing slash               | `/api/logout` vs `/api/logout/`—exact pathname match, so different. Document or normalize? Recommend documenting; normalization adds complexity.                                                                                    |
| Cross-origin                 | Only same-origin requests reach the handler for caching. For clear-on-request, we could match cross-origin if config has full URL—but logout is typically same-origin. Same-origin only is simpler and matches the rest of the lib. |
| Case in method               | HTTP methods are case-sensitive per spec; use exact match.                                                                                                                                                                          |

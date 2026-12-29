// @ts-check
/**
 * Playwright UI tests for service worker cache-clear races.
 */
import { test, expect } from "@playwright/test";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

/**
 * @typedef {Window & { __swReady?: boolean }} WindowWithServiceWorker
 */

/**
 * @typedef {object} TestServerState
 * @property {string} currentUser
 * @property {boolean} delayWhoami
 * @property {boolean} delayLogout
 * @property {boolean} failLogout
 * @property {(() => void) | null} releaseWhoami
 * @property {(() => void) | null} releaseLogout
 * @property {number} whoamiNetworkCalls
 */

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {string} body
 * @param {string} [contentType]
 */
function send(res, status, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Cache-Control": "no-store"
  });
  res.end(body);
}

/**
 * @param {string} filePath
 * @returns {string}
 */
function contentTypeFor(filePath) {
  if (filePath.endsWith(".js")) {
    return "text/javascript; charset=utf-8";
  }
  if (filePath.endsWith(".html")) {
    return "text/html; charset=utf-8";
  }
  return "application/octet-stream";
}

/**
 * @returns {Promise<{ origin: string, state: TestServerState, close: () => Promise<void> }>}
 */
async function startTestServer() {
  /** @type {TestServerState} */
  const state = {
    currentUser: "old-user",
    delayWhoami: false,
    delayLogout: false,
    failLogout: false,
    releaseWhoami: null,
    releaseLogout: null,
    whoamiNetworkCalls: 0
  };

  const swSource = `// @ts-check
/// <reference lib="webworker" />
import { createHandleRequest } from "/src/index.js";

const handleRequest = createHandleRequest({
  cacheName: "ui-race-cache",
  scope: ["/api/"],
  defaultStrategy: "cache-first",
  defaultTTLSeconds: 300,
  inferInvalidation: false,
  clearCacheRequests: [{ url: "/api/auth/logout", method: "POST" }]
});

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const response = handleRequest(event);
  if (response) {
    event.respondWith(response);
  }
});
`;

  const pageSource = `<!doctype html>
<html>
  <body>
    <script type="module">
      await navigator.serviceWorker.register("/sw.js", { type: "module" });
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((resolve) => {
          navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
        });
      }
      window.__swReady = true;
    </script>
  </body>
</html>`;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (url.pathname === "/__test/state" && req.method === "GET") {
      send(
        res,
        200,
        JSON.stringify({
          currentUser: state.currentUser,
          whoamiNetworkCalls: state.whoamiNetworkCalls,
          whoamiPending: state.releaseWhoami !== null,
          logoutPending: state.releaseLogout !== null
        }),
        "application/json; charset=utf-8"
      );
      return;
    }

    if (url.pathname === "/__test/config" && req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (typeof body.currentUser === "string") {
        state.currentUser = body.currentUser;
      }
      if (typeof body.delayWhoami === "boolean") {
        state.delayWhoami = body.delayWhoami;
      }
      if (typeof body.delayLogout === "boolean") {
        state.delayLogout = body.delayLogout;
      }
      if (typeof body.failLogout === "boolean") {
        state.failLogout = body.failLogout;
      }
      send(res, 200, "ok");
      return;
    }

    if (url.pathname === "/__test/release-whoami" && req.method === "POST") {
      state.releaseWhoami?.();
      send(res, 200, "ok");
      return;
    }

    if (url.pathname === "/__test/release-logout" && req.method === "POST") {
      state.releaseLogout?.();
      send(res, 200, "ok");
      return;
    }

    if (url.pathname === "/api/auth/whoami" && req.method === "GET") {
      state.whoamiNetworkCalls++;
      const userAtRequestTime = state.currentUser;
      if (state.delayWhoami) {
        await new Promise((resolve) => {
          state.releaseWhoami = () => {
            state.releaseWhoami = null;
            resolve(undefined);
          };
        });
      }
      send(res, 200, userAtRequestTime);
      return;
    }

    if (url.pathname === "/api/auth/logout" && req.method === "POST") {
      if (state.failLogout) {
        res.destroy();
        return;
      }
      if (state.delayLogout) {
        await new Promise((resolve) => {
          state.releaseLogout = () => {
            state.releaseLogout = null;
            resolve(undefined);
          };
        });
      }
      state.currentUser = "logged-out";
      send(res, 200, "logged-out");
      return;
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      send(res, 200, pageSource, "text/html; charset=utf-8");
      return;
    }

    if (url.pathname === "/sw.js") {
      send(res, 200, swSource, "text/javascript; charset=utf-8");
      return;
    }

    const relativePath = url.pathname.replace(/^\//, "");
    const filePath = path.join(repoRoot, relativePath);
    if (
      filePath.startsWith(repoRoot) &&
      fs.existsSync(filePath) &&
      fs.statSync(filePath).isFile()
    ) {
      send(
        res,
        200,
        fs.readFileSync(filePath, "utf8"),
        contentTypeFor(filePath)
      );
      return;
    }

    send(res, 404, "Not found");
  });

  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind test server");
  }

  return {
    origin: `http://127.0.0.1:${address.port}`,
    state,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(undefined);
        });
      })
  };
}

/**
 * @param {import("@playwright/test").Page} page
 * @param {string} origin
 * @param {string} pathname
 * @param {{ method?: string }} [init]
 */
async function pageFetch(page, origin, pathname, init) {
  return page.evaluate(
    async ({ origin, pathname, init }) => {
      const response = await fetch(`${origin}${pathname}`, init);
      return {
        ok: response.ok,
        status: response.status,
        text: await response.text()
      };
    },
    { origin, pathname, init }
  );
}

/**
 * @param {string} origin
 */
async function readServerState(origin) {
  const response = await fetch(`${origin}/__test/state`);
  return response.json();
}

/**
 * @param {string} origin
 * @param {Record<string, unknown>} config
 */
async function configureServer(origin, config) {
  await fetch(`${origin}/__test/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(config)
  });
}

test.describe("service worker cache clear races", () => {
  test("GET started before logout does not cache a stale response that resolves after logout", async ({
    page
  }) => {
    const server = await startTestServer();
    try {
      await page.goto(`${server.origin}/`);
      await page.waitForFunction(
        () => /** @type {WindowWithServiceWorker} */ (window).__swReady === true
      );

      await configureServer(server.origin, { delayWhoami: true });

      const delayedWhoami = pageFetch(page, server.origin, "/api/auth/whoami");
      await expect
        .poll(async () => (await readServerState(server.origin)).whoamiPending)
        .toBe(true);

      const logout = await pageFetch(page, server.origin, "/api/auth/logout", {
        method: "POST"
      });
      expect(logout.text).toBe("logged-out");

      await fetch(`${server.origin}/__test/release-whoami`, { method: "POST" });
      const staleWhoami = await delayedWhoami;
      expect(staleWhoami.text).toBe("old-user");

      await configureServer(server.origin, { delayWhoami: false });

      const afterLogout = await pageFetch(
        page,
        server.origin,
        "/api/auth/whoami"
      );
      expect(afterLogout.text).toBe("logged-out");
    } finally {
      await server.close();
    }
  });

  test("GET started while logout is in flight does not remain cached after logout completes", async ({
    page
  }) => {
    const server = await startTestServer();
    try {
      await page.goto(`${server.origin}/`);
      await page.waitForFunction(
        () => /** @type {WindowWithServiceWorker} */ (window).__swReady === true
      );

      const firstWhoami = await pageFetch(
        page,
        server.origin,
        "/api/auth/whoami"
      );
      expect(firstWhoami.text).toBe("old-user");

      await configureServer(server.origin, {
        delayLogout: true,
        delayWhoami: true
      });

      const delayedLogout = pageFetch(page, server.origin, "/api/auth/logout", {
        method: "POST"
      });
      await expect
        .poll(async () => (await readServerState(server.origin)).logoutPending)
        .toBe(true);

      const delayedWhoami = pageFetch(page, server.origin, "/api/auth/whoami");
      await expect
        .poll(async () => (await readServerState(server.origin)).whoamiPending)
        .toBe(true);

      await fetch(`${server.origin}/__test/release-logout`, { method: "POST" });
      const logout = await delayedLogout;
      expect(logout.text).toBe("logged-out");

      await fetch(`${server.origin}/__test/release-whoami`, { method: "POST" });
      const staleWhoami = await delayedWhoami;
      expect(staleWhoami.text).toBe("old-user");

      await configureServer(server.origin, {
        delayWhoami: false,
        delayLogout: false
      });

      const afterLogout = await pageFetch(
        page,
        server.origin,
        "/api/auth/whoami"
      );
      expect(afterLogout.text).toBe("logged-out");
    } finally {
      await server.close();
    }
  });

  test("failed logout fetch still allows later GET responses to be cached", async ({
    page
  }) => {
    const server = await startTestServer();
    try {
      await page.goto(`${server.origin}/`);
      await page.waitForFunction(
        () => /** @type {WindowWithServiceWorker} */ (window).__swReady === true
      );

      await configureServer(server.origin, { failLogout: true });

      const logoutFailed = await page.evaluate(async (origin) => {
        try {
          await fetch(`${origin}/api/auth/logout`, { method: "POST" });
          return false;
        } catch {
          return true;
        }
      }, server.origin);
      expect(logoutFailed).toBe(true);

      await configureServer(server.origin, { failLogout: false });

      const firstWhoami = await pageFetch(
        page,
        server.origin,
        "/api/auth/whoami"
      );
      expect(firstWhoami.text).toBe("old-user");

      const callsAfterFirst = server.state.whoamiNetworkCalls;
      const secondWhoami = await pageFetch(
        page,
        server.origin,
        "/api/auth/whoami"
      );
      expect(secondWhoami.text).toBe("old-user");
      expect(server.state.whoamiNetworkCalls).toBe(callsAfterFirst);
    } finally {
      await server.close();
    }
  });
});

const ENABLE_ADBLOCK = true;

// Bound retry bursts separately from ordinary first-attempt fetch concurrency.
importScripts("./retry-policy.js?v=20261225-wisp-retry-presets01");
const scramjetRetrySemaphore = self.StreamJetRetryPolicy.createRetrySemaphore(6);

// Scramjet 2.x service worker, matching the official MercuryWorkshop demo.
// The Controller worker owns proxy routing; keep this handler intentionally small.
importScripts(
  "https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet-controller@0.1.0/dist/controller.sw.js"
);

// Activate the migration worker immediately so an older Scramjet 1.x worker
// cannot continue controlling this page after the branch is deployed.
self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    await self.clients.claim();
    // Do not block activation on CacheStorage reads or parsing the remote
    // ad-block list. The first proxied fetch hydrates the cache and waits for
    // it before routing, so ad-block coverage is preserved without delaying
    // the Scramjet controller handshake.
  })());
});

// Built-in protection is available immediately, even when the remote list
// has not been downloaded or the browser is offline.
const BUILTIN_AD_BLOCK_DOMAINS = new Set([
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "google-analytics.com",
  "googletagmanager.com",
  "adnxs.com",
  "criteo.com",
  "taboola.com",
  "outbrain.com",
  "pubmatic.com",
  "rubiconproject.com",
  "openx.net",
  "casalemedia.com",
  "scorecardresearch.com",
  "hotjar.com",
  "sentry.io",
  "connect.facebook.net",
  "amazon-adsystem.com",
  "adsrvr.org",
  "moatads.com",
  "quantserve.com",
  "zedo.com",
  "popads.net",
  "propellerads.com"
]);

const ENABLED_AD_BLOCK_DOMAINS = new Set(BUILTIN_AD_BLOCK_DOMAINS);
let remoteAdBlockDomains = new Set();
let blockedRequestsCount = 0;

// Compatibility identifiers for existing cached blocklists. Keep the CacheStorage request key
// and X-StatSJ-Fetched-At response header stable across branding updates.
const AD_BLOCKLIST_CACHE_NAME = "sw-adblock-cache";
const AD_BLOCKLIST_CACHE_KEY =
  new URL("__staticsj_adblock_domains__", self.registration.scope).href;
const AD_BLOCKLIST_TTL_MS = 24 * 60 * 60 * 1000;
const AD_BLOCKLIST_REMOTE_URL =
  "https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts";
const AD_BLOCKLIST_REFRESH_RETRY_MS = 5 * 60 * 1000;
const AD_BLOCKLIST_DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

const SCRAMJET_FRAME_PREFIX_PATH =
  new URL("scramjet/", self.registration.scope).pathname;

const AD_BLOCK_TRACKING_PATHS = [
  "/pagead/",
  "/adsbygoogle.js",
  "/gtag/js",
  "/fbevents.js",
  "/analytics.js"
];

const AD_BLOCK_TRANSPARENT_GIF = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
  0x01, 0x00, 0x01, 0x00,
  0x80, 0x00, 0x00,
  0xff, 0xff, 0xff, 0x00, 0x00, 0x00,
  0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x00, 0x00,
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
  0x00, 0x02, 0x02, 0x44, 0x01, 0x00,
  0x3b
]);

let adBlockCacheLoadPromise = null;
let adBlockRefreshPromise = null;
let lastAdBlockRefreshAttemptAt = 0;

function parseAdBlockDomainList(text) {
  const domains = new Set();

  for (const rawLine of String(text || "").split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!") ||
        line.startsWith("[") || line.startsWith("@@")) {
      continue;
    }

    // Support both hosts-file lists and common adblock domain rules.
    let candidate;
    if (line.startsWith("||")) {
      candidate = line.slice(2).split(/[\/^$|]/, 1)[0];
    } else {
      line = line.split("#", 1)[0].trim();
      if (!line) continue;
      const fields = line.split(/\s+/);
      const first = fields[0];
      const isHostsAddress =
        first === "0.0.0.0" || first === "127.0.0.1" ||
        first === "::" || first === "::1";
      candidate = fields.length > 1 && isHostsAddress ? fields[1] : first;
    }

    candidate = String(candidate || "")
      .trim()
      .toLowerCase()
      .replace(/^\*\./, "")
      .replace(/^\./, "")
      .replace(/\.$/, "");

    if (candidate.startsWith("http://") || candidate.startsWith("https://")) {
      try {
        candidate = new URL(candidate).hostname.toLowerCase();
      } catch {
        continue;
      }
    }

    if (AD_BLOCKLIST_DOMAIN_PATTERN.test(candidate)) {
      domains.add(candidate);
    }
  }

  return domains;
}

function replaceRemoteAdBlockDomains(nextDomains) {
  for (const domain of remoteAdBlockDomains) {
    if (!BUILTIN_AD_BLOCK_DOMAINS.has(domain)) {
      ENABLED_AD_BLOCK_DOMAINS.delete(domain);
    }
  }

  remoteAdBlockDomains = new Set(nextDomains);
  for (const domain of remoteAdBlockDomains) {
    ENABLED_AD_BLOCK_DOMAINS.add(domain);
  }
}

async function loadCachedAdBlockList() {
  if (!ENABLE_ADBLOCK) return;
  if (adBlockCacheLoadPromise) return adBlockCacheLoadPromise;

  adBlockCacheLoadPromise = (async () => {
    try {
      const cache = await caches.open(AD_BLOCKLIST_CACHE_NAME);
      const cached = await cache.match(AD_BLOCKLIST_CACHE_KEY);
      if (!cached) return;

      const fetchedAt = Number(cached.headers.get("X-StatSJ-Fetched-At"));
      const age = Date.now() - fetchedAt;
      if (!Number.isFinite(fetchedAt) || fetchedAt <= 0 ||
          age < 0 || age >= AD_BLOCKLIST_TTL_MS) {
        await cache.delete(AD_BLOCKLIST_CACHE_KEY);
        replaceRemoteAdBlockDomains(new Set());
        return;
      }

      const domains = parseAdBlockDomainList(await cached.text());
      if (domains.size >= 25) {
        replaceRemoteAdBlockDomains(domains);
        console.info("[StreamJet adblock] Loaded cached domains:", domains.size);
      } else {
        await cache.delete(AD_BLOCKLIST_CACHE_KEY);
      }
    } catch (error) {
      console.warn("[StreamJet adblock] Could not load cached list:", error);
    }
  })();

  return adBlockCacheLoadPromise;
}

function refreshAdBlockListIfNeeded() {
  if (!ENABLE_ADBLOCK) return Promise.resolve();
  if (adBlockRefreshPromise) return adBlockRefreshPromise;

  adBlockRefreshPromise = (async () => {
    await loadCachedAdBlockList();

    const cache = await caches.open(AD_BLOCKLIST_CACHE_NAME);
    const cached = await cache.match(AD_BLOCKLIST_CACHE_KEY);
    if (cached) {
      const fetchedAt = Number(cached.headers.get("X-StatSJ-Fetched-At"));
      const age = Date.now() - fetchedAt;
      if (Number.isFinite(fetchedAt) && fetchedAt > 0 &&
          age >= 0 && age < AD_BLOCKLIST_TTL_MS) {
        return;
      }

      await cache.delete(AD_BLOCKLIST_CACHE_KEY);
      replaceRemoteAdBlockDomains(new Set());
    }

    if (Date.now() - lastAdBlockRefreshAttemptAt < AD_BLOCKLIST_REFRESH_RETRY_MS) {
      return;
    }
    lastAdBlockRefreshAttemptAt = Date.now();

    const response = await fetch(AD_BLOCKLIST_REMOTE_URL, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) {
      throw new Error("Remote blocklist returned HTTP " + response.status);
    }

    const text = await response.text();
    const domains = parseAdBlockDomainList(text);
    if (domains.size < 25) {
      throw new Error("Remote blocklist did not contain enough valid domains.");
    }

    const fetchedAt = Date.now();
    await cache.put(AD_BLOCKLIST_CACHE_KEY, new Response(text, {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-StatSJ-Fetched-At": String(fetchedAt)
      }
    }));

    replaceRemoteAdBlockDomains(domains);
    console.info("[StreamJet adblock] Refreshed remote domains:", domains.size);
  })().finally(() => {
    adBlockRefreshPromise = null;
  });

  return adBlockRefreshPromise;
}
function extractScramjetDestination(requestUrl) {
  try {
    const proxyUrl = new URL(requestUrl);
    if (!proxyUrl.pathname.startsWith(SCRAMJET_FRAME_PREFIX_PATH)) return null;

    // Scramjet 2.x URLs are:
    // <prefix><controller-id>/<frame-id>/<encodeURIComponent(target URL)>.
    // Its own query metadata is outside the encoded destination segment.
    const suffix = proxyUrl.pathname.slice(SCRAMJET_FRAME_PREFIX_PATH.length);
    const controllerSeparator = suffix.indexOf("/");
    if (controllerSeparator < 1) return null;

    const frameSeparator = suffix.indexOf("/", controllerSeparator + 1);
    if (frameSeparator < 0) return null;

    const encodedTarget = suffix.slice(frameSeparator + 1);
    if (!encodedTarget) return null;

    const decodedTarget = decodeURIComponent(encodedTarget);
    const targetUrl = new URL(decodedTarget);
    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
      return null;
    }

    return targetUrl;
  } catch {
    // Unknown/unsupported URL shapes are passed through to Scramjet unchanged.
    return null;
  }
}

function isBlockedAdDomain(hostname) {
  let current = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  while (current) {
    if (ENABLED_AD_BLOCK_DOMAINS.has(current)) return true;
    const separator = current.indexOf(".");
    if (separator < 0) break;
    current = current.slice(separator + 1);
  }
  return false;
}

function isBlockedScramjetDestination(targetUrl) {
  if (isBlockedAdDomain(targetUrl.hostname)) return true;

  const targetPath = (targetUrl.pathname || "").toLowerCase();
  return AD_BLOCK_TRACKING_PATHS.some(signature => targetPath.includes(signature));
}

function createAdBlockResponse(request) {
  let body = "";
  let contentType = "text/plain";

  switch (request.destination) {
    case "script":
      body = "/* blocked */";
      contentType = "application/javascript";
      break;
    case "image":
      body = AD_BLOCK_TRANSPARENT_GIF;
      contentType = "image/gif";
      break;
    case "style":
    case "stylesheet":
      body = "";
      contentType = "text/css";
      break;
    default:
      body = "";
      contentType = "text/plain";
      break;
  }

  return new Response(request.method.toUpperCase() === "HEAD" ? null : body, {
    status: 200,
    statusText: "OK",
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-store"
    }
  });
}

// Stable service-worker message contract: older page/worker copies may overlap during upgrades.
function getAdBlockStatsMessage() {
  return {
    type: "staticsj-adblock-stats",
    enabled: ENABLE_ADBLOCK,
    blockedRequestsCount
  };
}

function recordBlockedAdRequest(event) {
  blockedRequestsCount += 1;

  // Also notify the requesting frame when it is still an active same-origin client.
  const clientId = event.clientId || event.resultingClientId;
  if (clientId) {
    void self.clients.get(clientId).then(client => {
      client?.postMessage(getAdBlockStatsMessage());
    }).catch(() => {});
  }
}

self.addEventListener("message", (event) => {
  if (event.data?.type !== "staticsj-adblock-stats-request") return;

  const target = event.ports?.[0] || event.source;
  if (target && typeof target.postMessage === "function") {
    target.postMessage(getAdBlockStatsMessage());
  }
});

function escapeNavigationErrorHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}
function createNavigationErrorResponse(request, error, targetUrl = extractScramjetDestination(request.url)) {
  const isDocument = request.mode === "navigate" || request.destination === "document";
  if (!isDocument) return new Response("", { status: 502, statusText: "Bad Gateway", headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  const target = targetUrl?.href || request.url;
  const hostname = targetUrl?.hostname || "the requested site";
  const message = String(error?.message || error || "The request could not be completed.").slice(0, 1200);
  const relayFailure = /wisp|relay|session.?rotat|connection.?throttled|service restart|websocket.*closed|socket.*closed/i.test(message);
  const category = relayFailure ? "Wisp relay connection issue" : "Target-site connection or TLS issue";
  const explanation = relayFailure ? "StreamJet could not complete the connection through its selected Wisp relay." : "The target site could not complete its connection. DNS resolution and TLS handshake failures can cause this.";
  const safeTarget = escapeNavigationErrorHtml(target);
  const safeHostname = escapeNavigationErrorHtml(hostname);
  const safeMessage = escapeNavigationErrorHtml(message);
  const safeCategory = escapeNavigationErrorHtml(category);
  const safeExplanation = escapeNavigationErrorHtml(explanation);
  const html = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>502 — Page could not load</title>" +
    "<style>:root{color-scheme:dark;font:16px/1.55 system-ui;background:#111318;color:#e8eaf0}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px}main{width:min(100%,620px);padding:30px;border:1px solid #303540;border-radius:16px;background:#1b1e25}h1{font-size:1.55rem}.host,pre{overflow-wrap:anywhere}p{color:#b8bfcc}pre{white-space:pre-wrap;background:#12151b;padding:12px;border-radius:8px}.actions{display:flex;gap:12px;margin-top:24px}button{border:0;border-radius:8px;padding:11px 16px;font:inherit;font-weight:600;cursor:pointer;background:#4b83ed;color:white}.secondary{background:#303744}</style></head><body><main>" +
    "<h1>502 — This page could not load</h1><p class=\"host\">Target: <strong>" + safeHostname + "</strong></p><p><strong>" + safeCategory + "</strong></p><p>" + safeExplanation + "</p><pre>" + safeMessage + "</pre>" +
    "<div class=\"actions\"><button id=\"reload\" type=\"button\">Reload</button><button id=\"search\" class=\"secondary\" type=\"button\">Search the web</button></div><span id=\"search-query\" hidden>" + safeHostname + "</span><span id=\"target-url\" hidden>" + safeTarget + "</span>" +
    "<script>document.getElementById(\"reload\").addEventListener(\"click\",function(){location.reload()});document.getElementById(\"search\").addEventListener(\"click\",function(){parent.postMessage({type:\"streamjet-error-search\",query:document.getElementById(\"search-query\").textContent},\"*\")});<\/script></main></body></html>";
  return new Response(html, { status: 502, statusText: "Bad Gateway", headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
function isScramjetNavigationRequest(request) {
  try {
    const requestUrl = new URL(request.url);
    return requestUrl.pathname.startsWith(SCRAMJET_FRAME_PREFIX_PATH);
  } catch {
    return false;
  }
}

async function routeWithNavigationErrorPage(event, route) {
  const request = event.request;
  try {
    const response = await route();

    // Scramjet can catch the transport exception itself and return an ordinary
    // HTTP 500 response. Inspect a clone so the caller's response body stays intact.
    if (response?.status === 500) {
      let diagnostic = "";
      try {
        diagnostic = await response.clone().text();
      } catch (error) {
        console.warn("[StreamJet navigation] Could not inspect Scramjet's 500 response:", error);
      }
      if (diagnostic.trimStart().startsWith("Internal Service Worker Error:")) {
        console.error("[StreamJet navigation] Scramjet returned an internal routing error:", diagnostic);
        return createNavigationErrorResponse(request, diagnostic);
      }
    }

    // Static hosts can answer unknown /scramjet/ paths with their own 404
    // instead of letting Scramjet handle the destination URL.
    if (response?.status === 404 &&
        (request.mode === "navigate" || request.destination === "document") &&
        isScramjetNavigationRequest(request)) {
      return createNavigationErrorResponse(
        request,
        "The proxied destination could not be reached. The /scramjet/ request fell through to the static host and returned HTTP 404."
      );
    }

    return response;
  } catch (error) {
    console.error("[StreamJet navigation] Proxied request failed:", error);
    return createNavigationErrorResponse(request, error);
  }
}
function isTargetConnectionFailure(value) {
  return /error code\s*[:=]?\s*35\b|ssl connect error|could not resolve host|name or service not known|getaddrinfo|dns resolution|failed to resolve/i.test(String(value?.message || value || ""));
}

function isCurl35Error(value) {
  return self.StreamJetRetryPolicy?.isCurl35Error(value) === true;
}

const RETRYABLE_CURL_ERROR_CODES = new Set([28, 52, 55, 56]);
const RETRYABLE_WISP_CLOSE_CODES = new Set([73, 1006, 1012, 1013]);
const RETRYABLE_SCRAMJET_ERROR_PATTERN =
  /error\s+code\s*[:=]?\s*(?:28|52|55|56)\b|timed\s+out|empty\s+reply|connection\s+reset|too many subrequests|connection.?throttled|session.?rotat|service restart|wisp.*closed|close.*(?:1012|0x49|73)|0x49/i;

function isRetryableScramjetError(error, seen = new Set()) {
  if (!error || (typeof error !== "object" && typeof error !== "string")) {
    return RETRYABLE_SCRAMJET_ERROR_PATTERN.test(String(error));
  }

  if (typeof error === "string") {
    return RETRYABLE_SCRAMJET_ERROR_PATTERN.test(error);
  }

  if (seen.has(error)) return false;
  seen.add(error);

  if (RETRYABLE_CURL_ERROR_CODES.has(Number(error.code))) return true;
  if (RETRYABLE_WISP_CLOSE_CODES.has(Number(error.closeCode))) return true;
  if (Number(error.code) === 73 &&
      /wisp|close|throttl|rotat/i.test(String(error.message || error))) return true;
  if (RETRYABLE_WISP_CLOSE_CODES.has(Number(error.code)) &&
      /wisp|close|throttl|rotat|service/i.test(String(error.message || error))) return true;
  if (RETRYABLE_SCRAMJET_ERROR_PATTERN.test(
    String(error.message || error)
  )) {
    return true;
  }

  for (const nested of [error.cause, error.primaryError, error.fallbackError, error.rotationError]) {
    if (isRetryableScramjetError(nested, seen)) return true;
  }
  return false;
}

async function routeWithScramjetRetry(event) {
  const request = event.request;
  const method = request.method.toUpperCase();
  const canRetry = (method === "GET" || method === "HEAD") && !request.body;
  const isTopLevelNavigation = request.mode === "navigate" || request.destination === "document";
  const retryTarget = extractScramjetDestination(request.url)?.href || request.url;
  let retries = 0;
  let curl35Retries = 0;
  let releaseRetrySlot = null;

  try {
    while (true) {
      let quickCurl35Retry = false;
      let hasTransientResponseError = false;
      let diagnosticResponseText = "";

      try {
        const response = await self.$scramjetController.route(event);
        if (canRetry && response.status === 500) {
          try {
            diagnosticResponseText = await response.clone().text();
            if (isTargetConnectionFailure(diagnosticResponseText)) {
              if (isTopLevelNavigation && curl35Retries < 1 && isCurl35Error(diagnosticResponseText)) {
                quickCurl35Retry = true;
              } else {
                throw new Error(diagnosticResponseText);
              }
            } else {
              hasTransientResponseError = isRetryableScramjetError(diagnosticResponseText);
            }
          } catch (error) {
            if (isTargetConnectionFailure(error)) {
              if (isTopLevelNavigation && curl35Retries < 1 && isCurl35Error(error)) {
                quickCurl35Retry = true;
              } else {
                throw error;
              }
            }
          }
        }

        if (releaseRetrySlot) {
          releaseRetrySlot();
          releaseRetrySlot = null;
        }
        if (!quickCurl35Retry && !hasTransientResponseError) return response;
        if (retries >= 2) {
          throw new Error(diagnosticResponseText || "Wisp relay request failed after retries.");
        }
      } catch (error) {
        if (releaseRetrySlot) {
          releaseRetrySlot();
          releaseRetrySlot = null;
        }
        quickCurl35Retry = isTopLevelNavigation && curl35Retries < 1 && isCurl35Error(error);
        if (!quickCurl35Retry &&
            (!canRetry || !isRetryableScramjetError(error) || retries >= 2)) {
          throw error;
        }
      }

      retries++;
      if (quickCurl35Retry) curl35Retries++;
      console.warn(
        "[StreamJet retry] " +
        (quickCurl35Retry ? "Retrying one Curl 35 navigation error" : "Retrying transient transport failure") +
        " for " + retryTarget + " (" + retries + "/2)."
      );

      releaseRetrySlot = await scramjetRetrySemaphore.acquire();
      const delayMs = quickCurl35Retry
        ? self.StreamJetRetryPolicy.CURL35_NAVIGATION_RETRY_DELAY_MS
        : self.StreamJetRetryPolicy.getJitteredRetryDelayMs(Math.min(retries, 2));
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  } finally {
    if (releaseRetrySlot) releaseRetrySlot();
  }
}

self.addEventListener("fetch", (event) => {
  const controller = self.$scramjetController;
  const request = event.request;
  const isTopLevelDocument = request.mode === "navigate" || request.destination === "document";

  // A rewritten navigation can miss Scramjet's router entirely. Intercept that
  // /scramjet/ request anyway, so a static-host 404 becomes the useful 502 page.
  if (!controller?.shouldRoute(event)) {
    if (isTopLevelDocument && isScramjetNavigationRequest(request)) {
      event.respondWith(routeWithNavigationErrorPage(event, () => fetch(request)));
    }
    return;
  }
  const method = request.method.toUpperCase();
  const canRetry =
    (method === "GET" || method === "HEAD") && !request.body;

  if (!ENABLE_ADBLOCK) {
    event.respondWith(routeWithNavigationErrorPage(event, () =>
      canRetry ? routeWithScramjetRetry(event) : controller.route(event)
    ));
    return;
  }

  // Refresh the remote list in the fetch event's background lifetime. This
  // does not hold up respondWith(), and the built-in list is already active.
  const cacheLoad = loadCachedAdBlockList();
  event.waitUntil(cacheLoad.catch(error => {
    console.warn("[StreamJet adblock] Cache load failed:", error);
  }));
  event.waitUntil(cacheLoad.then(() => refreshAdBlockListIfNeeded()).catch(error => {
    console.warn("[StreamJet adblock] Background list refresh failed:", error);
  }));

  const targetUrl = extractScramjetDestination(request.url);

  // Built-in domains and path signatures are checked synchronously before
  // any call to the Scramjet router, so blocked requests use no Wisp socket.
  if (targetUrl && isBlockedScramjetDestination(targetUrl)) {
    recordBlockedAdRequest(event);
    event.respondWith(Promise.resolve(createAdBlockResponse(request)));
    return;
  }

  event.respondWith((async () => {
    // On a restarted worker, hydrate the last fresh 24-hour cache before
    // forwarding the request. The remote network refresh itself is not awaited.
    await cacheLoad.catch(() => {});

    if (targetUrl && isBlockedScramjetDestination(targetUrl)) {
      recordBlockedAdRequest(event);
      return createAdBlockResponse(request);
    }

    return routeWithNavigationErrorPage(event, () =>
      canRetry ? routeWithScramjetRetry(event) : controller.route(event)
    );
  })());
});

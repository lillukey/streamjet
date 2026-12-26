(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetWispRouting = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const ANURA_WISP = "wss://anura.pro/";
  const DEFAULT_WISP_ENDPOINT = "wss://wispcloud.lucas0li0825.workers.dev/";
  const FASTWISP_WISP = "wss://fastwisp.onrender.com/wisp/";
  const BUILT_IN_WISP_SERVERS = Object.freeze([
    Object.freeze({ name: "Anura", url: ANURA_WISP }),
    Object.freeze({ name: "Cloudflare Wisp", url: DEFAULT_WISP_ENDPOINT }),
    Object.freeze({ name: "Render Wisp", url: FASTWISP_WISP })
  ]);
  const FAILOVER_ORDER = Object.freeze([ANURA_WISP, DEFAULT_WISP_ENDPOINT, FASTWISP_WISP]);
  const RECOVERY_FAILURE_THRESHOLD = 2;
  const RECOVERY_FAILURE_WINDOW_MS = 60_000;
  const REQUEST_TIMEOUT_MS = 15_000;
  const MAX_SESSION_RETRIES = 2;
  const CURL35_NAVIGATION_RETRY_DELAY_MS = 300;

  function normalizeEndpoint(value) {
    try {
      const url = new URL(String(value ?? "").trim());
      if (!["ws:", "wss:"].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
      if (!url.pathname.endsWith("/")) url.pathname += "/";
      return url.href;
    } catch { return null; }
  }

  function normalizeHostname(value) {
    return String(value ?? "").trim().toLowerCase().replace(/\.$/, "");
  }

  function getDestinationRouteCacheKey(hostname, primaryValue = DEFAULT_WISP_ENDPOINT) {
    const host = normalizeHostname(hostname);
    const primary = normalizeEndpoint(primaryValue);
    return host && primary ? host + "|" + primary : null;
  }

  function findInErrorChain(error, predicate, seen = new Set(), depth = 0) {
    if (depth > 5 || error == null || seen.has(error)) return false;
    seen.add(error);
    if (typeof error === "string") return predicate({ message: error });
    if (typeof error !== "object") return false;
    return predicate(error) || findInErrorChain(error.cause, predicate, seen, depth + 1);
  }

  function isCurlError(error, expectedCode) {
    const code = Number(expectedCode);
    return findInErrorChain(error, item => {
      const itemCode = Number(item.code ?? item.errno);
      const message = String(item.message || item.reason || "");
      if (itemCode === code) return true;
      if (code === 35) return /(?:curl\s*)?(?:error\s+code\s*)35\b|SSL connect error/i.test(message);
      if (code === 55) return /(?:curl\s*)?(?:error\s+code\s*)55\b|failed sending data to the peer/i.test(message);
      if (code === 56) return /(?:curl\s*)?(?:error\s+code\s*)56\b|failure with receiving network data/i.test(message);
      return false;
    });
  }

  const isCurl35Error = error => isCurlError(error, 35);
  const isCurl55Or56Error = error => isCurlError(error, 55) || isCurlError(error, 56);

  function isRequestAbort(error) {
    return findInErrorChain(error, item =>
      item.name === "AbortError" || String(item.code || "").toUpperCase() === "ABORT_ERR"
    );
  }

  function shouldCountTransportFailure(error) {
    return Boolean(error) && !isCurl35Error(error) && !isRequestAbort(error);
  }

  function getFailoverCandidates(currentUrl) {
    const current = normalizeEndpoint(currentUrl);
    return FAILOVER_ORDER.filter(url => url !== current);
  }

  return {
    ANURA_WISP, DEFAULT_WISP_ENDPOINT, FASTWISP_WISP,
    BUILT_IN_WISP_SERVERS, FAILOVER_ORDER,
    RECOVERY_FAILURE_THRESHOLD, RECOVERY_FAILURE_WINDOW_MS,
    REQUEST_TIMEOUT_MS, MAX_SESSION_RETRIES, CURL35_NAVIGATION_RETRY_DELAY_MS,
    normalizeEndpoint, normalizeHostname, getDestinationRouteCacheKey,
    isCurlError, isCurl35Error, isCurl55Or56Error, isRequestAbort,
    shouldCountTransportFailure, getFailoverCandidates
  };
});

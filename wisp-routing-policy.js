(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetWispRouting = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_WISP_ENDPOINT = "wss://wispcloud.lucas0li0825.workers.dev/";
  const RECOVERY_FAILURE_THRESHOLD = 2;
  const RECOVERY_FAILURE_WINDOW_MS = 60_000;
  const REQUEST_TIMEOUT_MS = 15_000;

  function normalizeEndpoint(value) {
    try {
      const url = new URL(String(value ?? "").trim());
      if (!["ws:", "wss:"].includes(url.protocol) ||
          !url.hostname || url.username || url.password) return null;
      if (!url.pathname.endsWith("/")) url.pathname += "/";
      return url.href;
    } catch {
      return null;
    }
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
    if (depth > 5 || !error || typeof error !== "object" || seen.has(error)) return false;
    seen.add(error);
    return predicate(error) || findInErrorChain(error.cause, predicate, seen, depth + 1);
  }

  function isCurl35Error(error) {
    return findInErrorChain(error, item => {
      const code = Number(item.code ?? item.errno);
      const message = String(item.message || item.reason || "");
      return code === 35 ||
        /(?:curl\s*)?(?:error\s+code\s*)35\b|SSL connect error/i.test(message);
    });
  }

  function isRequestAbort(error) {
    return findInErrorChain(error, item => {
      const code = String(item.code || "").toUpperCase();
      const name = String(item.name || "");
      return name === "AbortError" || code === "ABORT_ERR";
    });
  }

  function shouldCountTransportFailure(error) {
    return Boolean(error) && !isCurl35Error(error) && !isRequestAbort(error);
  }

  return {
    DEFAULT_WISP_ENDPOINT,
    RECOVERY_FAILURE_THRESHOLD,
    RECOVERY_FAILURE_WINDOW_MS,
    REQUEST_TIMEOUT_MS,
    normalizeEndpoint,
    normalizeHostname,
    getDestinationRouteCacheKey,
    isCurl35Error,
    isRequestAbort,
    shouldCountTransportFailure
  };
});

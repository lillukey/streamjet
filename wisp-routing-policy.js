(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetWispRouting = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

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

  function getBuiltInFallbackWispUrl(primaryValue, endpoints = {}) {
    const primary = normalizeEndpoint(primaryValue);
    if (!primary) return null;
    const routes = [
      [normalizeEndpoint(endpoints.anura), normalizeEndpoint(endpoints.render)],
      [normalizeEndpoint(endpoints.render), normalizeEndpoint(endpoints.cloudflare)],
      [normalizeEndpoint(endpoints.cloudflare), normalizeEndpoint(endpoints.render)]
    ];
    const match = routes.find(([source, fallback]) =>
      source === primary && fallback && fallback !== primary
    );
    return match?.[1] || null;
  }

  function getDestinationRouteCacheKey(hostname, primaryValue) {
    const host = normalizeHostname(hostname);
    const primary = normalizeEndpoint(primaryValue);
    return host && primary ? host + "|" + primary : null;
  }

  function isReplayableRequest(method, body) {
    const verb = String(method || "GET").toUpperCase();
    return (verb === "GET" || verb === "HEAD") && body == null;
  }

  return {
    normalizeEndpoint,
    normalizeHostname,
    getBuiltInFallbackWispUrl,
    getDestinationRouteCacheKey,
    isReplayableRequest
  };
});

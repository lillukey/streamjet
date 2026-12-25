(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetServiceWorkerControl = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function parseScriptURL(value) {
    try {
      const url = new URL(String(value || ""));
      if (url.protocol !== "https:" && url.protocol !== "http:") return null;
      return url;
    } catch {
      return null;
    }
  }

  // Script URLs can differ only by a cache-busting query parameter even when
  // they are the same worker entry point and registration scope.
  function isSameScriptPath(currentScriptURL, expectedScriptURL) {
    const current = parseScriptURL(currentScriptURL);
    const expected = parseScriptURL(expectedScriptURL);
    return Boolean(
      current &&
      expected &&
      current.origin === expected.origin &&
      current.pathname === expected.pathname
    );
  }

  function isExactScriptURL(currentScriptURL, expectedScriptURL) {
    const current = parseScriptURL(currentScriptURL);
    const expected = parseScriptURL(expectedScriptURL);
    return Boolean(current && expected && current.href === expected.href);
  }

  function shouldReloadForControllerChange(previousScriptURL, nextScriptURL, expectedScriptURL) {
    return isSameScriptPath(previousScriptURL, expectedScriptURL) &&
      isSameScriptPath(nextScriptURL, expectedScriptURL) &&
      !isExactScriptURL(previousScriptURL, expectedScriptURL) &&
      isExactScriptURL(nextScriptURL, expectedScriptURL);
  }

  return {
    isSameScriptPath,
    isExactScriptURL,
    shouldReloadForControllerChange
  };
});

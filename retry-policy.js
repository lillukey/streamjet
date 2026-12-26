(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetRetryPolicy = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CURL35_NAVIGATION_RETRY_DELAY_MS = 300;

  function findCurlError(error, code, seen = new Set(), depth = 0) {
    if (depth > 5 || error == null || seen.has(error)) return false;
    seen.add(error);
    if (typeof error === "string") {
      const patterns = {
        35: /error\\s+code\\s*[:=]?\\s*35\\b|SSL connect error/i,
        55: /error\\s+code\\s*[:=]?\\s*55\\b|failed sending data to the peer/i,
        56: /error\\s+code\\s*[:=]?\\s*56\\b|failure with receiving network data/i
      };
      return patterns[code]?.test(error) || false;
    }
    if (typeof error !== "object") return false;
    if (Number(error.code ?? error.errno) === Number(code)) return true;
    return findCurlError(error.message || error.reason || "", code, seen, depth + 1) ||
      findCurlError(error.cause, code, seen, depth + 1);
  }

  const RETRY_DELAY_RANGES = Object.freeze({
    1: Object.freeze([150, 450]),
    2: Object.freeze([450, 950])
  });

  function getJitteredRetryDelayMs(retryNumber, random = Math.random) {
    const range = RETRY_DELAY_RANGES[retryNumber];
    if (!range) {
      throw new RangeError("retryNumber must be 1 or 2.");
    }

    const sampleValue = Number(random());
    const sample = Number.isFinite(sampleValue)
      ? Math.min(1 - Number.EPSILON, Math.max(0, sampleValue))
      : 0;
    const [minimum, maximum] = range;
    return minimum + Math.floor(sample * (maximum - minimum + 1));
  }

  function createRetrySemaphore(maxConcurrent = 6) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new TypeError("maxConcurrent must be a positive safe integer.");
    }

    let active = 0;
    const waiting = [];

    function makeRelease() {
      let released = false;
      return () => {
        if (released) return;
        released = true;

        const next = waiting.shift();
        if (next) {
          // Transfer this active slot directly to the next waiter.
          next(makeRelease());
        } else {
          active--;
        }
      };
    }

    function acquire() {
      if (active < maxConcurrent) {
        active++;
        return Promise.resolve(makeRelease());
      }
      return new Promise(resolve => waiting.push(resolve));
    }

    return {
      acquire,
      get activeCount() {
        return active;
      },
      get queuedCount() {
        return waiting.length;
      },
      get maxConcurrent() {
        return maxConcurrent;
      }
    };
  }

  return {
    getJitteredRetryDelayMs,
    createRetrySemaphore,
    isCurlError: findCurlError,
    isCurl35Error: error => findCurlError(error, 35),
    isCurl55Or56Error: error => findCurlError(error, 55) || findCurlError(error, 56),
    CURL35_NAVIGATION_RETRY_DELAY_MS
  };
});

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetRetryPolicy = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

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
    createRetrySemaphore
  };
});

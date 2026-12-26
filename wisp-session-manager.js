(function (root, factory) {
  let policy = root?.StreamJetWispRouting || null;
  if (!policy && typeof module === "object" && module.exports) {
    try { policy = require("./wisp-routing-policy.js"); } catch {}
  }
  const api = factory(policy);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetWispSession = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (routingPolicy) {
  "use strict";

  const DEFAULT_FAILURE_THRESHOLD = 2;
  const DEFAULT_FAILURE_WINDOW_MS = 60_000;
  const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

  function isSessionRotationError(error, seen = new Set(), depth = 0) {
    if (depth > 5 || !error || typeof error !== "object" || seen.has(error)) return false;
    seen.add(error);
    return error.wispSessionFailure === true ||
      error.scope === "wisp-session" ||
      error.name === "WispSessionError" ||
      isSessionRotationError(error.cause, seen, depth + 1);
  }

  function normalizeHostname(remote) {
    let hostname = "";
    if (typeof remote === "string") {
      try { hostname = new URL(remote).hostname; }
      catch { hostname = remote; }
    } else {
      hostname = remote?.hostname || remote?.host || "";
    }
    return routingPolicy?.normalizeHostname
      ? routingPolicy.normalizeHostname(hostname)
      : String(hostname).trim().toLowerCase().replace(/\.$/, "");
  }

  class RotatingWispClient {
    constructor(client, wispUrl, ClientClass, options = {}) {
      if (!client || typeof client.request !== "function" ||
          typeof client.connect !== "function" || typeof ClientClass !== "function") {
        throw new TypeError("RotatingWispClient requires a Libcurl client and constructor.");
      }
      this.client = client;
      this.wispUrl = String(wispUrl);
      this.ClientClass = ClientClass;
      this.rotationPromise = null;
      this.initPromise = null;
      this.initialized = Boolean(client.ready);
      this.generation = 0;
      this.rotationRequired = false;
      this.lastRotationError = null;
      this.clientStates = new WeakMap();
      this.clientStates.set(client, { client, activeRequests: 0, retired: false, disposed: false });

      this.failureThreshold = Math.max(2, Number(
        options.failureThreshold ??
        routingPolicy?.RECOVERY_FAILURE_THRESHOLD ??
        DEFAULT_FAILURE_THRESHOLD
      ));
      this.failureWindowMs = Math.max(1_000, Number(
        options.failureWindowMs ??
        routingPolicy?.RECOVERY_FAILURE_WINDOW_MS ??
        DEFAULT_FAILURE_WINDOW_MS
      ));
      this.requestTimeoutMs = Math.max(0, Number(
        options.requestTimeoutMs ??
        routingPolicy?.REQUEST_TIMEOUT_MS ??
        DEFAULT_REQUEST_TIMEOUT_MS
      ));
      this.failedHostnames = new Set();
      this.failureWindowStartedAt = 0;
    }

    getClientState(client) {
      let state = this.clientStates.get(client);
      if (!state) {
        state = { client, activeRequests: 0, retired: false, disposed: false };
        this.clientStates.set(client, state);
      }
      return state;
    }

    releaseClientRequest(state) {
      if (state.activeRequests > 0) state.activeRequests--;
      this.disposeRetiredClient(state);
    }

    retireClient(client) {
      const state = this.getClientState(client);
      state.retired = true;
      this.disposeRetiredClient(state);
    }

    disposeRetiredClient(state) {
      if (!state.retired || state.disposed || state.activeRequests !== 0) return;
      state.disposed = true;
      try {
        const result = state.client?.session?.close?.();
        if (result && typeof result.then === "function") {
          result.catch(error => console.warn("[StreamJet transport] Retired session cleanup failed:", error));
        }
      } catch (error) {
        console.warn("[StreamJet transport] Retired session cleanup failed:", error);
      }
    }

    resetFailureStreak() {
      this.failedHostnames.clear();
      this.failureWindowStartedAt = 0;
    }

    recordTransportSuccess(_hostname, sourceClient) {
      // Outcomes from a retired client must never alter the new session's health.
      if (this.client !== sourceClient) return;
      this.resetFailureStreak();
    }

    async recordTransportFailure(hostname, error, sourceClient) {
      if (this.client !== sourceClient) return false;
      if (!isSessionRotationError(error) &&
          !(routingPolicy?.shouldCountTransportFailure
            ? routingPolicy.shouldCountTransportFailure(error)
            : Boolean(error))) {
        // A single destination TLS/Curl-35 error or a caller cancellation is
        // host-specific noise, not evidence that the multiplexed Wisp session is wedged.
        return false;
      }

      const now = Date.now();
      if (!this.failureWindowStartedAt ||
          now - this.failureWindowStartedAt > this.failureWindowMs) {
        this.resetFailureStreak();
        this.failureWindowStartedAt = now;
      }

      if (hostname) this.failedHostnames.add(hostname);
      const explicitlySessionScoped = isSessionRotationError(error);
      const thresholdReached = this.failedHostnames.size >= this.failureThreshold;

      if (!explicitlySessionScoped && !thresholdReached) {
        console.warn("[StreamJet transport] Destination failure recorded; shared session retained:", {
          hostname,
          distinctFailedHosts: this.failedHostnames.size,
          requiredDistinctHosts: this.failureThreshold,
          message: String(error?.message || error)
        });
        return false;
      }

      const failedHosts = [...this.failedHostnames];
      const reason = explicitlySessionScoped
        ? error
        : new Error(
          "Wisp transport recovery threshold reached after failures across " +
          failedHosts.join(", ") + ". Last error: " + String(error?.message || error)
        );
      if (reason !== error) reason.cause = error;

      try {
        await this.rotateSession(reason, sourceClient);
        return true;
      } catch (rotationError) {
        console.warn("[StreamJet transport] Session recovery attempt failed; next request will retry:", rotationError);
        return false;
      }
    }

    trackResponseBody(body, release, hostname, sourceClient) {
      if (!body || typeof body.getReader !== "function" || typeof ReadableStream !== "function") {
        release();
        return body;
      }
      let reader;
      try { reader = body.getReader(); }
      catch {
        release();
        return body;
      }

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        try { reader.releaseLock(); } catch {}
        release();
      };

      const thisOwner = this;
      try {
        return new ReadableStream({
          async pull(controller) {
            try {
              const result = await reader.read();
              if (result.done) {
                thisOwner.recordTransportSuccess(hostname, sourceClient);
                controller.close();
                finish();
              } else {
                controller.enqueue(result.value);
              }
            } catch (error) {
              await thisOwner.recordTransportFailure(hostname, error, sourceClient);
              controller.error(error);
              finish();
            }
          },
          async cancel(reason) {
            try { await reader.cancel(reason); }
            finally { finish(); }
          }
        });
      } catch {
        try { reader.releaseLock(); } catch {}
        release();
        return body;
      }
      // Preserve the manager instance inside the underlying ReadableStream callbacks.
    }

    get ready() {
      return Boolean(this.client?.ready && !this.rotationPromise && !this.rotationRequired);
    }

    async init() {
      if (this.rotationPromise) await this.rotationPromise;
      if (this.rotationRequired) {
        await this.rotateSession(this.lastRotationError || "consecutive transport failures", this.client);
      }
      if (this.initialized) return;
      if (this.initPromise) return this.initPromise;

      const initializingClient = this.client;
      this.initPromise = Promise.resolve()
        .then(() => initializingClient.init())
        .then(() => {
          if (this.client === initializingClient) this.initialized = true;
        })
        .finally(() => {
          this.initPromise = null;
        });
      return this.initPromise;
    }

    async rotateSession(reason, failedClient = this.client) {
      if (this.client !== failedClient) return this.client;
      if (this.rotationPromise) return this.rotationPromise;
      const previousClient = this.client;

      this.rotationPromise = Promise.resolve().then(async () => {
        const replacement = new this.ClientClass({
          wisp: this.wispUrl,
          connections: [60, 50, 6]
        });
        await replacement.init();
        this.client = replacement;
        this.getClientState(replacement);
        this.initialized = true;
        this.rotationRequired = false;
        this.lastRotationError = null;
        this.resetFailureStreak();
        this.generation++;
        this.retireClient(previousClient);
        console.warn("[StreamJet transport] Recreated Wisp session on the primary endpoint:", {
          wisp: this.wispUrl,
          generation: this.generation,
          reason: String(reason?.message || reason || "transport recovery")
        });
        return replacement;
      }).finally(() => {
        this.rotationPromise = null;
      });

      try {
        return await this.rotationPromise;
      } catch (error) {
        if (this.client === previousClient) {
          this.initialized = false;
          this.rotationRequired = true;
          this.lastRotationError = error;
        }
        throw error;
      }
    }

    // Compatibility alias retained for any older in-repo callers.
    rotate(reason, failedClient = this.client) {
      return this.rotateSession(reason, failedClient);
    }

    async request(remote, method, body, headers, signal) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError");
      }
      await this.init();

      const hostname = normalizeHostname(remote);
      const currentClient = this.client;
      const state = this.getClientState(currentClient);
      state.activeRequests++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.releaseClientRequest(state);
      };

      const controller = new AbortController();
      const abortFromCaller = () => {
        const reason = signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError");
        controller.abort(reason);
      };
      signal?.addEventListener("abort", abortFromCaller, { once: true });
      if (signal?.aborted) abortFromCaller();

      let timeoutError = null;
      let requestTimer = null;
      let abortReject;
      const callerAbort = new Promise((_, reject) => { abortReject = reject; });
      const onCallerAbort = () => abortReject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError")
      );
      signal?.addEventListener("abort", onCallerAbort, { once: true });

      const operation = Promise.resolve().then(() =>
        currentClient.request(remote, method, body, headers, controller.signal)
      );
      const racers = [operation, callerAbort];
      if (this.requestTimeoutMs > 0) {
        racers.push(new Promise((_, reject) => {
          requestTimer = setTimeout(() => {
            timeoutError = new Error(
              "Wisp request to " + (hostname || "unknown host") +
              " timed out after " + this.requestTimeoutMs + "ms."
            );
            controller.abort(timeoutError);
            reject(timeoutError);
          }, this.requestTimeoutMs);
        }));
      }

      try {
        const response = await Promise.race(racers);
        this.recordTransportSuccess(hostname, currentClient);
        if (response && response.body && typeof response.body.getReader === "function") {
          return {
            ...response,
            body: this.trackResponseBody(response.body, release, hostname, currentClient)
          };
        }
        release();
        return response;
      } catch (error) {
        controller.abort(timeoutError || error);
        release();
        if (!signal?.aborted) {
          await this.recordTransportFailure(hostname, timeoutError || error, currentClient);
        }
        throw timeoutError || error;
      } finally {
        clearTimeout(requestTimer);
        signal?.removeEventListener("abort", abortFromCaller);
        signal?.removeEventListener("abort", onCallerAbort);
      }
    }

    meta(...args) {
      return this.init().then(() => this.client.meta(...args));
    }

    connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
      const currentClient = this.client;
      const state = this.getClientState(currentClient);
      state.activeRequests++;
      let released = false;
      let terminal = false;
      let releaseTimer = null;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(releaseTimer);
        this.releaseClientRequest(state);
      };

      let pair;
      try {
        pair = currentClient.connect(
          url,
          protocols,
          requestHeaders,
          (protocol, extensions) => { if (!terminal) onopen(protocol, extensions); },
          data => { if (!terminal) onmessage(data); },
          (code, reason) => {
            if (terminal) return;
            terminal = true;
            release();
            onclose(code, reason);
          },
          error => {
            if (terminal) return;
            terminal = true;
            release();
            onerror(error);
          }
        );
      } catch (error) {
        terminal = true;
        release();
        throw error;
      }

      return [
        data => { if (!terminal) pair[0](data); },
        (code, reason) => {
          if (terminal) return;
          try { pair[1](code, reason); }
          finally {
            if (!terminal) releaseTimer = setTimeout(release, 2_000);
          }
        }
      ];
    }
  }

  return { RotatingWispClient, isSessionRotationError, normalizeHostname };
});

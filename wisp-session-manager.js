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

  function isSessionRotationError(error, seen = new Set(), depth = 0) {
    if (depth > 5 || error == null || seen.has(error)) return false;
    seen.add(error);
    if (typeof error === "string") {
      return /error\s+code\s*[:=]?\s*(?:55|56)\b|failed sending data to the peer|failure with receiving network data/i.test(error);
    }
    if (typeof error !== "object") return false;
    const code = Number(error.code ?? error.errno);
    const message = String(error.message || error.reason || "");
    if (code === 55 || code === 56 ||
        /error\s+code\s*[:=]?\s*(?:55|56)\b|failed sending data to the peer|failure with receiving network data/i.test(message)) {
      return true;
    }
    return error.wispSessionFailure === true ||
      error.scope === "wisp-session" ||
      error.name === "WispSessionError" ||
      isSessionRotationError(error.cause, seen, depth + 1);
  }

  function isCurl55Or56Error(error) {
    if (routingPolicy?.isCurl55Or56Error) return routingPolicy.isCurl55Or56Error(error);
    const seen = new Set();
    let current = error;
    for (let depth = 0; depth < 6 && current && !seen.has(current); depth++) {
      seen.add(current);
      const code = Number(current.code ?? current.errno);
      const message = String(current.message || current.reason || current || "");
      if (code === 55 || code === 56 ||
          /error\s+code\s*[:=]?\s*(?:55|56)\b|failed sending data to the peer|failure with receiving network data/i.test(message)) {
        return true;
      }
      current = current.cause;
    }
    return false;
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
        options.failureThreshold ?? routingPolicy?.RECOVERY_FAILURE_THRESHOLD ?? 2
      ));
      this.failureWindowMs = Math.max(1_000, Number(
        options.failureWindowMs ?? routingPolicy?.RECOVERY_FAILURE_WINDOW_MS ?? 60_000
      ));
      this.requestTimeoutMs = Math.max(0, Number(
        options.requestTimeoutMs ?? routingPolicy?.REQUEST_TIMEOUT_MS ?? 15_000
      ));
      this.maxSessionRetries = Math.max(0, Number(
        options.maxSessionRetries ?? routingPolicy?.MAX_SESSION_RETRIES ?? 2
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
      if (this.client !== sourceClient) return;
      this.resetFailureStreak();
    }

    async recordTransportFailure(hostname, error, sourceClient) {
      if (this.client !== sourceClient) return false;
      if (!isSessionRotationError(error) &&
          !(routingPolicy?.shouldCountTransportFailure
            ? routingPolicy.shouldCountTransportFailure(error)
            : Boolean(error))) return false;

      const now = Date.now();
      if (!this.failureWindowStartedAt || now - this.failureWindowStartedAt > this.failureWindowMs) {
        this.resetFailureStreak();
        this.failureWindowStartedAt = now;
      }

      if (hostname) this.failedHostnames.add(hostname);
      const explicitSessionError = isSessionRotationError(error);
      const thresholdReached = this.failedHostnames.size >= this.failureThreshold;
      if (!explicitSessionError && !thresholdReached) {
        console.warn("[StreamJet transport] Destination failure recorded; shared session retained:", {
          hostname,
          distinctFailedHosts: this.failedHostnames.size,
          requiredDistinctHosts: this.failureThreshold,
          message: String(error?.message || error)
        });
        return false;
      }

      const failedHosts = [...this.failedHostnames];
      const reason = explicitSessionError ? error : new Error(
        "Wisp recovery threshold reached across " + failedHosts.join(", ") +
        ". Last error: " + String(error?.message || error)
      );
      if (reason !== error) reason.cause = error;

      try {
        await this.rotateSession(reason, sourceClient);
        return true;
      } catch (rotationError) {
        console.warn("[StreamJet transport] Session recovery attempt failed:", rotationError);
        return false;
      }
    }

    getResponseHeader(headers, name) {
      const target = String(name).toLowerCase();
      if (headers && typeof headers.get === "function") return String(headers.get(target) || "");
      if (Array.isArray(headers)) {
        const item = headers.find(entry =>
          Array.isArray(entry) && String(entry[0] || "").toLowerCase() === target
        );
        return item ? String(item[1] ?? "") : "";
      }
      if (headers && typeof headers === "object") {
        const item = Object.entries(headers).find(([key]) => String(key).toLowerCase() === target);
        return item ? String(item[1] ?? "") : "";
      }
      return "";
    }

    async retryStreamOnNewSession(requestInfo) {
      const {
        remote, method, body, headers, signal, hostname, sourceClient,
        responseStatus, responseHeaders, failedReader, release
      } = requestInfo;
      if (signal?.aborted) throw signal.reason || new DOMException("Aborted", "AbortError");

      if (this.rotationPromise) await this.rotationPromise;
      if (this.client === sourceClient) {
        await this.rotateSession(new Error("Wisp response stream was interrupted."), sourceClient);
      }
      if (this.client === sourceClient) throw new Error("Wisp session did not change after stream interruption.");

      try { await failedReader.cancel(); } catch {}
      try { failedReader.releaseLock(); } catch {}
      release();

      const response = await this.requestOnce(remote, method, body, headers, signal, false);
      const compatible = response?.body && typeof response.body.getReader === "function" &&
        response.status === responseStatus &&
        this.getResponseHeader(response.headers, "content-type") === this.getResponseHeader(responseHeaders, "content-type") &&
        this.getResponseHeader(response.headers, "content-encoding") === this.getResponseHeader(responseHeaders, "content-encoding");
      if (!compatible) {
        try { await response?.body?.cancel?.(); } catch {}
        throw new Error("Replacement Wisp session returned an incompatible response stream.");
      }
      console.info("[StreamJet transport] Retried interrupted response on Wisp generation:", this.generation, hostname);
      return response.body.getReader();
    }

    trackResponseBody(body, release, hostname, sourceClient, requestInfo, status, headers, allowRetry = true) {
      if (!body || typeof body.getReader !== "function" || typeof ReadableStream !== "function") {
        release();
        return body;
      }
      let reader;
      try { reader = body.getReader(); }
      catch { release(); return body; }

      const manager = this;
      let deliveredBytes = 0;
      let retryUsed = false;
      let originalReleased = false;
      let streamFinished = false;
      let activeClient = sourceClient;
      const releaseOriginal = () => {
        if (originalReleased) return;
        originalReleased = true;
        release();
      };
      const finish = () => {
        if (streamFinished) return;
        streamFinished = true;
        try { reader.releaseLock(); } catch {}
        releaseOriginal();
      };

      return new ReadableStream({
        async pull(controller) {
          try {
            let result;
            try {
              result = await reader.read();
            } catch (error) {
              if (retryUsed) throw error;
              await manager.recordTransportFailure(hostname, error, activeClient);

              const canReplay = allowRetry && requestInfo?.replayable &&
                deliveredBytes === 0 && isCurl55Or56Error(error) &&
                !requestInfo?.signal?.aborted;
              if (!canReplay) throw error;

              retryUsed = true;
              reader = await manager.retryStreamOnNewSession({
                ...requestInfo,
                hostname,
                sourceClient: activeClient,
                responseStatus: status,
                responseHeaders: headers,
                failedReader: reader,
                release: releaseOriginal
              });
              activeClient = manager.client;
              result = await reader.read();
            }

            if (result.done) {
              manager.recordTransportSuccess(hostname, activeClient);
              controller.close();
              finish();
              return;
            }
            deliveredBytes += result.value?.byteLength || 0;
            controller.enqueue(result.value);
          } catch (error) {
            controller.error(error);
            finish();
          }
        },
        async cancel(reason) {
          try { await reader.cancel(reason); } catch {}
          finish();
        }
      });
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
        .finally(() => { this.initPromise = null; });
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
        console.warn("[StreamJet transport] Recreated Wisp session:", {
          wisp: this.wispUrl,
          generation: this.generation,
          reason: String(reason?.message || reason || "transport recovery")
        });
        return replacement;
      }).finally(() => { this.rotationPromise = null; });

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

    rotate(reason, failedClient = this.client) {
      return this.rotateSession(reason, failedClient);
    }

    async requestOnce(remote, method, body, headers, signal, allowStreamRetry = true) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason :
          new DOMException("The operation was aborted.", "AbortError");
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
      const onCallerAbort = () => controller.abort(
        signal?.reason instanceof Error ? signal.reason :
          new DOMException("The operation was aborted.", "AbortError")
      );
      signal?.addEventListener("abort", onCallerAbort, { once: true });

      let timeoutError = null;
      let requestTimer = null;
      let onSignalAbort = null;
      const operation = Promise.resolve().then(() =>
        currentClient.request(remote, method, body, headers, controller.signal)
      );
      const racers = [operation];
      if (signal) {
        racers.push(new Promise((_, reject) => {
          onSignalAbort = () => reject(signal.reason || new DOMException("Aborted", "AbortError"));
          if (signal.aborted) onSignalAbort();
          else signal.addEventListener("abort", onSignalAbort, { once: true });
        }));
      }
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
        const verb = String(method || "GET").toUpperCase();
        const replayable = (verb === "GET" || verb === "HEAD") && body == null;
        if (response && response.body && typeof response.body.getReader === "function") {
          return {
            ...response,
            body: this.trackResponseBody(
              response.body, release, hostname, currentClient,
              { remote, method, body, headers, signal, replayable },
              response.status, response.headers, allowStreamRetry
            )
          };
        }
        release();
        return response;
      } catch (error) {
        controller.abort(timeoutError || error);
        release();
        if (!signal?.aborted) await this.recordTransportFailure(hostname, timeoutError || error, currentClient);
        throw timeoutError || error;
      } finally {
        clearTimeout(requestTimer);
        signal?.removeEventListener("abort", onCallerAbort);
        if (onSignalAbort) signal?.removeEventListener("abort", onSignalAbort);
      }
    }

    async request(remote, method, body, headers, signal) {
      const verb = String(method || "GET").toUpperCase();
      const replayable = (verb === "GET" || verb === "HEAD") && body == null;
      const maxRetries = replayable ? this.maxSessionRetries : 0;
      let retries = 0;

      while (true) {
        const attemptClient = this.client;
        try {
          return await this.requestOnce(remote, method, body, headers, signal, true);
        } catch (error) {
          if (signal?.aborted || !isCurl55Or56Error(error) || retries >= maxRetries) throw error;
          if (this.rotationPromise) {
            try { await this.rotationPromise; }
            catch { throw error; }
          }
          if (this.client === attemptClient) {
            try { await this.rotateSession(error, attemptClient); }
            catch { throw error; }
          }
          if (this.client === attemptClient) throw error;

          retries++;
          console.warn("[StreamJet transport] Retrying interrupted request on replacement Wisp generation:", {
            hostname: normalizeHostname(remote),
            generation: this.generation,
            retry: retries,
            maxRetries
          });
        }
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
          url, protocols, requestHeaders,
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
            onerror(error);
            release();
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

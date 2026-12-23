(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetWispSession = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // Curl 35 is a destination TLS handshake failure, not proof that the shared Wisp HTTPSession is unhealthy.
  // Rotating on it can poison unrelated hosts.
  const RETRYABLE_CURL_CODES = new Set([28, 52, 56]);
  const ROTATION_CLOSE_CODES = new Set([1006, 1012, 1013]);
  const CURL_ERROR_MESSAGE_PATTERN = /error code\s*(?:[:=]\s*)?(?:28|52|56)\b/i;
  const ROTATION_ERROR_PATTERN =
    /too many subrequests|connection.?throttled|session.?rotat|wisp session|wisp.*closed|service restart|websocket.*closed|socket.*closed|connection reset|timeout was reached|timed out|empty reply from server|0x49|close.*(?:1012|0x49|73)/i;

  function isSessionRotationError(error, seen = new Set(), depth = 0) {
    if (depth > 5 || error == null) return false;
    if (typeof error === "string") {
      return CURL_ERROR_MESSAGE_PATTERN.test(error) || ROTATION_ERROR_PATTERN.test(error);
    }
    if (typeof error !== "object" || seen.has(error)) return false;
    seen.add(error);

    if (RETRYABLE_CURL_CODES.has(Number(error.code))) return true;
    const message = String(error.message || error.reason || error);
    if (CURL_ERROR_MESSAGE_PATTERN.test(message)) return true;
    if (Number(error.closeCode) === 73 || ROTATION_CLOSE_CODES.has(Number(error.closeCode)) || ROTATION_CLOSE_CODES.has(Number(error.code))) return true;
    if (Number(error.code) === 73 && /wisp|close|throttl|rotat/i.test(String(error.message || error))) return true;
    if (ROTATION_ERROR_PATTERN.test(String(error.message || error.reason || error))) return true;
    return isSessionRotationError(error.cause, seen, depth + 1);
  }

  function isRotationClose(code, reason) {
    if (ROTATION_CLOSE_CODES.has(Number(code))) return true;
    return ROTATION_ERROR_PATTERN.test(String(reason || ""));
  }

  class RotatingWispClient {
    constructor(client, wispUrl, ClientClass) {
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
      this.clientStates.set(client, {
        client,
        activeRequests: 0,
        retired: false,
        disposed: false
      });
    }

    getClientState(client) {
      let state = this.clientStates.get(client);
      if (!state) {
        state = {
          client,
          activeRequests: 0,
          retired: false,
          disposed: false
        };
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
        const closeResult = state.client?.session?.close?.();
        if (closeResult && typeof closeResult.then === "function") {
          closeResult.catch(error => {
            console.warn("[StreamJet transport] Retired HTTPSession cleanup failed:", error);
          });
        }
      } catch (error) {
        console.warn("[StreamJet transport] Retired HTTPSession cleanup failed:", error);
      }
    }

    trackResponseBody(body, release) {
      if (!body || typeof body.getReader !== "function" ||
          typeof ReadableStream !== "function") {
        release();
        return body;
      }

      let reader;
      try {
        reader = body.getReader();
      } catch (error) {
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

      try {
        return new ReadableStream({
          async pull(controller) {
            try {
              const result = await reader.read();
              if (result.done) {
                controller.close();
                finish();
              } else {
                controller.enqueue(result.value);
              }
            } catch (error) {
              try { controller.error(error); } finally { finish(); }
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
              finish();
            }
          }
        });
      } catch (error) {
        try { reader.releaseLock(); } catch {}
        release();
        return body;
      }
    }

    get ready() {
      return Boolean(this.client && this.client.ready && !this.rotationPromise && !this.rotationRequired);
    }

    async init() {
      if (this.rotationPromise) await this.rotationPromise;
      if (this.rotationRequired) {
        await this.rotate(this.lastRotationError || "previous Wisp replacement failed", this.client);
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

    async rotate(reason, failedClient = this.client) {
      if (this.client !== failedClient) return this.client;
      if (this.rotationPromise) return this.rotationPromise;

      const previousClient = this.client;
      this.rotationPromise = Promise.resolve().then(async () => {
        const replacement = new this.ClientClass({
          wisp: this.wispUrl,
          connections: [32, 24, 6]
        });
        await replacement.init();
        // Swap only after the replacement HTTPSession has initialized.
        this.client = replacement;
        this.getClientState(replacement);
        this.initialized = true;
        this.rotationRequired = false;
        this.lastRotationError = null;
        this.generation++;
        // The old HTTPSession remains alive until all its response streams
        // have ended or been canceled.
        this.retireClient(previousClient);
        console.warn("[StreamJet transport] Recreated Wisp session:", {
          wisp: this.wispUrl,
          generation: this.generation,
          reason: String(reason || "transport failure")
        });
        return replacement;
      }).finally(() => {
        this.rotationPromise = null;
      });

      try {
        return await this.rotationPromise;
      } catch (error) {
        // Keep the old client available for diagnosis; the next retry may
        // attempt another rotation after the service becomes reachable.
        if (this.client === previousClient) {
          this.initialized = false;
          this.rotationRequired = true;
          this.lastRotationError = error;
        }
        throw error;
      }
    }

    async request(remote, method, body, headers, signal) {
      if (this.rotationPromise) await this.rotationPromise;
      if (this.rotationRequired) {
        await this.rotate(this.lastRotationError || "previous Wisp replacement failed", this.client);
      }
      await this.init();
      const currentClient = this.client;
      const clientState = this.getClientState(currentClient);
      clientState.activeRequests++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.releaseClientRequest(clientState);
      };

      try {
        const response = await currentClient.request(remote, method, body, headers, signal);
        if (response && Object.prototype.hasOwnProperty.call(response, "body")) {
          return {
            ...response,
            body: this.trackResponseBody(response.body, release)
          };
        }
        release();
        return response;
      } catch (error) {
        release();
        console.warn("[StreamJet transport] Request failed:", {
          generation: this.generation,
          message: String(error?.message || error)
        });
        if (isSessionRotationError(error)) {
          try {
            await this.rotate(error, currentClient);
          } catch (rotationError) {
            try { error.rotationError = rotationError; } catch {}
            console.warn("[StreamJet transport] Wisp session rotation failed:", rotationError);
          }
        }
        throw error;
      }
    }

    meta(...args) {
      return this.init().then(() => this.client.meta(...args));
    }

    connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
      const currentClient = this.client;
      let opened = false;
      let terminal = false;

      const pair = currentClient.connect(
        url,
        protocols,
        requestHeaders,
        (protocol, extensions) => {
          if (terminal) return;
          opened = true;
          onopen(protocol, extensions);
        },
        data => {
          if (!terminal) onmessage(data);
        },
        (code, reason) => {
          if (terminal) return;
          terminal = true;
          if (isRotationClose(code, reason)) {
            void this.rotate("Wisp WebSocket close " + code + ": " + reason, currentClient)
              .catch(error => console.warn("[StreamJet transport] Wisp close-triggered rotation failed:", error));
          }
          onclose(code, reason);
        },
        error => {
          if (terminal) return;
          terminal = true;
          if (opened || isSessionRotationError(error)) {
            void this.rotate(error || "Wisp WebSocket disconnected", currentClient)
              .catch(rotationError => console.warn("[StreamJet transport] Wisp error-triggered rotation failed:", rotationError));
          }
          onerror(error);
        }
      );

      return pair;
    }
  }

  return {
    RotatingWispClient,
    isSessionRotationError,
    isRotationClose
  };
});

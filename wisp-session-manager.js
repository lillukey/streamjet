(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetWispSession = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function isSessionRotationError(error, seen = new Set(), depth = 0) {
    if (depth > 5 || !error || typeof error !== "object" || seen.has(error)) return false;
    seen.add(error);
    return error.wispSessionFailure === true ||
      error.scope === "wisp-session" ||
      error.name === "WispSessionError" ||
      isSessionRotationError(error.cause, seen, depth + 1);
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
      this.clientStates.set(client, { client, activeRequests: 0, retired: false, disposed: false });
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

    trackResponseBody(body, release) {
      if (!body || typeof body.getReader !== "function" || typeof ReadableStream !== "function") {
        release();
        return body;
      }
      let reader;
      try { reader = body.getReader(); }
      catch { release(); return body; }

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
    }

    get ready() {
      return Boolean(this.client?.ready && !this.rotationPromise && !this.rotationRequired);
    }

    async init() {
      if (this.rotationPromise) await this.rotationPromise;
      if (this.rotationRequired) {
        await this.rotate(this.lastRotationError || "explicit Wisp session failure", this.client);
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
          connections: [60, 50, 6]
        });
        await replacement.init();
        this.client = replacement;
        this.getClientState(replacement);
        this.initialized = true;
        this.rotationRequired = false;
        this.lastRotationError = null;
        this.generation++;
        this.retireClient(previousClient);
        console.warn("[StreamJet transport] Recreated explicitly failed Wisp session:", {
          wisp: this.wispUrl,
          generation: this.generation,
          reason: String(reason || "explicit session failure")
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

    async request(remote, method, body, headers, signal) {
      if (this.rotationPromise) await this.rotationPromise;
      if (this.rotationRequired) {
        await this.rotate(this.lastRotationError || "explicit Wisp session failure", this.client);
      }
      await this.init();

      const currentClient = this.client;
      const state = this.getClientState(currentClient);
      state.activeRequests++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.releaseClientRequest(state);
      };

      try {
        const response = await currentClient.request(remote, method, body, headers, signal);
        if (response && Object.prototype.hasOwnProperty.call(response, "body")) {
          return { ...response, body: this.trackResponseBody(response.body, release) };
        }
        release();
        return response;
      } catch (error) {
        release();
        console.warn("[StreamJet transport] Destination request failed without rotating the shared session:", {
          generation: this.generation,
          hostname: remote?.hostname,
          message: String(error?.message || error)
        });
        if (isSessionRotationError(error)) {
          try { await this.rotate(error, currentClient); }
          catch (rotationError) {
            try { error.rotationError = rotationError; } catch {}
            console.warn("[StreamJet transport] Explicit Wisp session recovery failed:", rotationError);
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

  return { RotatingWispClient, isSessionRotationError };
});

// =====================================================
// CONFIGURATION - Gets from config.js
// =====================================================
const ANURA_WISP = "wss://anura.pro/";
const FASTWISP_WISP = "wss://fastwisp.onrender.com/wisp/";
const WISPCLOUD_WISP = "wss://wispcloud.lucas0li0825.workers.dev/";

// Retained only to migrate old saved server selections; these are no longer
// presented as separate choices in the server picker.
const LEGACY_BUILT_IN_WISPS = [
  "wss://wisp-js-zls4.onrender.com/wisp/",
  "wss://worker.lucas0li0825.workers.dev/wisp/",
  "wss://my-wisp-iy59.onrender.com/wisp/"
];
const DEFAULT_WISP = ANURA_WISP;
const WISP_SERVERS = [
  {
    name: "Anura",
    url: ANURA_WISP
  },
  {
    name: "Render Wisp",
    url: FASTWISP_WISP
  },
  {
    name: "Cloudflare Wisp",
    url: WISPCLOUD_WISP
  }
];
const LIBCURL_MODULE_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/libcurl-transport@2.0.6/dist/index.mjs";
const SCRAMJET_CORE_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet@2.1.0/dist/scramjet.js";
const SCRAMJET_WASM_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet@2.1.0/dist/scramjet.wasm";
const SCRAMJET_INJECT_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/scramjet-controller@0.1.0/dist/controller.inject.js";
const SERVICE_WORKER_SCRIPT = "sw.js?v=20261224-high-volume-wisp01";

// Destination routing decisions survive transport recreation and page reloads.
// Cache is hostname-based because the same host generally has the same relay reachability.
// Persistent localStorage namespace: keep unchanged so saved per-host routes survive upgrades.
// Destination routing preferences are scoped to the selected primary relay.
const WISP_DESTINATION_CACHE_PREFIX = "staticsj:wisp-destination-route:v3:";
const WISP_PRIMARY_ROUTE_CACHE_TTL = 10 * 60_000;
const WISP_FALLBACK_ROUTE_CACHE_TTL = 2 * 60_000;
const wispDestinationRouteCache = new Map();

function normalizeWispHostname(hostname) {
    return window.StreamJetWispRouting?.normalizeHostname(hostname) ||
        String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
}

function getWispDestinationCacheKey(hostname, primaryUrl) {
    const key = window.StreamJetWispRouting?.getDestinationRouteCacheKey(hostname, primaryUrl);
    return key ? WISP_DESTINATION_CACHE_PREFIX + key : null;
}

function getRememberedWispRoute(hostname, primaryUrl) {
    const key = getWispDestinationCacheKey(hostname, primaryUrl);
    if (!key) return null;
    const memoryEntry = wispDestinationRouteCache.get(key);
    if (memoryEntry) {
        if (memoryEntry.expiresAt > Date.now()) return memoryEntry.route;
        wispDestinationRouteCache.delete(key);
    }
    try {
        const stored = JSON.parse(localStorage.getItem(key) || "null");
        if (stored && stored.expiresAt > Date.now() &&
            (stored.route === "primary" || stored.route === "fallback")) {
            wispDestinationRouteCache.set(key, stored);
            return stored.route;
        }
        localStorage.removeItem(key);
    } catch (error) {
        console.warn("[StreamJet routing] Could not read destination route cache:", error);
    }
    return null;
}

function rememberWispRoute(hostname, route, primaryUrl) {
    const key = getWispDestinationCacheKey(hostname, primaryUrl);
    if (!key || !["primary", "fallback"].includes(route)) return;
    const ttl = route === "fallback" ? WISP_FALLBACK_ROUTE_CACHE_TTL : WISP_PRIMARY_ROUTE_CACHE_TTL;
    const entry = { route, expiresAt: Date.now() + ttl };
    wispDestinationRouteCache.set(key, entry);
    try { localStorage.setItem(key, JSON.stringify(entry)); }
    catch (error) { console.warn("[StreamJet routing] Could not persist route cache:", error); }
}

function forgetWispRoute(hostname, primaryUrl) {
    const key = getWispDestinationCacheKey(hostname, primaryUrl);
    if (!key) return;
    wispDestinationRouteCache.delete(key);
    try { localStorage.removeItem(key); } catch {}
}

// Apply the three independent server choices once. Preserve selections that
// still exist; migrate only obsolete built-in endpoints to Anura.
const WISP_FAILOVER_CONFIG_VERSION = "anura-render-cloudflare-separate-fallbacks-v9";
const previousBuiltInWisps = LEGACY_BUILT_IN_WISPS;
const PREVIOUS_FASTWISP_ROOT_URL = "wss://fastwisp.onrender.com/";
const isRetiredFastWispHost = value => {
    try {
        const hostname = new URL(value).hostname.toLowerCase();
        return hostname.startsWith("fastwisp-") && hostname.endsWith(".onrender.com");
    } catch {
        return false;
    }
};
if (localStorage.getItem("wispFailoverConfig") !== WISP_FAILOVER_CONFIG_VERSION) {
    const savedWisp = localStorage.getItem("proxServer");
    if (savedWisp === PREVIOUS_FASTWISP_ROOT_URL) {
        // The previous release used FastWisp's root path; migrate it to /wisp/.
        localStorage.setItem("proxServer", FASTWISP_WISP);
    } else if (!savedWisp || previousBuiltInWisps.includes(savedWisp) || isRetiredFastWispHost(savedWisp)) {
        localStorage.setItem("proxServer", DEFAULT_WISP);
    }
    localStorage.setItem("wispFailoverConfig", WISP_FAILOVER_CONFIG_VERSION);
}

// =====================================================
// UTILITIES
// =====================================================
const getBasePath = () => {
    const basePath = location.pathname.replace(/[^/]*$/, '');
    return basePath.endsWith('/') ? basePath : basePath + '/';
};

function normalizeWispUrl(value) {
    const input = String(value ?? "").trim();
    if (!input) throw new TypeError("Enter a WebSocket URL.");

    const parsed = new URL(input);
    if (!["ws:", "wss:"].includes(parsed.protocol) || !parsed.hostname) {
        throw new TypeError("Wisp URLs must use ws:// or wss:// and include a hostname.");
    }
    if (parsed.username || parsed.password) {
        throw new TypeError("Credentials are not allowed in a Wisp URL.");
    }

    // libcurl-transport requires every Wisp URL to end in a slash.
    if (!parsed.pathname.endsWith("/")) parsed.pathname += "/";
    return parsed.href;
}

function getSavedWispUrl() {
    const saved = localStorage.getItem("proxServer");
    if (!saved) return DEFAULT_WISP;

    try {
        const normalized = normalizeWispUrl(saved);
        if (normalized !== saved) localStorage.setItem("proxServer", normalized);
        return normalized;
    } catch (error) {
        console.warn("[StreamJet startup] Invalid saved Wisp URL; restoring Anura:", error);
        localStorage.setItem("proxServer", DEFAULT_WISP);
        localStorage.removeItem("wispManualSelection");
        return DEFAULT_WISP;
    }
}

const getStoredWisps = () => {
    try { return JSON.parse(localStorage.getItem('customWisps') ?? '[]'); }
    catch { return []; }
};

// Helper to get all servers (config + custom)
function getAllWispServers() {
    return [...WISP_SERVERS, ...getStoredWisps()];
}
// Servers that auto-switch is allowed to pick (skips manual-only ones)
function getAutoSwitchServers() {
    return getAllWispServers().filter(s => !s.manualOnly);
}
const getActiveTab = () => tabs.find(t => t.id === activeTabId);

// Small built-in toast, used when no Notify library is loaded
function showToast(type, title, message) {
    const el = document.createElement('div');
    el.setAttribute('role', 'status');
    el.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:10000;max-width:320px;padding:12px 16px;border-radius:10px;color:#fff;font:13px/1.4 Roboto,Arial,sans-serif;box-shadow:0 4px 16px #0004;background:' +
        (type === 'error' ? '#b3261e' : '#202124');
    const strong = document.createElement('strong');
    strong.textContent = title;
    const body = document.createElement('div');
    body.textContent = message;
    el.append(strong, body);
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
}

const notify = (type, title, message) => {
    if (typeof Notify !== 'undefined' && typeof Notify[type] === 'function') {
        Notify[type](title, message);
    } else {
        showToast(type, title, message);
    }
};

let wispConnectionNoticeTimer = null;
let wispConnectionNoticeRemoveTimer = null;

function getWispServerName(url) {
    const known = getAllWispServers().find(server => server.url === url);
    if (known) return known.name;
    try { return new URL(url).host; }
    catch { return "selected server"; }
}

function showWispConnectionNotice(state, url, detail = "") {
    clearTimeout(wispConnectionNoticeTimer);
    clearTimeout(wispConnectionNoticeRemoveTimer);

    let notice = document.getElementById("wisp-connection-notice");
    if (!notice) {
        notice = document.createElement("div");
        notice.id = "wisp-connection-notice";
        notice.setAttribute("role", "status");
        notice.setAttribute("aria-live", "polite");
        document.body.appendChild(notice);
    }

    notice.className = "wisp-connection-notice " + state;
    const serverName = getWispServerName(url);
    const icon = document.createElement("span");
    icon.className = "wisp-connection-icon";
    const copy = document.createElement("div");
    copy.className = "wisp-connection-copy";
    const title = document.createElement("strong");
    const message = document.createElement("span");
    message.className = "wisp-connection-message";

    if (state === "connected") {
        icon.textContent = "✓";
        title.textContent = "Connected to " + serverName;
        message.textContent = "Your proxy connection is ready.";
    } else if (state === "failed") {
        icon.textContent = "!";
        title.textContent = "Not connected to " + serverName;
        message.textContent = String(detail ||
            "The browser is open, but proxied pages cannot load until a server connects.").slice(0, 240);
    } else {
        icon.classList.add("is-spinning");
        title.textContent = "Connecting to " + serverName;
        message.textContent = String(detail || "Establishing the proxy connection…").slice(0, 240);
    }

    copy.append(title, message);
    notice.replaceChildren(icon, copy);

    if (state === "failed") {
        const actions = document.createElement("div");
        actions.className = "wisp-connection-actions";

        const retry = document.createElement("button");
        retry.type = "button";
        retry.textContent = "Retry";
        retry.addEventListener("click", () => location.reload());

        const settings = document.createElement("button");
        settings.type = "button";
        settings.textContent = "Server settings";
        settings.addEventListener("click", () => openSettings());

        actions.append(retry, settings);
        notice.appendChild(actions);
    }

    if (state === "connected") {
        wispConnectionNoticeTimer = setTimeout(() => {
            notice.classList.add("is-hiding");
            wispConnectionNoticeRemoveTimer = setTimeout(() => notice.remove(), 260);
        }, 2200);
    }
}

// =====================================================
// PROACTIVE SERVER HEALTH CHECKING
// =====================================================

// Ping a wisp server to check if it's responsive
// Every health probe owns a fresh WebSocket and closes only that socket.
// It never reuses or closes the active Libcurl transport connection.
function pingWispServer(url, timeout = 2000) {
    return new Promise((resolve) => {
        const start = Date.now();
        let settled = false;
        let ws = null;
        const finish = (success) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { ws && ws.close(); } catch {}
            resolve({ url, success, latency: success ? Date.now() - start : null });
        };
        const timer = setTimeout(() => finish(false), timeout);
        try {
            ws = new WebSocket(url);
            ws.onopen = () => finish(true);
            ws.onerror = () => finish(false);
            ws.onclose = () => finish(false);
        } catch {
            finish(false);
        }
    });
}

// Warm the Render Wisp backup while Anura is selected, or the selected
// Render Wisp itself. This never changes the user's selected server.
let renderWakeupInProgress = false;
function startRenderWakeup() {
    const selectedUrl = getSavedWispUrl();
    const fallbackUrl = window.StreamJetWispRouting?.getBuiltInFallbackWispUrl(
        selectedUrl,
        { anura: ANURA_WISP, render: FASTWISP_WISP, cloudflare: WISPCLOUD_WISP }
    );
    const renderUrl = selectedUrl === FASTWISP_WISP || fallbackUrl === FASTWISP_WISP
        ? FASTWISP_WISP
        : null;
    if (!renderUrl) return;

    const wake = async () => {
        if (renderWakeupInProgress || document.visibilityState === "hidden") return;
        renderWakeupInProgress = true;
        try {
            const result = await pingWispServer(renderUrl, 65_000);
            if (result.success) {
                console.info("[StreamJet Render] Relay warm-up passed:", renderUrl, result.latency + "ms");
            } else {
                console.info("[StreamJet Render] Relay has not responded yet:", renderUrl);
            }
        } finally {
            renderWakeupInProgress = false;
        }
    };

    wake();
    const interval = setInterval(wake, 60_000);
    window.addEventListener("pagehide", () => clearInterval(interval), { once: true });
}

// Find the best (fastest working) server from the list
async function findBestWispServer(servers, currentUrl) {
    if (!servers || servers.length === 0) return currentUrl;

    const results = await Promise.all(servers.map(s => pingWispServer(s.url, 2000)));
    const working = results
        .filter(r => r.success)
        .sort((a, b) => a.latency - b.latency);

    if (working.length > 0) return working[0].url;
    return currentUrl || servers[0]?.url;
}

// Anura is preferred; if it is unavailable, select Render Wisp. Never auto-failback.
let anuraBackupCheckPromise = null;

async function switchFromAnuraToRenderWisp(reason) {
    if (localStorage.getItem('wispAutoswitch') === 'false') return false;
    if (getSavedWispUrl() !== ANURA_WISP) return false;
    if (anuraBackupCheckPromise) return anuraBackupCheckPromise;

    const beganBeforeInitialConnection = !initialWispHandshakeSucceeded;
    anuraBackupCheckPromise = (async () => {
        if (!sharedScramjetReady) {
            showWispConnectionNotice(
                "connecting",
                FASTWISP_WISP,
                "Anura did not respond. Checking the separate Render Wisp backup…"
            );
        }

        // Render may need time to wake from sleep; do this in the background
        // so the browser interface is never held back by the backup probe.
        const backup = await pingWispServer(FASTWISP_WISP, 65000);
        if (!backup.success) {
            console.warn("[StreamJet auto-switch] Anura is unavailable and Render Wisp did not pass its WebSocket check.", reason);
            return false;
        }
        if (beganBeforeInitialConnection && initialWispHandshakeSucceeded) {
            console.info("[StreamJet auto-switch] Keeping Anura because its real transport connected during the backup check.");
            return false;
        }

        localStorage.setItem("proxServer", FASTWISP_WISP);
        localStorage.removeItem("wispManualSelection");
        console.warn("[StreamJet auto-switch] Anura unavailable; switching to standalone Render Wisp. No automatic failback.", reason);
        notify('warning', 'Switched to Render Wisp', 'Anura is unavailable. Using the separate Render Wisp server.');
        location.reload();
        return true;
    })();

    try {
        return await anuraBackupCheckPromise;
    } finally {
        anuraBackupCheckPromise = null;
    }
}

// Check Anura at startup. Render Wisp and Cloudflare Wisp remain independent
// choices; the Render-to-Cloudflare fallback is handled by their paired transport.
async function initializeWithBestServer() {
    if (localStorage.getItem('wispAutoswitch') === 'false') return;
    const currentUrl = getSavedWispUrl();

    if (currentUrl === FASTWISP_WISP) return;
    if (currentUrl !== ANURA_WISP) return;

    const primary = await pingWispServer(ANURA_WISP, 4000);
    if (primary.success) {
        console.info("[StreamJet startup] Anura is available:", primary.latency + "ms");
        return;
    }

    console.warn("[StreamJet startup] Anura did not respond; checking Render Wisp in the background.");
    void switchFromAnuraToRenderWisp("Anura failed its startup WebSocket health check")
        .catch(error => console.warn("[StreamJet auto-switch] Backup check failed:", error));
}

// Monitor only Anura while it is selected. Two consecutive failures avoid
// switching on a single transient health-check miss. Once switched, stay on
// Render Wisp until the user manually selects another server.
let anuraHealthMonitor = null;
function startAnuraHealthMonitor() {
    if (anuraHealthMonitor) clearInterval(anuraHealthMonitor);
    if (localStorage.getItem('wispAutoswitch') === 'false') return;
    let consecutiveFailures = 0;

    const check = async () => {
        if (document.visibilityState === "hidden" ||
            getSavedWispUrl() !== ANURA_WISP ||
            localStorage.getItem('wispAutoswitch') === 'false') return;

        const result = await pingWispServer(ANURA_WISP, 4000);
        if (getSavedWispUrl() !== ANURA_WISP) return;

        if (result.success) {
            consecutiveFailures = 0;
            return;
        }

        consecutiveFailures++;
        console.warn("[StreamJet auto-switch] Anura health check failed:", consecutiveFailures, "/ 2");
        if (consecutiveFailures >= 2) {
            await switchFromAnuraToRenderWisp("Anura failed two consecutive health checks");
        }
    };

    anuraHealthMonitor = setInterval(check, 20000);
    window.addEventListener("pagehide", () => {
        if (anuraHealthMonitor) clearInterval(anuraHealthMonitor);
        anuraHealthMonitor = null;
    }, { once: true });
}

// =====================================================
// BROWSER STATE
// =====================================================
let sharedScramjet = null;   // Scramjet 2.x Controller shared by browser tabs
let sharedScramjetReady = false;
let initialWispHandshakeSucceeded = false;
let LibcurlClient = null;
let FallbackLibcurlClient = null;
let swRegistration = null;

let tabs = [];
let activeTabId = null;
let nextTabId = 1;

// =====================================================
// SCRAMJET 2.x CONTROLLER + TRANSPORT
// =====================================================
async function loadTransportModule() {
    if (LibcurlClient) return LibcurlClient;
    // The query string creates a separate ESM module instance. The transport
    // bundle embeds libcurl.js, so the fallback gets an independent Wisp setting.
    const module = await import(`${LIBCURL_MODULE_URL}?runtime=primary`);
    LibcurlClient = module.default;
    if (typeof LibcurlClient !== "function") {
        throw new Error("The Scramjet 2.x Libcurl transport module did not export its default client.");
    }
    return LibcurlClient;
}

async function loadFallbackTransportModule() {
    if (FallbackLibcurlClient) return FallbackLibcurlClient;
    const module = await import(`${LIBCURL_MODULE_URL}?runtime=pair-fallback`);
    FallbackLibcurlClient = module.default;
    if (typeof FallbackLibcurlClient !== "function") {
        throw new Error("The fallback Libcurl transport module did not export its default client.");
    }
    return FallbackLibcurlClient;
}

function createRotatingWispClient(Client, wispUrl) {
    const manager = window.StreamJetWispSession;
    if (typeof manager?.RotatingWispClient !== "function") {
        throw new Error("The Wisp session rotation helper did not load.");
    }
    return new manager.RotatingWispClient(
        new Client({ wisp: wispUrl, connections: [60, 50, 6] }),
        wispUrl,
        Client
    );
}

class WispFailoverTransport {
    constructor(primary, primaryUrl, fallbackUrl) {
        this.primary = primary;
        this.primaryUrl = primaryUrl;
        this.fallbackUrl = fallbackUrl;
        this.primaryReady = null;
        this.fallbackPromise = null;
        this.getFallback().catch(() => {});
    }

    get ready() {
        return Boolean(this.primary?.ready);
    }

    init() {
        if (!this.primaryReady) {
            this.primaryReady = Promise.resolve()
                .then(() => this.primary.init())
                .catch(error => {
                    this.primaryReady = null;
                    throw error;
                });
        }
        return this.primaryReady;
    }

    async getFallback() {
        if (!this.fallbackPromise) {
            this.fallbackPromise = (async () => {
                const FallbackClient = await loadFallbackTransportModule();
                const client = createRotatingWispClient(FallbackClient, this.fallbackUrl);
                await withInitializationTimeout(client.init(), 18_000, "Backup Wisp initialization");
                console.info("[StreamJet failover] Backup ready:", this.fallbackUrl);
                return client;
            })().catch(error => {
                this.fallbackPromise = null;
                console.warn("[StreamJet failover] Backup initialization failed:", error);
                throw error;
            });
        }
        return this.fallbackPromise;
    }

    async requestOnRoute(route, remote, method, body, headers, signal) {
        const controller = new AbortController();
        const abortFromCaller = () => controller.abort(signal?.reason);
        if (signal?.aborted) controller.abort(signal.reason);
        else signal?.addEventListener("abort", abortFromCaller, { once: true });

        const timeoutMs = route === "fallback" ? 25_000 : 15_000;
        let timer = null;
        const operation = (async () => {
            const client = route === "fallback" ? await this.getFallback() : this.primary;
            if (route === "primary") {
                await withInitializationTimeout(this.init(), 12_000, "Primary Wisp initialization");
            }
            return client.request(remote, method, body, headers, controller.signal);
        })();
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                const error = new Error(route + " Wisp request timed out after " + timeoutMs + "ms.");
                controller.abort(error);
                reject(error);
            }, timeoutMs);
        });

        try {
            return await Promise.race([operation, timeout]);
        } catch (error) {
            controller.abort(error);
            throw error;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abortFromCaller);
        }
    }

    responseHeader(headers, name) {
        const target = String(name).toLowerCase();
        if (Array.isArray(headers)) {
            const entry = headers.find(item =>
                Array.isArray(item) && String(item[0] || "").toLowerCase() === target
            );
            return entry ? String(entry[1] ?? "") : "";
        }
        if (headers && typeof headers.get === "function") return String(headers.get(target) || "");
        if (headers && typeof headers === "object") {
            const entry = Object.entries(headers).find(([key]) => String(key).toLowerCase() === target);
            return entry ? String(entry[1] ?? "") : "";
        }
        return "";
    }

    headersForRetry(headers) {
        if (!Array.isArray(headers)) return headers;
        const remove = new Set(["content-length", "content-range", "etag", "last-modified", "accept-ranges"]);
        return headers.filter(item =>
            !Array.isArray(item) || !remove.has(String(item[0] || "").toLowerCase())
        );
    }

    wrapFirstByteFailover(response, alternateRoute, remote, method, body, headers, signal, hostname) {
        if (!response?.body || typeof response.body.getReader !== "function" ||
            response.status !== 200 ||
            !window.StreamJetWispRouting?.isReplayableRequest(method, body)) return response;

        let firstReader;
        try { firstReader = response.body.getReader(); } catch { return response; }
        const transport = this;
        const contentType = this.responseHeader(response.headers, "content-type");
        const encoding = this.responseHeader(response.headers, "content-encoding");
        let alternateReader = null;
        let alternateUsed = false;
        let deliveredBytes = 0;
        let finished = false;

        const release = () => {
            if (finished) return;
            finished = true;
            try { firstReader.releaseLock(); } catch {}
            try { alternateReader?.releaseLock(); } catch {}
        };

        const bodyStream = new ReadableStream({
            async pull(controller) {
                const reader = alternateReader || firstReader;
                try {
                    const result = await reader.read();
                    if (result.done) {
                        controller.close();
                        release();
                        return;
                    }
                    deliveredBytes += result.value?.byteLength || 0;
                    controller.enqueue(result.value);
                } catch (firstError) {
                    // After bytes reach the page, restarting a response would
                    // duplicate/corrupt the file. Retry only before byte zero.
                    if (alternateUsed || deliveredBytes > 0 || signal?.aborted) {
                        controller.error(firstError);
                        release();
                        return;
                    }

                    alternateUsed = true;
                    try {
                        const alternate = await transport.requestOnRoute(
                            alternateRoute, remote, method, body, headers, signal
                        );
                        if (alternate.status !== response.status ||
                            transport.responseHeader(alternate.headers, "content-type") !== contentType ||
                            transport.responseHeader(alternate.headers, "content-encoding") !== encoding ||
                            !alternate.body || typeof alternate.body.getReader !== "function") {
                            throw new Error("Alternate relay returned an incompatible response.");
                        }
                        alternateReader = alternate.body.getReader();
                        if (hostname) rememberWispRoute(hostname, alternateRoute, transport.primaryUrl);
                        console.warn("[StreamJet failover] " + hostname +
                            ": stream failed before its first byte; switched to " + alternateRoute + ".",
                            firstError);

                        const first = await alternateReader.read();
                        if (first.done) {
                            controller.close();
                            release();
                        } else {
                            deliveredBytes += first.value?.byteLength || 0;
                            controller.enqueue(first.value);
                        }
                    } catch (alternateError) {
                        const combined = new Error(
                            "The response stream for " + hostname +
                            " failed before its first byte on both Wisp routes."
                        );
                        combined.cause = alternateError;
                        combined.primaryError = firstError;
                        controller.error(combined);
                        release();
                    }
                }
            },
            async cancel(reason) {
                try { await firstReader.cancel(reason); } catch {}
                try { await alternateReader?.cancel(reason); } catch {}
                release();
            }
        });

        return {
            ...response,
            headers: this.headersForRetry(response.headers),
            body: bodyStream
        };
    }

    async request(remote, method, body, headers, signal) {
        const hostname = normalizeWispHostname(remote?.hostname || remote?.host);
        if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason :
                new DOMException("The operation was aborted.", "AbortError");
        }

        const replayable = Boolean(window.StreamJetWispRouting?.isReplayableRequest(method, body));
        const preferred = replayable ? getRememberedWispRoute(hostname, this.primaryUrl) : null;
        const routes = !replayable ? ["primary"] :
            preferred === "fallback" ? ["fallback", "primary"] : ["primary", "fallback"];
        const errors = Object.create(null);

        for (let index = 0; index < routes.length; index++) {
            const route = routes[index];
            if (signal?.aborted) {
                throw signal.reason instanceof Error ? signal.reason :
                    new DOMException("The operation was aborted.", "AbortError");
            }
            try {
                const response = await this.requestOnRoute(route, remote, method, body, headers, signal);
                if (hostname && replayable) rememberWispRoute(hostname, route, this.primaryUrl);
                if (replayable && response?.body?.getReader) {
                    return this.wrapFirstByteFailover(
                        response,
                        route === "primary" ? "fallback" : "primary",
                        remote, method, body, headers, signal, hostname
                    );
                }
                return response;
            } catch (error) {
                errors[route] = error;
                if (signal?.aborted) throw error;
                if (preferred === "fallback" && route === "fallback") {
                    forgetWispRoute(hostname, this.primaryUrl);
                }
                if (index === 0 && routes.length > 1) {
                    console.warn("[StreamJet failover] " + (hostname || remote) +
                        ": " + route + " failed; trying " + routes[index + 1] + ".", error);
                }
            }
        }

        if (!replayable) throw errors.primary;
        forgetWispRoute(hostname, this.primaryUrl);
        const primaryError = errors.primary || null;
        const fallbackError = errors.fallback || null;
        const combined = new Error(
            "Request to " + (hostname || remote) +
            " failed through both " + this.primaryUrl + " and " + this.fallbackUrl + "."
        );
        combined.cause = fallbackError || primaryError;
        combined.primaryError = primaryError;
        combined.fallbackError = fallbackError;
        throw combined;
    }

    async meta(...args) {
        await this.init();
        return this.primary.meta(...args);
    }

    connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
        let activePair = null;
        let activeAttempt = 0;
        let opened = false;
        let closed = false;
        let fallbackStarted = false;
        let failureReported = false;
        let connectTimer = null;
        const pendingData = [];
        let pendingBytes = 0;
        const maxPendingBytes = 1024 * 1024;

        const reportFailure = error => {
            if (failureReported || closed) return;
            failureReported = true;
            onerror(String(error || "Proxied WebSocket connection failed."));
        };

        const startFallback = reason => {
            if (closed || opened || fallbackStarted) return;
            fallbackStarted = true;
            clearTimeout(connectTimer);
            const previousPair = activePair;
            activePair = null;
            activeAttempt++;
            try { previousPair?.[1](1011, "Primary route failed; trying backup"); } catch {}
            this.getFallback().then(fallback => {
                if (!closed) startAttempt(fallback, true);
            }).catch(error => reportFailure("Backup route could not start: " + error));
            console.warn("[StreamJet failover] Proxied WebSocket primary failed; trying backup.", reason);
        };

        const startAttempt = (client, isFallback) => {
            const attemptId = ++activeAttempt;
            try {
                const pair = client.connect(
                    url, protocols, requestHeaders,
                    (protocol, extensions) => {
                        if (closed || attemptId !== activeAttempt) return;
                        opened = true;
                        clearTimeout(connectTimer);
                        onopen(protocol, extensions);
                        for (const data of pendingData.splice(0)) {
                            pendingBytes = 0;
                            try { pair[0](data); } catch (error) { onerror(String(error)); }
                        }
                    },
                    data => {
                        if (!closed && attemptId === activeAttempt) onmessage(data);
                    },
                    (code, reason) => {
                        if (closed || attemptId !== activeAttempt) return;
                        clearTimeout(connectTimer);
                        if (!opened && !isFallback) {
                            startFallback(reason || "Primary target socket closed before opening");
                            return;
                        }
                        if (!opened && isFallback) {
                            reportFailure(reason || "Backup target socket closed before opening");
                            return;
                        }
                        onclose(code, reason);
                    },
                    error => {
                        if (closed || attemptId !== activeAttempt) return;
                        if (!opened && !isFallback) {
                            startFallback(error || "Primary target socket failed before opening");
                            return;
                        }
                        if (!opened && isFallback) {
                            reportFailure(error || "Backup target socket failed before opening");
                            return;
                        }
                        onerror(error);
                    }
                );
                activePair = pair;
                connectTimer = setTimeout(() => {
                    if (closed || opened || attemptId !== activeAttempt) return;
                    if (!isFallback) startFallback("Primary target socket timed out");
                    else reportFailure("Backup target socket timed out");
                }, isFallback ? 15_000 : 9_000);
            } catch (error) {
                if (!isFallback) startFallback(error);
                else reportFailure(error);
            }
        };

        this.init().then(() => {
            if (!closed) startAttempt(this.primary, false);
        }).catch(error => startFallback(error));

        return [
            data => {
                if (closed) return;
                const size = typeof data === "string"
                    ? new TextEncoder().encode(data).byteLength
                    : data?.byteLength || data?.size || 0;
                if (!opened || !activePair) {
                    if (pendingBytes + size > maxPendingBytes) {
                        reportFailure("Proxied WebSocket buffered more than 1 MiB before connect.");
                        return;
                    }
                    pendingBytes += size;
                    pendingData.push(data);
                } else {
                    activePair[0](data);
                }
            },
            (code, reason) => {
                if (closed) return;
                closed = true;
                clearTimeout(connectTimer);
                pendingData.length = 0;
                pendingBytes = 0;
                try { activePair?.[1](code, reason); } catch {}
            }
        ];
    }
}

// Retry transient request failures only in sw.js. Keeping one retry owner
// prevents transport-level retries from multiplying service-worker retries.

async function createWispTransport(wispUrl) {
    const normalizedUrl = normalizeWispUrl(wispUrl);
    const Client = await loadTransportModule();
    const primary = createRotatingWispClient(Client, normalizedUrl);
    const fallbackUrl = window.StreamJetWispRouting?.getBuiltInFallbackWispUrl(
        normalizedUrl,
        { anura: ANURA_WISP, render: FASTWISP_WISP, cloudflare: WISPCLOUD_WISP }
    );

    if (!fallbackUrl) return primary;
    console.info("[StreamJet routing] Configured per-destination Wisp fallback:", {
        primary: normalizedUrl,
        fallback: fallbackUrl
    });
    return new WispFailoverTransport(primary, normalizedUrl, fallbackUrl);
}

// Initialize the selected Libcurl client before browser frames issue navigation
// fetches. Do not send a separate HTTPS warmup request: real navigation requests
// use the service worker's existing transient-error retry handling.
function withInitializationTimeout(promise, timeoutMs, stage) {
    let timer;
    return Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => {
            timer = setTimeout(() => {
                reject(new Error(stage + " timed out after " + timeoutMs + "ms."));
            }, timeoutMs);
        })
    ]).finally(() => clearTimeout(timer));
}

async function initializeWispTransport(transport) {
    if (typeof transport.init === "function") {
        await withInitializationTimeout(transport.init(), 10000, "Wisp transport initialization");
    }
}

async function setupTransport(wispUrl) {
    if (!sharedScramjet) throw new Error("Scramjet Controller has not been initialized.");
    const transport = await createWispTransport(wispUrl);
    sharedScramjet.setTransport(transport);
    await initializeWispTransport(transport);
    console.info("[StreamJet transport] Libcurl transport configured:", wispUrl);
}

async function getSharedScramjet(serviceWorker) {
    if (sharedScramjetReady && sharedScramjet) return sharedScramjet;

    const Controller = window.$scramjetController?.Controller;
    const defaultConfigDev = window.$scramjet?.defaultConfigDev;
    if (typeof Controller !== "function") {
        throw new Error("Scramjet Controller API did not load. Check controller.api.js.");
    }
    if (!defaultConfigDev) {
        throw new Error("Scramjet core did not expose defaultConfigDev. Check scramjet.js.");
    }

    let wispUrl = getSavedWispUrl();
    let initialTransport;
    try {
        initialTransport = await createWispTransport(wispUrl);
    } catch (error) {
        if (wispUrl === DEFAULT_WISP) throw error;

        // A stale or malformed custom URL must never prevent the browser UI
        // from starting. Restore the known-good default and continue.
        console.error("[StreamJet startup] Selected Wisp could not be configured; restoring Anura:", error);
        localStorage.setItem("proxServer", DEFAULT_WISP);
        localStorage.removeItem("wispManualSelection");
        wispUrl = DEFAULT_WISP;
        initialTransport = await createWispTransport(wispUrl);
    }

    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
        let transport = initialTransport;
        try {
            // Re-create the transport after a failed attempt rather than
            // reusing a partially initialized Libcurl session.
            if (attempt > 1) {
                transport = await createWispTransport(wispUrl);
            }

            const candidate = new Controller({
                serviceworker: serviceWorker,
                transport,
                config: {
                    prefix: getBasePath() + "scramjet/",
                    scramjetPath: SCRAMJET_CORE_URL,
                    injectPath: SCRAMJET_INJECT_URL,
                    wasmPath: SCRAMJET_WASM_URL
                },
                scramjetConfig: defaultConfigDev
            });

            await withInitializationTimeout(
                candidate.wait(),
                12000,
                "Scramjet controller initialization"
            );
            await initializeWispTransport(transport);

            sharedScramjet = candidate;
            sharedScramjetReady = true;
            console.info("[StreamJet startup] Scramjet 2.x Controller and Wisp transport ready:", {
                controllerVersion: window.$scramjetController.VERSION,
                coreVersion: window.$scramjet.versionInfo?.version,
                prefix: sharedScramjet.prefix,
                wispUrl,
                attempt
            });
            return sharedScramjet;
        } catch (error) {
            lastError = error;
            sharedScramjet = null;
            sharedScramjetReady = false;
            console.warn(
                "[StreamJet startup] Initialization attempt " + attempt + "/3 failed:",
                error
            );

            if (attempt < 3) {
                showWispConnectionNotice(
                    "connecting",
                    wispUrl,
                    "Startup attempt " + (attempt + 1) + "/3. Recovering the proxy connection…"
                );
                await new Promise(resolve => setTimeout(resolve, attempt * 350));
            }
        }
    }

    throw lastError || new Error("Scramjet and Wisp initialization failed after three attempts.");
}

// =====================================================
// FULLSCREEN
// =====================================================
function updateFullscreenButton(active) {
    const button = document.getElementById("fullscreen-btn");
    if (!button) return;
    button.title = active ? "Exit fullscreen" : "Enter fullscreen";
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-pressed", String(active));
    button.innerHTML = active
        ? '<i class="fa-solid fa-compress"></i>'
        : '<i class="fa-solid fa-expand"></i>';
}

function handleFullscreenChange() {
    const browser = document.querySelector(".browser-container");
    if (!browser) return;
    const active = document.fullscreenElement === browser;
    browser.classList.toggle("app-fullscreen", active);
    updateFullscreenButton(active);
}

async function toggleFullscreen() {
    const browser = document.querySelector(".browser-container");
    if (!browser) return;

    if (browser.classList.contains("app-fullscreen")) {
        await exitFullscreen();
        return;
    }

    try {
        if (typeof browser.requestFullscreen !== "function") {
            throw new Error("Fullscreen API is unavailable.");
        }
        await browser.requestFullscreen();
        browser.classList.add("app-fullscreen");
        updateFullscreenButton(true);
    } catch (error) {
        // Keep an in-app immersive fallback for browsers that reject the API.
        console.warn("[StreamJet fullscreen] Native fullscreen unavailable; using immersive layout:", error);
        browser.classList.add("app-fullscreen");
        updateFullscreenButton(true);
    }
}

async function exitFullscreen() {
    const browser = document.querySelector(".browser-container");
    if (!browser) return;

    if (document.fullscreenElement) {
        try {
            await document.exitFullscreen();
        } catch (error) {
            console.warn("[StreamJet fullscreen] Could not exit native fullscreen:", error);
        }
    }

    browser.classList.remove("app-fullscreen");
    updateFullscreenButton(false);
}

function handleFullscreenEscape(event) {
    if (event.key !== "Escape" || document.fullscreenElement) return;
    const browser = document.querySelector(".browser-container");
    if (!browser?.classList.contains("app-fullscreen")) return;
    browser.classList.remove("app-fullscreen");
    updateFullscreenButton(false);
}

// =====================================================
// INITIALIZATION
// =====================================================
async function initializeBrowser() {
    const root = document.getElementById("app");
    root.innerHTML = `
        <div class="browser-container">
            <div class="flex tabs" id="tabs-container"></div>
            <div class="flex nav">
                <button id="back-btn" title="Back"><i class="fa-solid fa-chevron-left"></i></button>
                <button id="fwd-btn" title="Forward"><i class="fa-solid fa-chevron-right"></i></button>
                <button id="reload-btn" title="Reload"><i class="fa-solid fa-rotate-right"></i></button>
                <div class="address-wrapper">
                    <input class="bar" id="address-bar" autocomplete="off" placeholder="Search or enter URL">
                    <button id="home-btn-nav" title="Home"><i class="fa-solid fa-house"></i></button>
                </div>
                <button id="devtools-btn" title="DevTools"><i class="fa-solid fa-code"></i></button>
                <button id="wisp-settings-btn" title="Proxy Settings"><i class="fa-solid fa-gear"></i></button>
                <button id="fullscreen-btn" title="Enter fullscreen" aria-label="Enter fullscreen" aria-pressed="false"><i class="fa-solid fa-expand"></i></button>
            </div>
            <div class="loading-bar-container"><div class="loading-bar" id="loading-bar"></div></div>
            <div class="iframe-container" id="iframe-container">
                <section id="local-start-page" class="local-start-page" aria-label="New Tab">
                    <div class="local-start-content">
                        <div class="local-clock" id="local-start-clock">--:--</div>
                        <div class="local-date" id="local-start-date"></div>
                        <div class="proxy-unavailable-warning" id="proxy-unavailable-warning" role="alert" aria-live="polite">
                            <span class="proxy-warning-icon" aria-hidden="true">!</span>
                            <div>
                                <strong>Proxy not connected</strong>
                                <p>The browser is ready, but searches and websites will not load until the selected server connects.</p>
                            </div>
                        </div>
                        <form class="local-search-box" id="local-search-form">
                            <i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i>
                            <input type="text" id="local-search-input" placeholder="Search Google or type a URL" autocomplete="off" aria-label="Search">
                            <select id="local-search-engine" aria-label="Search engine">
                                <option value="https://www.google.com/search?q=">Google</option>
                                <option value="https://duckduckgo.com/?q=">DuckDuckGo</option>
                                <option value="https://search.brave.com/search?q=">Brave</option>
                            </select>
                        </form>
                    </div>
                </section>
                <div id="error" class="message-container" style="display: none;">
                    <div class="message-content">
                        <h1>Page is taking too long</h1>
                        <p id="error-message">This page has not finished loading. It may still be usable or waiting for a verification check.</p>
                        <button id="continue-page-btn" type="button">Show page anyway</button>
                    </div>
                </div>
                <button id="fullscreen-exit-btn" class="fullscreen-exit" type="button" title="Exit fullscreen" aria-label="Exit fullscreen"><i class="fa-solid fa-compress"></i></button>
            </div>
        </div>`;

    const elements = {
        backBtn: document.getElementById('back-btn'),
        fwdBtn: document.getElementById('fwd-btn'),
        reloadBtn: document.getElementById('reload-btn'),
        homeBtn: document.getElementById('home-btn-nav'),
        addrBar: document.getElementById('address-bar'),
    };

    elements.backBtn.onclick = () => navigateTabHistory("back");
    elements.fwdBtn.onclick = () => navigateTabHistory("forward");
    elements.reloadBtn.onclick = () => {
        const tab = getActiveTab();
        if (!tab?.frame || typeof tab.frame.reload !== "function") return;
        if (!window.StreamJetNavigationUi?.beginTabReload(tab)) return;
        window.StreamJetNavigationUi?.beginTabNavigation(tab);
        tab.reloadGuardTimer = setTimeout(() => {
            window.StreamJetNavigationUi?.finishTabReload(tab);
        }, 15000);
        tab.loading = true;
        startNavigationTimeout(tab);
        try {
            tab.frame.reload();
        } catch (error) {
            window.StreamJetNavigationUi?.finishTabReload(tab);
            tab.loading = false;
            notify("error", "Reload failed", String(error?.message || error));
        }
    };
    elements.homeBtn.onclick = () => window.location.assign(getBasePath());
    document.getElementById('devtools-btn').onclick = toggleDevTools;
    document.getElementById('wisp-settings-btn').onclick = openSettings;
    document.getElementById('fullscreen-btn').onclick = () => { void toggleFullscreen(); };
    document.getElementById('fullscreen-exit-btn').onclick = () => { void exitFullscreen(); };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('keydown', handleFullscreenEscape);

    elements.addrBar.onkeydown = (e) => {
        if (e.key !== "Enter") return;
        e.preventDefault();
        e.stopPropagation();
        window.StreamJetNavigationUi.submitAddressBar(
            elements.addrBar,
            rawValue => handleSubmit(rawValue)
        );
    };
    elements.addrBar.onfocus = () => elements.addrBar.select();
    elements.addrBar.onblur = () => updateAddressBar();

    // The initial New Tab view is ordinary page DOM, not a Scramjet frame.
    // It therefore renders even while the service worker or Wisp transport is starting.
    const localSearchEngine = document.getElementById("local-search-engine");
    const allowedSearchEngines = [
        "https://www.google.com/search?q=",
        "https://duckduckgo.com/?q=",
        "https://search.brave.com/search?q="
    ];
    const savedSearchEngine = localStorage.getItem("searchEngine");
    localSearchEngine.value = allowedSearchEngines.includes(savedSearchEngine)
        ? savedSearchEngine
        : allowedSearchEngines[0];
    localSearchEngine.addEventListener("change", () => {
        if (allowedSearchEngines.includes(localSearchEngine.value)) {
            localStorage.setItem("searchEngine", localSearchEngine.value);
        }
    });

    const localSearchForm = document.getElementById("local-search-form");
    localSearchForm.addEventListener("submit", event => {
        event.preventDefault();
        const query = document.getElementById("local-search-input").value.trim();
        if (!query) return;

        if (!initialWispHandshakeSucceeded || !getActiveTab()) {
            notify("warning", "Proxy not connected",
                "Your search is ready, but it cannot be sent until the selected server connects.");
            return;
        }

        const looksLikeUrl = /^https?:\/\/\S+$/i.test(query) || /^[^\s\/]+\.[^\s]{2,}$/.test(query);
        handleSubmit(looksLikeUrl ? query :
            localSearchEngine.value + encodeURIComponent(query));
    });

    const updateLocalClock = () => {
        const clockElement = document.getElementById("local-start-clock");
        const dateElement = document.getElementById("local-start-date");
        if (!clockElement || !dateElement) return;

        const now = new Date();
        clockElement.textContent =
            now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
        dateElement.textContent =
            now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" });
    };
    updateLocalClock();
    setInterval(updateLocalClock, 1000);

    // Let users inspect a page that may have rendered even if its load event never fired.
    document.getElementById('continue-page-btn').onclick = () => {
        const tab = getActiveTab();
        if (tab) tab.loadError = false;
        document.getElementById('error').style.display = 'none';
        updateTabsUI();
    };

    // Accept messages only from frames owned by this browser.
    window.addEventListener('message', (e) => {
        const fromBrowserTab = tabs.some(t =>
            t.frame.frame.contentWindow === e.source
        );
        if (!fromBrowserTab) return;

        if (e.data?.type === 'getSearchEngine') {
            const allowed = [
                'https://www.google.com/search?q=',
                'https://duckduckgo.com/?q=',
                'https://search.brave.com/search?q='
            ];
            const saved = localStorage.getItem('searchEngine');
            e.source.postMessage({
                type: 'searchEngine',
                value: allowed.includes(saved) ? saved : allowed[0]
            }, '*');
            return;
        }

        if (e.data?.type === 'setSearchEngine') {
            const allowed = [
                'https://www.google.com/search?q=',
                'https://duckduckgo.com/?q=',
                'https://search.brave.com/search?q='
            ];
            if (allowed.includes(e.data.value)) {
                localStorage.setItem('searchEngine', e.data.value);
            }
            return;
        }

        if (e.data?.type === 'navigate' && typeof e.data.url === 'string') {
            handleSubmit(e.data.url);
        }
    });

}

// =====================================================
// TAB MANAGEMENT
// =====================================================
async function loadNewTabDocument(tab, frame) {
    try {
        const url = new URL(getBasePath() + "NT.html?v=20261203-02", location.href);
        const response = await fetch(url.href, { cache: "no-store" });
        if (!response.ok) {
            throw new Error(`NT.html returned HTTP ${response.status}`);
        }

        const html = await response.text();
        if (!tab.localStartPage || !frame.frame.isConnected) return;

        // Scramjet's reference demo loads its local homepage as a data document.
        // It must not be passed to frame.go(), which is for remote destinations.
        const bytes = new TextEncoder().encode(html);
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        const dataUrl = `data:text/html;base64,${btoa(binary)}`;
        tab.startPageUrl = dataUrl;
        window.StreamJetNavigationUi?.setStartPageHistoryEntry(tab, dataUrl);
        frame.frame.src = dataUrl;
    } catch (error) {
        console.error("[StreamJet New Tab] Could not load the local start page:", error);
    }
}

function updateTabUrlFromFrame(tab, url, historyAction = "push", documentState = null) {
    const navigationUi = window.StreamJetNavigationUi;
    if (!navigationUi || !tab || !tabs.includes(tab)) return false;

    // A Scramjet client belongs to one Document. Ignore callbacks once that
    // Document has been replaced or a newer parent-controlled navigation began.
    if (documentState) {
        let currentDocument = null;
        try { currentDocument = tab.frame?.frame?.contentDocument || null; } catch {}
        if (!navigationUi.isCurrentTabFrameDocument(tab, documentState, currentDocument)) {
            return false;
        }
    }

    // The start-page iframe is opaque (data:), so its explicit history entry
    // remains authoritative until a new user navigation starts.
    if (navigationUi.shouldIgnoreFrameUrlUpdate?.(tab, url)) return false;

    const addressBar = document.getElementById("address-bar");
    const activeElement = document.activeElement;
    let updated = false;
    if (historyAction === "sync") {
        updated = navigationUi.syncTabHistory(tab, url);
    } else if (historyAction === "navigate") {
        updated = navigationUi.recordFrameNavigation(tab, url);
    } else {
        updated = navigationUi.recordTabHistory(tab, url, historyAction);
    }
    if (!updated) return false;

    navigationUi.syncTabUrl(
        tab,
        tab.url,
        activeTabId,
        addressBar,
        activeElement
    );
    if (documentState) documentState.url = tab.url;

    updateTabsUI();
    updateHistoryButtons();
    return true;
}
function createTab(makeActive = true) {
    const navigationUi = window.StreamJetNavigationUi;

    // Capture a tab record before its frame starts loading so URL callbacks
    // always update the correct tab, including background tabs.
    const tab = {
        id: nextTabId++,
        title: "New Tab",
        url: "",
        isNewTab: true,
        localStartPage: true,
        frame: null,
        loading: false,
        loadError: false,
        favicon: null,
        loadStartTime: null,
        navigationTimeout: null,
        startPageUrl: null,
        historyMutationMode: null,
        userNavigationPending: false,
        navigationGeneration: 0,
        expectedDocumentGeneration: 0,
        navigationSourceDocument: null,
        navigationExpectedDocumentChange: true,
        frameDocumentState: null,
        lastLoadedDocument: null,
        history: ["data:"],
        historyIndex: 0
    };
    window.StreamJetNavigationUi?.initializeTabHistory(tab);

    const framePlugins = [];
    const ManagedPlugin = window.$scramjetUtils?.ManagedPlugin;
    if (typeof ManagedPlugin === "function") {
        // Scramjet lifecycle.navigate tracks location and History API changes.
        // popstate covers session-history traversal; hashchange covers fragments.
        const urlWatcher = new class extends ManagedPlugin {
            constructor() {
                super("streamjet-url-watcher", []);
            }

            install(frameInstance) {
                this.tap(frameInstance.hooks.init.post, context => {
                    const onNavigationIntent = () => {
                        const state = tab.frameDocumentState;
                        let currentDocument = null;
                        try { currentDocument = frameInstance.element.contentDocument || null; } catch {}
                        if (navigationUi?.isCurrentTabFrameDocument(tab, state, currentDocument)) {
                            // Keep this document's own callbacks valid while it
                            // navigates, but invalidate callbacks from older documents.
                            navigationUi.beginTabNavigation(tab, { preserveCurrentDocument: true });
                        }
                    };

                    if (!context.isTopLevel) {
                        // Child-frame input must not advance the top-level
                        // document generation; its own navigation is isolated.
                        navigationUi?.installFrameInteractionListeners(context.window, tab);
                        return;
                    }

                    let currentDocument = null;
                    try { currentDocument = frameInstance.element.contentDocument || null; } catch {}
                    const documentState = navigationUi?.bindTabFrameDocument(
                        tab,
                        context.window.document,
                        currentDocument,
                        context.client.url.href
                    );
                    if (!documentState) {
                        console.debug("[StreamJet navigation] Ignoring an init callback for a superseded frame document.");
                        return;
                    }

                    navigationUi?.installFrameInteractionListeners(
                        context.window,
                        tab,
                        onNavigationIntent
                    );
                    navigationUi?.installHistoryMutationTracking(context.window.history, tab);

                    const notify = (url, action = "push") => {
                        updateTabUrlFromFrame(
                            tab,
                            url || context.client.url.href,
                            action,
                            documentState
                        );
                    };

                    notify(context.client.url.href, "sync");
                    this.tap(context.client.hooks.lifecycle.navigate, (hookContext, props) => {
                        const action = hookContext.type === "history"
                            ? (tab.historyMutationMode || "push")
                            : hookContext.type === "location"
                                ? "navigate"
                                : "push";
                        notify(props.url, action);
                    });
                    context.window.addEventListener(
                        "popstate",
                        () => notify(context.client.url.href, "sync"),
                        { capture: true }
                    );
                    context.window.addEventListener(
                        "hashchange",
                        () => notify(context.client.url.href, "navigate"),
                        { capture: true }
                    );
                });
            }
        }();
        framePlugins.push(urlWatcher);
    } else {
        console.warn("[StreamJet navigation] Scramjet URL watcher utilities did not load.");
    }

    const frame = sharedScramjet.createFrame(undefined, { plugins: framePlugins });

    // Correct static HTML srcset values after Scramjet has parsed them, using
    // its retained original attribute and this frame's URL codec.
    if (window.StreamJetSrcsetRewriter?.installFrame(frame, window.$scramjet)) {
        console.info("[StreamJet images] Installed comma-safe HTML srcset repair for frame", tab.id);
    } else {
        console.warn("[StreamJet images] Could not install the HTML srcset repair hook for frame", tab.id);
    }
    // The frame's Scramjet HTML injector adds our console bridge to proxied pages.
    // It reports only serializable console/error data via postMessage.
    // Keep the existing tab UI code compatible with the new Frame.element API.
    frame.frame = frame.element;
    tab.frame = frame;

    frame.frame.addEventListener('load', () => {
        if (!tabs.includes(tab) || !frame.frame.isConnected) return;

        let currentDocument = null;
        let documentUrl = "";
        try {
            currentDocument = frame.frame.contentDocument || null;
            documentUrl = String(currentDocument?.URL || "");
        } catch {}

        const documentState = tab.frameDocumentState;
        const isCurrentLoad = navigationUi?.isCurrentTabFrameLoad(
            tab,
            documentState,
            currentDocument
        );
        const isLocalDocument = Boolean(
            tab.localStartPage &&
            documentUrl.startsWith("data:") &&
            isCurrentLoad
        );

        if (!isLocalDocument && !isCurrentLoad) {
            console.debug("[StreamJet navigation] Ignoring a load event from a superseded frame document.");
            return;
        }

        navigationUi?.finishTabReload(tab);
        if (isLocalDocument) {
            tab.startPageUrl = documentUrl;
            navigationUi?.setStartPageHistoryEntry(tab, documentUrl);
            tab.isNewTab = true;
            tab.title = "New Tab";
            tab.url = "";
            tab.favicon = null;
        } else {
            // Only use a Scramjet URL bound to this exact Document. If the
            // Service Worker served a standalone error page, decode its actual
            // document URL rather than the mutable iframe.src attribute.
            const hasCurrentDocumentState = navigationUi?.isCurrentTabFrameDocument(
                tab,
                documentState,
                currentDocument
            );
            let loadedUrl = hasCurrentDocumentState ? documentState.url : "";
            if (!loadedUrl && documentUrl) {
                try {
                    const loaded = new URL(documentUrl);
                    const framePrefix = new URL(frame.prefix, location.href);
                    if (loaded.pathname.startsWith(framePrefix.pathname)) {
                        const encodedTarget = loaded.pathname.slice(framePrefix.pathname.length);
                        if (encodedTarget) {
                            loadedUrl = decodeURIComponent(encodedTarget) + loaded.search + loaded.hash;
                        }
                    }
                } catch {}
            }
            if (!loadedUrl) loadedUrl = tab.url || "";

            if (loadedUrl) {
                tab.url = loadedUrl;
                try {
                    const destination = new URL(loadedUrl);
                    tab.title = destination.hostname;
                    tab.favicon = `https://www.google.com/s2/favicons?domain=${destination.hostname}&sz=32`;
                } catch {}
                navigationUi?.recordTabHistory(tab, loadedUrl, "replace");
            }
        }

        tab.loading = false;
        tab.loadError = false;
        clearTimeout(tab.navigationTimeout);
        navigationUi?.completeTabFrameNavigation(tab, currentDocument);

        if (tab.id === activeTabId) {
            showIframeLoading(false);
            const error = document.getElementById("error");
            if (error) error.style.display = "none";
        }

        if (!tab.localStartPage) {
            try {
                const title = currentDocument?.title || frame.frame.contentWindow.document.title;
                if (title) tab.title = title;
            } catch {}

            try {
                const frameLocation = frame.frame.contentWindow.location;
                tab.isNewTab = frameLocation.href.includes("NT.html");
                if (tab.isNewTab) {
                    tab.localStartPage = true;
                    tab.title = "New Tab";
                    tab.url = "";
                    tab.favicon = null;
                }
            } catch {
                tab.isNewTab = false;
            }
        }

        updateTabsUI();
        updateAddressBar();
        updateLoadingBar(tab, 100);
    });

    tabs.push(tab);
    document.getElementById("local-start-page")?.remove();
    const addressBar = document.getElementById("address-bar");
    if (addressBar) addressBar.disabled = false;
    document.getElementById("iframe-container").appendChild(frame.frame);
    loadNewTabDocument(tab, frame);
    if (makeActive) switchTab(tab.id);
    return tab;
}

function startNavigationTimeout(tab) {
    clearTimeout(tab.navigationTimeout);
    tab.navigationTimeout = setTimeout(() => {
        if (!tab.loading) return;
        tab.loading = false;
        tab.loadError = true;
        if (tab.id === activeTabId) {
            showIframeLoading(false);
            const error = document.getElementById("error");
            const message = document.getElementById("error-message");
            if (message) message.textContent = "Navigation timed out: " + tab.url + ". Service worker controller: " + (navigator.serviceWorker.controller ? "present" : "MISSING") + ". Proxied frame URL: " + (tab.frame?.frame?.src || "not set") + ". Open the browser console for [StreamJet] diagnostics.";
            if (error) error.style.display = "flex";
        }
        updateTabsUI();
    }, 30000);
}

function showIframeLoading(show) {
    if (show) {
        const error = document.getElementById("error");
        if (error) error.style.display = "none";
    }
}

function switchTab(tabId) {
    activeTabId = tabId;
    const tab = getActiveTab();

    tabs.forEach(t => t.frame.frame.classList.toggle("hidden", t.id !== tabId));

    if (tab) {
        showIframeLoading(tab.loading, tab.url);
        const error = document.getElementById('error');
        if (error) error.style.display = tab.loadError ? 'flex' : 'none';
    }

    updateTabsUI();
    updateAddressBar();
}

function closeTab(tabId) {
    const idx = tabs.findIndex(t => t.id === tabId);
    if (idx === -1) return;

    const tab = tabs[idx];
    window.StreamJetNavigationUi?.beginTabNavigation(tab);
    clearTimeout(tab.navigationTimeout);

    if (tab.frame?.frame) {
        tab.frame.frame.src = 'about:blank';
        tab.frame.frame.remove();
    }

    tabs.splice(idx, 1);

    if (activeTabId === tabId) {
        if (tabs.length > 0) switchTab(tabs[Math.max(0, idx - 1)].id);
        else window.location.reload();
    } else {
        updateTabsUI();
    }
}

// Built with the DOM (textContent) so page titles can never inject HTML
function updateTabsUI() {
    const container = document.getElementById("tabs-container");
    container.innerHTML = "";

    tabs.forEach(tab => {
        const el = document.createElement("div");
        el.className = `tab ${tab.id === activeTabId ? "active" : ""}`;

        if (tab.favicon) {
            const img = document.createElement("img");
            img.src = tab.favicon;
            img.className = "tab-favicon";
            img.onerror = () => { img.style.display = 'none'; };
            el.appendChild(img);
        }

        const title = document.createElement("span");
        title.className = "tab-title";
        title.textContent = tab.title;

        const close = document.createElement("span");
        close.className = "tab-close";
        close.textContent = "\u00d7";
        close.onclick = (e) => { e.stopPropagation(); closeTab(tab.id); };

        el.append(title, close);
        el.onclick = () => switchTab(tab.id);
        container.appendChild(el);
    });

    const newBtn = document.createElement("button");
    newBtn.className = "new-tab";
    newBtn.innerHTML = "<i class='fa-solid fa-plus'></i>";
    newBtn.onclick = () => createTab(true);
    container.appendChild(newBtn);
    updateHistoryButtons();
}

function updateHistoryButtons() {
    const tab = getActiveTab();
    const state = window.StreamJetNavigationUi?.getTabHistoryState(tab) || {
        canGoBack: false,
        canGoForward: false
    };
    const backButton = document.getElementById("back-btn");
    const forwardButton = document.getElementById("fwd-btn");
    if (backButton) backButton.disabled = !state.canGoBack;
    if (forwardButton) forwardButton.disabled = !state.canGoForward;
}

function navigateTabHistory(direction) {
    const tab = getActiveTab();
    if (!tab?.frame?.frame) return false;

    const navigation = window.StreamJetNavigationUi?.moveTabHistory(tab, direction);
    if (!navigation) return false;

    clearTimeout(tab.navigationTimeout);
    tab.loadError = false;
    tab.loading = !navigation.isStartPage && !navigation.isSameDocument;
    tab.loadStartTime = tab.loading ? Date.now() : null;
    updateTabsUI();
    updateAddressBar();
    updateHistoryButtons();

    try {
        if (navigation.isStartPage) {
            // Never inspect contentWindow.history/location on the opaque data:
            // document. Restore the cached data URL through the parent iframe.
            tab.localStartPage = true;
            tab.isNewTab = true;
            tab.loading = false;
            if (tab.startPageUrl && tab.startPageUrl.startsWith("data:")) {
                tab.frame.frame.src = tab.startPageUrl;
            } else {
                void loadNewTabDocument(tab, tab.frame);
            }
            showIframeLoading(false);
        } else {
            tab.localStartPage = false;
            tab.isNewTab = false;

            if (navigation.isSameDocument) {
                // Scramjet's frame.go uses a native fragment navigation here;
                // there is no new Document or iframe load event to await.
                tab.loading = false;
                clearTimeout(tab.navigationTimeout);
                tab.frame.go(navigation.url);
            } else {
                startNavigationTimeout(tab);
                updateLoadingBar(tab, 10);
                // Explicit stack traversal avoids touching opaque data: history.
                tab.frame.go(navigation.url);
            }

            window.StreamJetNavigationUi?.blurAddressBar(document.getElementById("address-bar"));
            if (tab.id === activeTabId) {
                window.StreamJetNavigationUi?.focusFrame(tab.frame.frame);
            }
        }
    } catch (error) {
        tab.loading = false;
        clearTimeout(tab.navigationTimeout);
        const panel = document.getElementById("error");
        const message = document.getElementById("error-message");
        if (message) message.textContent = String(error?.message ?? error ?? "History navigation failed.");
        if (panel) panel.style.display = "flex";
    }

    updateTabsUI();
    updateAddressBar();
    updateHistoryButtons();
    return true;
}
function updateAddressBar() {
    const bar = document.getElementById("address-bar");
    const tab = getActiveTab();
    // Keep in-progress user input intact; the blur handler refreshes the value.
    if (bar && tab && document.activeElement !== bar) {
        bar.value = (tab.url && !tab.url.includes("NT.html")) ? tab.url : "";
    }
}

function applyDefaultGoogleLanguage(input) {
    try {
        const destination = new URL(input);
        const hostname = destination.hostname.toLowerCase();
        const isGoogleDomain =
            hostname === "google.com" || hostname.endsWith(".google.com");

        // Respect an explicitly supplied language; otherwise keep Google
        // interfaces in English by default.
        if (isGoogleDomain && !destination.searchParams.has("hl")) {
            destination.searchParams.set("hl", "en");
        }

        return destination.href;
    } catch {
        return input;
    }
}

function handleSubmit(url) {
    const addressBar = document.getElementById("address-bar");
    // Capture before any blur: onblur refreshes the bar from the current tab URL.
    const rawValue = String(url ?? addressBar?.value ?? "").trim();
    if (!rawValue) return;

    const tab = getActiveTab();
    if (!initialWispHandshakeSucceeded || !tab) {
        notify("warning", "Proxy not connected",
            "Searches and websites will work once the selected server has connected.");
        return;
    }

    // Ignore duplicate Enter/form events, then normalize searches and URLs before validation.
    const submittedAt = Date.now();
    if (handleSubmit.lastSubmission?.tabId === tab.id &&
        submittedAt - handleSubmit.lastSubmission.at < 350) return;
    handleSubmit.lastSubmission = { tabId: tab.id, at: submittedAt };

    const normalized = window.StreamJetNavigationUi?.normalizeAddressInput(
        rawValue,
        localStorage.getItem("searchEngine") || "https://www.google.com/search?q="
    );
    if (!normalized?.valid) {
        const page = "<!doctype html><html lang='en'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Invalid address</title><style>body{font:16px system-ui;background:#111318;color:#e8eaf0;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:520px;padding:28px;background:#1b1e25;border:1px solid #303540;border-radius:14px}p{color:#b8bfcc}</style><main><h1>That address is not valid</h1><p>Enter a valid HTTP or HTTPS URL, or use a search query.</p></main></html>";
        const dataUrl = "data:text/html;charset=utf-8," + encodeURIComponent(page);
        window.StreamJetNavigationUi?.recordLocalNavigation(tab, dataUrl);
        tab.title = "Invalid address";
        tab.favicon = null;
        tab.loading = false;
        tab.loadError = true;
        clearTimeout(tab.navigationTimeout);
        tab.frame.frame.src = dataUrl;
        updateTabsUI();
        updateAddressBar();
        return;
    }
    const input = applyDefaultGoogleLanguage(normalized.url);

    // The local New Tab document is only a launch page. From this point onward,
    // this frame is navigating to a remote destination through Scramjet.
    tab.localStartPage = false;
    tab.isNewTab = false;
    window.StreamJetNavigationUi?.recordUserNavigation(tab, input);

    // Reflect the normalized destination immediately; waiting for urlchange
    // leaves the raw search text in the address bar while a request is pending.
    tab.url = input;
    try {
        const destination = new URL(input);
        tab.title = destination.hostname;
        tab.favicon = `https://www.google.com/s2/favicons?domain=${destination.hostname}&sz=32`;
    } catch {
        tab.title = "Loading";
        tab.favicon = null;
    }
    tab.loading = true;
    tab.loadError = false;
    tab.loadStartTime = Date.now();
    startNavigationTimeout(tab);
    updateTabsUI();
    updateAddressBar();
    updateLoadingBar(tab, 10);
    console.info("[StreamJet navigation]", input);
    try {
        // frame.go starts the new navigation synchronously; only then blur the
        // omnibox, so its onblur handler cannot erase the value before capture.
        tab.frame.go(input);
        window.StreamJetNavigationUi?.blurAddressBar(addressBar);
        if (tab.id === activeTabId) {
            window.StreamJetNavigationUi?.focusFrame(tab.frame.frame);
        }
        console.info("[StreamJet navigation] Scramjet frame URL:", tab.frame.frame.src);
    } catch (error) {
        tab.loading = false;
        clearTimeout(tab.navigationTimeout);
        showIframeLoading(false);
        const panel = document.getElementById("error");
        const message = document.getElementById("error-message");
        if (message) message.textContent = String(error?.message ?? error ?? "Navigation could not be started.");
        if (panel) panel.style.display = "flex";
    }
}

window.addEventListener("message", event => {
    if (event.origin !== location.origin || event.data?.type !== "streamjet-error-search") return;
    const tab = getActiveTab();
    if (!tab?.frame?.frame || event.source !== tab.frame.frame.contentWindow) return;
    const query = String(event.data.query || "").trim().slice(0, 300);
    if (!query) return;
    const allowed = ["https://www.google.com/search?q=", "https://search.brave.com/search?q="];
    const stored = localStorage.getItem("searchEngine");
    const engine = allowed.includes(stored) ? stored : allowed[0];
    handleSubmit(engine + encodeURIComponent(query));
});

function updateLoadingBar(tab, percent) {
    if (tab.id !== activeTabId) return;
    const bar = document.getElementById("loading-bar");
    bar.style.width = percent + "%";
    bar.style.opacity = percent === 100 ? "0" : "1";
    if (percent === 100) setTimeout(() => { bar.style.width = "0%"; }, 200);
}

// =====================================================
// SETTINGS & WISP
// =====================================================
let statusTimer = null;

function refreshStatuses() {
    document.querySelectorAll('#server-list .wisp-option[data-url]').forEach(item => {
        checkServerHealth(item.dataset.url, item);
    });
}

function closeSettings() {
    document.getElementById('wisp-settings-modal').classList.add('hidden');
    clearInterval(statusTimer);
    statusTimer = null;
}
function openSettings() {
    const modal = document.getElementById('wisp-settings-modal');
    modal.classList.remove('hidden');

    document.getElementById('close-wisp-modal').onclick = closeSettings;
    document.getElementById('save-custom-wisp').onclick = saveCustomWisp;
    modal.onclick = (e) => { if (e.target === modal) closeSettings(); };

    renderServerList();
    clearInterval(statusTimer);
    statusTimer = setInterval(refreshStatuses, 10000);
}

// Built with the DOM (textContent + listeners) so server names/URLs can't inject HTML or JS
function renderServerList() {
    const list = document.getElementById('server-list');
    list.innerHTML = '';

    const currentUrl = localStorage.getItem('proxServer') ?? DEFAULT_WISP;
    const allWisps = getAllWispServers();

    allWisps.forEach((server, index) => {
        const isActive = server.url === currentUrl;
        const isCustom = index >= WISP_SERVERS.length;

        const item = document.createElement('div');
        item.className = `wisp-option ${isActive ? 'active' : ''}`;
        item.dataset.url = server.url;

        const header = document.createElement('div');
        header.className = 'wisp-option-header';

        const nameEl = document.createElement('div');
        nameEl.className = 'wisp-option-name';
        nameEl.appendChild(document.createTextNode(server.name));
        if (isActive) {
            const check = document.createElement('i');
            check.className = 'fa-solid fa-check';
            check.style.cssText = 'margin-left:8px;font-size:0.7em;color:var(--blue)';
            nameEl.appendChild(check);
        }

        const status = document.createElement('div');
        status.className = 'server-status';
        const ping = document.createElement('span');
        ping.className = 'ping-text';
        ping.textContent = '...';
        const dot = document.createElement('div');
        dot.className = 'status-indicator';
        status.append(ping, dot);

        if (isCustom) {
            const del = document.createElement('button');
            del.className = 'delete-wisp-btn';
            del.innerHTML = "<i class='fa-solid fa-trash'></i>";
            del.onclick = (e) => { e.stopPropagation(); deleteCustomWisp(server.url); };
            status.appendChild(del);
        }

        header.append(nameEl, status);

        const urlEl = document.createElement('div');
        urlEl.className = 'wisp-option-url';
        urlEl.textContent = server.url;

        item.append(header, urlEl);
        item.onclick = () => setWisp(server.url);
        list.appendChild(item);
        checkServerHealth(server.url, item);
    });

    // Autoswitch toggle (static markup only)
    const isAutoswitch = localStorage.getItem('wispAutoswitch') !== 'false';
    const toggleContainer = document.createElement('div');
    toggleContainer.className = 'wisp-option';
    toggleContainer.style.cssText = 'margin-top: 10px; cursor: default;';
    toggleContainer.innerHTML = `
        <div class="wisp-option-header" style="justify-content: space-between;">
            <div class="wisp-option-name"><i class="fa-solid fa-rotate" style="margin-right:8px"></i> Auto-switch Anura to Render Wisp</div>
            <div class="toggle-switch ${isAutoswitch ? 'active' : ''}" id="autoswitch-toggle">
                <div class="toggle-knob"></div>
            </div>
        </div>
    `;

    toggleContainer.onclick = () => {
        const newState = !isAutoswitch;
        localStorage.setItem('wispAutoswitch', newState);
        if (newState) localStorage.removeItem('wispManualSelection');
        document.getElementById('autoswitch-toggle').classList.toggle('active', newState);

        navigator.serviceWorker.controller?.postMessage({ type: 'config', autoswitch: newState });
        notify('success', 'Settings Saved', `Anura → Render Wisp automatic switching ${newState ? 'Enabled' : 'Disabled'}`);
        location.reload();
    };

    list.appendChild(toggleContainer);
}

async function saveCustomWisp() {
    const input = document.getElementById('custom-wisp-input');
    let url;

    try {
        url = normalizeWispUrl(input.value);
    } catch (error) {
        notify('error', 'Invalid URL', error.message || 'Enter a valid ws:// or wss:// URL.');
        return;
    }

    // Do not replace a working server with a custom endpoint that cannot
    // complete a WebSocket handshake.
    notify('info', 'Checking server', 'Testing the custom WebSocket address...');
    const health = await pingWispServer(url, 8000);
    if (!health.success) {
        notify('error', 'Server Unreachable', 'The server did not complete a WebSocket handshake. Your current server was left unchanged.');
        return;
    }

    const customWisps = getStoredWisps();
    if (customWisps.some(w => w.url === url) || WISP_SERVERS.some(w => w.url === url)) {
        notify('warning', 'Already Exists', 'This server is already in the list.');
        return;
    }

    customWisps.push({ name: `Custom ${customWisps.length + 1}`, url });
    localStorage.setItem('customWisps', JSON.stringify(customWisps));

    setWisp(url);
    input.value = '';
}

function deleteCustomWisp(urlToDelete) {
    if (!confirm("Remove this server?")) return;

    const customWisps = getStoredWisps().filter(w => w.url !== urlToDelete);
    localStorage.setItem('customWisps', JSON.stringify(customWisps));

    if (localStorage.getItem('proxServer') === urlToDelete) {
        setWisp(DEFAULT_WISP);
    } else {
        renderServerList();
    }
}

// Real connection test: a wisp server is "online" only if the WebSocket opens
function checkServerHealth(url, element) {
    const dot = element.querySelector('.status-indicator');
    const text = element.querySelector('.ping-text');

    // pingWispServer creates and closes a dedicated probe socket; the active
    // browser transport is never touched by background status checks.
    pingWispServer(url, 3000).then(result => {
        if (!dot?.isConnected || !text?.isConnected) return;

        dot.classList.remove('status-success', 'status-error');
        if (result.success) {
            dot.classList.add('status-success');
            text.textContent = `${result.latency}ms`;
        } else {
            dot.classList.add('status-error');
            text.textContent = "Offline";
        }
    });
}

function setWisp(url) {
    try {
        url = normalizeWispUrl(url);
    } catch (error) {
        notify('error', 'Invalid Wisp URL', error.message || 'Enter a valid ws:// or wss:// URL.');
        return;
    }

    const oldUrl = localStorage.getItem('proxServer');
    localStorage.setItem('proxServer', url);
    // Remember that this choice was made explicitly; startup health checks
    // must not silently replace it with Anura or another server.
    localStorage.setItem('wispManualSelection', 'true');

    // The reload re-runs setupTransport() with the new URL
    setTimeout(() => location.reload(), 600);
}

// =====================================================
// DEVTOOLS + HASH
// =====================================================
let erudaLoaderPromise = null;
let erudaInitialized = false;
let erudaVisible = false;

function loadErudaInBrowserShell() {
    if (window.eruda) return Promise.resolve(window.eruda);
    if (erudaLoaderPromise) return erudaLoaderPromise;

    erudaLoaderPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://cdn.jsdelivr.net/npm/eruda@3.4.3/eruda.js";
        script.async = true;
        script.dataset.streamjetDevtools = "true";
        script.onload = () => {
            if (window.eruda) resolve(window.eruda);
            else reject(new Error("Eruda loaded, but its browser API was not found."));
        };
        script.onerror = () => reject(new Error("Could not load Eruda from jsDelivr."));
        (document.head || document.documentElement).appendChild(script);
    }).catch(error => {
        erudaLoaderPromise = null;
        throw error;
    });

    return erudaLoaderPromise;
}

async function toggleDevTools() {
    if (!getActiveTab() || getActiveTab().isNewTab) {
        notify("info", "Console", "Open a website first, then open the console.");
        return;
    }

    try {
        const eruda = await loadErudaInBrowserShell();
        if (!erudaInitialized) {
            eruda.init();
            erudaInitialized = true;
        }

        if (erudaVisible) {
            eruda.hide();
            erudaVisible = false;
        } else {
            eruda.show();
            erudaVisible = true;
            console.info("[StreamJet DevTools] StreamJet shell console opened. Page-side console forwarding is temporarily disabled while proxy loading is being stabilized.");
        }
    } catch (error) {
        console.error("[StreamJet DevTools] Could not open the console:", error);
        notify("error", "Console unavailable",
            error?.message || "The developer console could not be opened.");
    }
}

async function checkHashParameters() {
    if (window.location.hash) {
        const hash = decodeURIComponent(window.location.hash.substring(1));
        if (hash) handleSubmit(hash);
        history.replaceState(null, null, location.pathname);
    }
}

// =====================================================
// SERVICE WORKER CONTROL
// =====================================================
function describeServiceWorkerRegistration(registration) {
    const describe = worker => worker ? {
        scriptURL: worker.scriptURL,
        state: worker.state
    } : null;

    return {
        expectedScript: new URL(getBasePath() + SERVICE_WORKER_SCRIPT, location.href).href,
        controller: describe(navigator.serviceWorker.controller),
        installing: describe(registration?.installing),
        waiting: describe(registration?.waiting),
        active: describe(registration?.active),
        scope: registration?.scope || null
    };
}

function waitForServiceWorkerControl(registration, timeoutMs = 25000) {
    const controlPolicy = window.StreamJetServiceWorkerControl;
    if (!controlPolicy) {
        return Promise.reject(new Error("The Service Worker compatibility helper did not load."));
    }

    const expectedScript = new URL(getBasePath() + SERVICE_WORKER_SCRIPT, location.href).href;
    const isExpectedWorker = worker =>
        controlPolicy.isExactScriptURL(worker?.scriptURL, expectedScript);
    const isCompatibleWorker = worker =>
        controlPolicy.isSameScriptPath(worker?.scriptURL, expectedScript);
    const currentController = navigator.serviceWorker.controller;

    if (isExpectedWorker(currentController)) {
        return Promise.resolve(currentController);
    }

    // Older StreamJet releases registered /sw.js without the current cache-busting
    // query. Browsers keep that controller until an update activates; requiring
    // an exact URL here deadlocks startup even though the existing worker can
    // already route Scramjet requests for this same app and scope.
    if (isCompatibleWorker(currentController)) {
        console.warn("[StreamJet startup] Existing service worker uses the same script path with an older URL version. Continuing while the updated worker installs.", {
            currentScript: currentController.scriptURL,
            expectedScript
        });

        let watching = true;
        const cleanup = () => {
            if (!watching) return;
            watching = false;
            navigator.serviceWorker.removeEventListener("controllerchange", onLateControllerChange);
            window.removeEventListener("pagehide", cleanup);
        };

        const onLateControllerChange = () => {
            const nextController = navigator.serviceWorker.controller;
            if (!isExpectedWorker(nextController)) return;
            cleanup();

            if (!controlPolicy.shouldReloadForControllerChange(
                currentController.scriptURL,
                nextController.scriptURL,
                expectedScript
            )) return;

            const reloadGuardKey = "streamjet:sw-controller-reload";
            try {
                if (sessionStorage.getItem(reloadGuardKey) !== expectedScript) {
                    sessionStorage.setItem(reloadGuardKey, expectedScript);
                    console.info("[StreamJet startup] Updated service worker took control; reloading once for a clean controller session.");
                    location.reload();
                }
            } catch (error) {
                console.warn("[StreamJet startup] Could not persist the service-worker reload guard; skipping automatic reload.", error);
            }
        };

        navigator.serviceWorker.addEventListener("controllerchange", onLateControllerChange);
        window.addEventListener("pagehide", cleanup, { once: true });
        onLateControllerChange();
        return Promise.resolve(currentController);
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        const watchedWorkers = new WeakSet();

        const finish = (controller, error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            navigator.serviceWorker.removeEventListener("controllerchange", onChange);
            registration.removeEventListener("updatefound", onUpdateFound);
            if (controller) resolve(controller);
            else reject(error);
        };

        const inspectWorker = worker => {
            if (!worker || watchedWorkers.has(worker)) return;
            watchedWorkers.add(worker);
            worker.addEventListener("statechange", onWorkerStateChange);
        };

        const onWorkerStateChange = event => {
            const worker = event.target;
            if (worker?.state === "redundant" && !isExpectedWorker(navigator.serviceWorker.controller)) {
                finish(null, new Error(
                    "The new Scramjet service worker failed during installation. " +
                    "Check the service-worker script and its imported controller script. " +
                    JSON.stringify(describeServiceWorkerRegistration(registration))
                ));
                return;
            }
            onChange();
        };

        const onUpdateFound = () => {
            inspectWorker(registration.installing);
            onChange();
        };

        const onChange = () => {
            inspectWorker(registration.installing);
            const controller = navigator.serviceWorker.controller;
            if (isExpectedWorker(controller)) finish(controller);
        };

        const timer = setTimeout(() => {
            finish(null, new Error(
                "The Scramjet service worker did not take control before the startup deadline. " +
                JSON.stringify(describeServiceWorkerRegistration(registration))
            ));
        }, timeoutMs);

        registration.addEventListener("updatefound", onUpdateFound);
        navigator.serviceWorker.addEventListener("controllerchange", onChange);
        inspectWorker(registration.installing);
        onChange();
    });
}

// =====================================================
// MAIN INITIALIZATION
// =====================================================
document.addEventListener('DOMContentLoaded', async function () {
    // Render the browser shell synchronously. Server checks and transport setup
    // must never leave #app empty while the selected Wisp relay is starting.
    initializeBrowser();

    const initiallySelectedWisp = getSavedWispUrl();
    showWispConnectionNotice("connecting", initiallySelectedWisp);

    // Wake Render and check Anura without waiting for the long backup wake-up.
    startRenderWakeup();

    try {
        await initializeWithBestServer();
        startAnuraHealthMonitor();

        if (!("serviceWorker" in navigator)) {
            throw new Error("This browser does not support service workers, which are required for proxied pages.");
        }

        // Register the current version, then attach the controller watcher
        // before requesting an update so a fast activation cannot be missed.
        swRegistration = await navigator.serviceWorker.register(
            getBasePath() + SERVICE_WORKER_SCRIPT,
            { scope: getBasePath(), updateViaCache: "none" }
        );

        // Observe this registration's exact worker, not merely the origin-wide
        // ready promise (which may resolve to an older active worker).
        const controlPromise = waitForServiceWorkerControl(swRegistration, 25000);
        swRegistration.update().catch(error =>
            console.warn("[StreamJet startup] Service worker update check failed:", error)
        );
        const controllingWorker = await controlPromise;
        console.info("[StreamJet startup] Service worker controls this page:", {
            scriptURL: controllingWorker.scriptURL,
            state: controllingWorker.state,
            scope: swRegistration.scope
        });

        // The controller and its initial Wisp handshake must finish before
        // the first frame is allowed to navigate.
        await getSharedScramjet(controllingWorker);
        initialWispHandshakeSucceeded = true;
        const proxyWarning = document.getElementById("proxy-unavailable-warning");
        if (proxyWarning) {
            proxyWarning.hidden = true;
            proxyWarning.style.display = "none";
        }
        console.info("[StreamJet startup] Scramjet 2.x transport ready.");

        if (tabs.length === 0) createTab(true);
        checkHashParameters();
        showWispConnectionNotice("connected", getSavedWispUrl());
    } catch (err) {
        console.error("[StreamJet startup] Initialization failed:", err);

        showWispConnectionNotice(
            "failed",
            getSavedWispUrl(),
            String(err?.message ?? err ?? "An unknown startup error occurred.")
        );
    }
});

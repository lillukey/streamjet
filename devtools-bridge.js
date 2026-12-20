(() => {
    "use strict";

    const currentScript = document.currentScript;
    if (!currentScript || !currentScript.src) return;

    let frameToken = "";
    try {
        frameToken = new URL(currentScript.src).searchParams.get("frame") || "";
    } catch {}
    if (!frameToken) return;

    const installedKey = "__streamjetDevtoolsBridgeFrame";
    if (window[installedKey] === frameToken) return;
    try {
        Object.defineProperty(window, installedKey, {
            value: frameToken,
            configurable: false
        });
    } catch {
        window[installedKey] = frameToken;
    }

    function serialize(value, depth = 0, seen = []) {
        if (value === null || typeof value === "string" ||
            typeof value === "number" || typeof value === "boolean") {
            return typeof value === "string" ? value.slice(0, 4000) : value;
        }
        if (typeof value === "undefined") return "[undefined]";
        if (typeof value === "bigint") return value.toString() + "n";
        if (typeof value === "symbol") return String(value);
        if (typeof value === "function") return "[Function " + (value.name || "anonymous") + "]";
        if (value instanceof Error) {
            return {
                name: value.name,
                message: String(value.message || "").slice(0, 2000),
                stack: typeof value.stack === "string" ? value.stack.slice(0, 5000) : undefined
            };
        }
        if (typeof value !== "object") return String(value);
        if (seen.includes(value)) return "[Circular]";
        if (depth >= 3) {
            try { return Object.prototype.toString.call(value); }
            catch { return "[Object]"; }
        }

        const nextSeen = [...seen, value];
        if (Array.isArray(value)) {
            return value.slice(0, 30).map(item => serialize(item, depth + 1, nextSeen));
        }

        const result = {};
        let keys = [];
        try { keys = Object.keys(value).slice(0, 30); } catch {}
        for (const key of keys) {
            try {
                result[key] = serialize(value[key], depth + 1, nextSeen);
            } catch {
                result[key] = "[Unreadable]";
            }
        }
        return result;
    }

    function send(level, args, kind = "log") {
        try {
            window.parent.postMessage({
                __streamjetDevtools: "console",
                kind,
                frame: frameToken,
                level,
                args: Array.from(args || []).map(value => serialize(value))
            }, "*");
        } catch {}
    }

    const pageConsole = window.console;
    for (const level of ["log", "info", "warn", "error", "debug"]) {
        try {
            const original = typeof pageConsole[level] === "function"
                ? pageConsole[level].bind(pageConsole)
                : null;
            pageConsole[level] = (...args) => {
                try { original?.(...args); } catch {}
                send(level, args);
            };
        } catch {}
    }

    window.addEventListener("error", event => {
        send("error", [
            "Uncaught page error",
            event.message || "Unknown error",
            {
                filename: event.filename || "",
                line: event.lineno || 0,
                column: event.colno || 0,
                error: serialize(event.error)
            }
        ]);
    }, true);

    window.addEventListener("unhandledrejection", event => {
        send("error", ["Unhandled promise rejection", serialize(event.reason)]);
    });

    document.addEventListener("error", event => {
        const target = event.target;
        if (!target || target === window) return;
        const url = target.currentSrc || target.src || target.href;
        if (url) {
            send("warn", ["Page resource failed to load", {
                tagName: target.tagName || "",
                url: String(url).slice(0, 2000)
            }]);
        }
    }, true);

    // Nested proxied frames relay their logs through the main proxied document.
    window.addEventListener("message", event => {
        const data = event.data;
        if (
            event.source !== window.parent &&
            data?.__streamjetDevtools === "console" &&
            data.frame === frameToken
        ) {
            try { window.parent.postMessage(data, "*"); } catch {}
        }
    });

    send("info", ["Page console bridge attached.", location.hostname], "ready");
})();

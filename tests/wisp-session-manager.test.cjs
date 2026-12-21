const test = require("node:test");
const assert = require("node:assert/strict");

const {
    RotatingWispClient,
    isSessionRotationError,
    isRotationClose
} = require("../wisp-session-manager.js");

function makeClient({ request, connect } = {}) {
    return {
        ready: false,
        initCalls: 0,
        requestCalls: 0,
        connectCalls: 0,
        async init() {
            this.initCalls++;
            this.ready = true;
        },
        async request(...args) {
            this.requestCalls++;
            if (request) return request.apply(this, args);
            return { ok: true, generation: this.initCalls };
        },
        meta: async () => ({ ok: true }),
        connect(...args) {
            this.connectCalls++;
            if (connect) return connect.apply(this, args);
            return [() => {}, () => {}];
        }
    };
}

function makeFactory(buildClient) {
    const instances = [];
    class MockClient {
        constructor(options) {
            this.options = options;
            const client = buildClient(instances.length);
            Object.assign(this, client);
            instances.push(this);
        }
    }
    return { MockClient, instances };
}

test("curl error 35 recreates the Libcurl client before the next request retry", async () => {
    const { MockClient, instances } = makeFactory(index => makeClient({
        request() {
            if (index === 0) {
                const error = new TypeError("Request failed with error code 35: SSL connect error");
                error.code = 35;
                throw error;
            }
            return { ok: true, generation: index };
        }
    }));
    const first = new MockClient({ wisp: "wss://wisp.example/" });
    const rotating = new RotatingWispClient(first, "wss://wisp.example/", MockClient);
    await rotating.init();

    await assert.rejects(
        rotating.request(new URL("https://cdn.example/asset"), "GET", null, [], undefined),
        /error code 35/
    );
    assert.equal(rotating.generation, 1);
    assert.equal(instances.length, 2);

    const response = await rotating.request(new URL("https://cdn.example/asset"), "GET", null, [], undefined);
    assert.deepEqual(response, { ok: true, generation: 1 });
    assert.equal(rotating.client.options.wisp, "wss://wisp.example/");
});

test("Wisp CLOSE 0x49 and Worker 1012 messages are classified as rotation errors", () => {
    assert.equal(isSessionRotationError({ closeCode: 73 }), true);
    assert.equal(isSessionRotationError(new Error("Wisp stream closed (reason 0x49)")), true);
    assert.equal(isSessionRotationError(new Error("Wisp connection throttled by server")), true);
    assert.equal(isSessionRotationError(new Error("Worker session rotation after code 1012")), true);
    assert.equal(isSessionRotationError(new Error("ordinary DNS error")), false);
    assert.equal(isRotationClose(1012, "service restart"), true);
    assert.equal(isRotationClose(73, "connection throttled"), true);
    assert.equal(isRotationClose(1000, "normal close"), false);
});

test("nested transient curl errors are classified for reconnect", () => {
    const error = new Error("request failed", {
        cause: Object.assign(new Error("temporary network error"), { code: 56 })
    });
    assert.equal(isSessionRotationError(error), true);
    assert.equal(isSessionRotationError({ code: 35 }), true);
});

test("simultaneous failed requests share one client recreation", async () => {
    let releaseInit;
    const initGate = new Promise(resolve => { releaseInit = resolve; });
    const { MockClient, instances } = makeFactory(index => makeClient({
        async init() {
            this.initCalls++;
            if (index > 0) await initGate;
            this.ready = true;
        }
    }));
    const first = new MockClient({ wisp: "wss://wisp.example/" });
    const rotating = new RotatingWispClient(first, "wss://wisp.example/", MockClient);
    await rotating.init();

    const stale = rotating.client;
    const rotationA = rotating.rotate("close 1012", stale);
    const rotationB = rotating.rotate("close 1012", stale);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(instances.length, 2);
    releaseInit();
    await Promise.all([rotationA, rotationB]);
    assert.equal(instances.length, 2);
    assert.equal(rotating.generation, 1);
});

test("post-open Wisp close codes rotate, while ordinary close code 1000 does not", async () => {
    let close;
    const first = makeClient({
        connect(url, protocols, headers, onopen, onmessage, onclose) {
            close = onclose;
            onopen("", "");
            return [() => {}, () => {}];
        }
    });
    const { MockClient, instances } = makeFactory(() => makeClient());
    const rotating = new RotatingWispClient(first, "wss://wisp.example/", MockClient);
    await rotating.init();

    rotating.connect(new URL("wss://remote.example/socket"), [], [], () => {}, () => {}, () => {}, () => {});
    close(1000, "normal close");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rotating.generation, 0);

    // A new wrapped connection reports the Wisp-specific throttling close.
    const secondFirst = makeClient({
        connect(url, protocols, headers, onopen, onmessage, onclose) {
            onopen("", "");
            onclose(73, "connection throttled");
            return [() => {}, () => {}];
        }
    });
    const rotating2 = new RotatingWispClient(secondFirst, "wss://wisp.example/", MockClient);
    await rotating2.init();
    rotating2.connect(new URL("wss://remote.example/socket"), [], [], () => {}, () => {}, () => {}, () => {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rotating2.generation, 1);
    assert.equal(instances.length >= 1, true);
});

test("a non-transient request error leaves the active client untouched", async () => {
    const { MockClient } = makeFactory(() => makeClient());
    const first = makeClient({
        request() { throw new Error("permanent invalid URL"); }
    });
    const rotating = new RotatingWispClient(first, "wss://wisp.example/", MockClient);
    await rotating.init();
    await assert.rejects(
        rotating.request(new URL("https://example.com/"), "GET", null, [], undefined),
        /invalid URL/
    );
    assert.equal(rotating.generation, 0);
});

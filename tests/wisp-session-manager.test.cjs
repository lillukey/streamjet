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

test("destination curl error 35 does not rotate the shared session and later requests recover", async () => {
    const { MockClient, instances } = makeFactory(index => makeClient({
        request() {
            if (index === 0 && this.requestCalls === 1) {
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
    assert.equal(rotating.generation, 0);
    assert.equal(instances.length, 1);

    const response = await rotating.request(new URL("https://cdn.example/asset"), "GET", null, [], undefined);
    assert.deepEqual(response, { ok: true, generation: 0 });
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
    assert.equal(isSessionRotationError({ code: 35 }), false);
    assert.equal(isSessionRotationError(new TypeError("SSL connect error")), false);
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

test("TypeError messages without .code classify curl 28, 52, and 56 but exclude 35", () => {
    for (const code of [28, 52, 56]) {
        const error = new TypeError("Request failed with error code " + code + ": transport failure");
        assert.equal(Object.hasOwn(error, "code"), false);
        assert.equal(isSessionRotationError(error), true, "curl error " + code);
    }
    assert.equal(isSessionRotationError(new TypeError("Request failed with error code 35: SSL connect error")), false);
    assert.equal(isSessionRotationError(new TypeError("Timeout was reached")), true);
    assert.equal(isSessionRotationError(new TypeError("Empty reply from server")), true);
});

test("rotation constructs replacement Libcurl clients with the bounded connection pool", async () => {
    const { MockClient, instances } = makeFactory(() => makeClient());
    const first = new MockClient({
        wisp: "wss://wisp.example/",
        connections: [32, 24, 6]
    });
    const rotating = new RotatingWispClient(first, "wss://wisp.example/", MockClient);
    await rotating.init();
    await rotating.rotate("test bounded pool", first);

    assert.deepEqual(instances[1].options, {
        wisp: "wss://wisp.example/",
        connections: [32, 24, 6]
    });
});

test("retired HTTPSession closes only after in-flight response bodies drain", async () => {
    let sourceController;
    let oldSessionCloseCalls = 0;
    const first = makeClient({
        request() {
            return {
                status: 200,
                body: new ReadableStream({
                    start(controller) {
                        sourceController = controller;
                    }
                })
            };
        }
    });
    first.session = {
        close() {
            oldSessionCloseCalls++;
        }
    };

    const { MockClient } = makeFactory(() => {
        const client = makeClient();
        client.session = { close() {} };
        return client;
    });
    const rotating = new RotatingWispClient(first, "wss://wisp.example/", MockClient);
    await rotating.init();

    const response = await rotating.request(
        new URL("https://cdn.example/stream"),
        "GET",
        null,
        [],
        undefined
    );
    assert.equal(oldSessionCloseCalls, 0);

    await rotating.rotate("manual generation change", first);
    assert.equal(oldSessionCloseCalls, 0, "retired session must remain open while its body is active");

    const reader = response.body.getReader();
    sourceController.enqueue(new Uint8Array([1, 2, 3]));
    sourceController.close();
    assert.deepEqual(await reader.read(), {
        value: new Uint8Array([1, 2, 3]),
        done: false
    });
    assert.equal((await reader.read()).done, true);
    assert.equal(oldSessionCloseCalls, 1, "session closes after the final response body completes");
});


test("a failed replacement is retried before the old HTTPSession is reused", async () => {
    const { MockClient, instances } = makeFactory(index => {
        const client = makeClient();
        if (index === 1) {
            client.init = async function () {
                this.initCalls++;
                throw new Error("replacement session initialization failed");
            };
        }
        if (index === 0) {
            client.request = async function () {
                this.requestCalls++;
                const error = new TypeError("Request failed with error code 28: timeout");
                error.code = 28;
                throw error;
            };
        }
        return client;
    });
    const first = new MockClient({ wisp: "wss://wisp.example/" });
    const rotating = new RotatingWispClient(first, "wss://wisp.example/", MockClient);
    await rotating.init();
    await assert.rejects(
        rotating.request(new URL("https://target.example/"), "GET", null, [], undefined),
        /error code 28/
    );
    assert.equal(rotating.rotationRequired, true);
    assert.equal(rotating.ready, false);

    const response = await rotating.request(new URL("https://search.example/"), "GET", null, [], undefined);
    assert.deepEqual(response, { ok: true, generation: 1 });
    assert.equal(rotating.rotationRequired, false);
    assert.equal(instances.length, 3);
});

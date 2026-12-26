"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Policy = require("../wisp-routing-policy.js");
const { RotatingWispClient, isSessionRotationError } = require("../wisp-session-manager.js");

function makeClient({ request, connect, init } = {}) {
  return {
    ready: false,
    initCalls: 0,
    session: { closeCalls: 0, close() { this.closeCalls++; } },
    async init() {
      this.initCalls++;
      if (init) await init.call(this);
      this.ready = true;
    },
    async request(...args) {
      return request ? request.apply(this, args) : { status: 200, body: null };
    },
    meta: async () => ({}),
    connect(...args) {
      return connect ? connect.apply(this, args) : [() => {}, () => {}];
    }
  };
}

function makeFactory(buildClient = () => makeClient()) {
  const instances = [];
  class MockClient {
    constructor(options) {
      this.options = options;
      Object.assign(this, buildClient(instances.length));
      instances.push(this);
    }
  }
  return { MockClient, instances };
}

test("Curl and per-stream Wisp errors are not shared-session failures", () => {
  for (const code of [28, 35, 52, 73, 1006, 1012, 1013]) {
    assert.equal(isSessionRotationError({ code }), false);
  }
  assert.equal(isSessionRotationError({ code: 55 }), true);
  assert.equal(isSessionRotationError({ code: 56 }), true);
  assert.equal(isSessionRotationError(new Error("connection throttled (0x49)")), false);
  assert.equal(isSessionRotationError({ name: "WispSessionError" }), true);
  assert.equal(isSessionRotationError({ wispSessionFailure: true }), true);
});

test("a destination transport failure leaves the shared session available for other hosts", async () => {
  const { MockClient, instances } = makeFactory(index => makeClient({
    request() {
      if (index === 0 && this.failedOnce !== true) {
        this.failedOnce = true;
        const error = new TypeError("Request failed with error code 7: Could not connect to server");
        error.code = 7;
        throw error;
      }
      return { status: 200, body: null, generation: index };
    }
  }));
  const first = new MockClient({ wisp: "wss://relay.example/" });
  const rotating = new RotatingWispClient(first, "wss://relay.example/", MockClient);
  await rotating.init();

  await assert.rejects(
    rotating.request(new URL("https://cdn.example/asset"), "GET", null, [], undefined),
    /error code 7/
  );
  const response = await rotating.request(
    new URL("https://api.example/data"), "GET", null, [], undefined
  );
  assert.equal(response.generation, 0);
  assert.equal(rotating.generation, 0);
  assert.equal(instances.length, 1);
});

test("an explicitly marked Wisp session failure replaces the client", async () => {
  const { MockClient, instances } = makeFactory(index => makeClient({
    request() {
      if (index === 0) {
        const error = new Error("Wisp control session closed");
        error.name = "WispSessionError";
        throw error;
      }
      return { status: 200, body: null };
    }
  }));
  const first = new MockClient({ wisp: "wss://relay.example/" });
  const rotating = new RotatingWispClient(first, "wss://relay.example/", MockClient);
  await rotating.init();

  await assert.rejects(
    rotating.request(new URL("https://api.example/data"), "GET", null, [], undefined),
    /Wisp control session closed/
  );
  assert.equal(rotating.generation, 1);
  assert.equal(instances.length, 2);
  assert.deepEqual(instances[1].options, {
    wisp: "wss://relay.example/",
    connections: [60, 50, 6]
  });
});

test("target WebSocket throttle close does not rotate the shared Wisp session", async () => {
  const { MockClient, instances } = makeFactory(() => makeClient());
  const first = makeClient({
    connect(url, protocols, headers, onopen, onmessage, onclose) {
      onopen("", "");
      onclose(73, "connection throttled");
      return [() => {}, () => {}];
    }
  });
  const rotating = new RotatingWispClient(first, "wss://relay.example/", MockClient);
  await rotating.init();
  rotating.connect(new URL("wss://discord.example/socket"), [], [], () => {}, () => {}, () => {}, () => {});
  assert.equal(rotating.generation, 0);
  assert.equal(instances.length, 0);
});

test("retired session waits for both response streams and target sockets to close", async () => {
  let sourceController;
  let targetClose;
  let oldCloseCalls = 0;
  const first = makeClient({
    request() {
      return { status: 200, body: new ReadableStream({ start(c) { sourceController = c; } }) };
    },
    connect(url, protocols, headers, onopen, onmessage, onclose) {
      targetClose = onclose;
      onopen("", "");
      return [() => {}, () => {}];
    }
  });
  first.session = { close() { oldCloseCalls++; } };
  const { MockClient } = makeFactory(() => {
    const next = makeClient();
    next.session = { close() {} };
    return next;
  });
  const rotating = new RotatingWispClient(first, "wss://relay.example/", MockClient);
  await rotating.init();

  const response = await rotating.request(new URL("https://cdn.example/file"), "GET", null, [], undefined);
  rotating.connect(new URL("wss://discord.example/socket"), [], [], () => {}, () => {}, () => {}, () => {});
  await rotating.rotate("explicit rotation", first);
  assert.equal(oldCloseCalls, 0);
  targetClose(1000, "normal close");
  assert.equal(oldCloseCalls, 0);

  const reader = response.body.getReader();
  sourceController.enqueue(new Uint8Array([1, 2, 3]));
  sourceController.close();
  assert.deepEqual(await reader.read(), { value: new Uint8Array([1, 2, 3]), done: false });
  assert.equal((await reader.read()).done, true);
  assert.equal(oldCloseCalls, 1);
});

test("a rejected first initialization can be attempted again", async () => {
  const first = makeClient({
    init() {
      if (this.initCalls === 1) throw new Error("temporary initialization failure");
    }
  });
  const { MockClient } = makeFactory(() => makeClient());
  const rotating = new RotatingWispClient(first, "wss://relay.example/", MockClient);
  await assert.rejects(rotating.init(), /temporary initialization failure/);
  await rotating.init();
  assert.equal(first.initCalls, 2);
  assert.equal(rotating.ready, true);
});


test("two consecutive failures across distinct hosts rotate the session and the third host succeeds", async () => {
  const { MockClient, instances } = makeFactory(index => makeClient({
    request(remote) {
      if (index === 0 && remote.hostname === "cdn.discordapp.com") {
        throw new Error("Wisp request timed out after 15000ms.");
      }
      if (index === 0 && remote.hostname === "github.com") {
        throw new Error("connection reset while reading destination response");
      }
      return { status: 200, body: null, generation: index };
    }
  }));
  const first = new MockClient({ wisp: Policy.DEFAULT_WISP_ENDPOINT });
  const rotating = new RotatingWispClient(first, Policy.DEFAULT_WISP_ENDPOINT, MockClient);
  await rotating.init();

  await assert.rejects(
    rotating.request(new URL("https://cdn.discordapp.com/asset.js"), "GET", null, [], undefined),
    /timed out after 15000ms/
  );
  assert.equal(rotating.generation, 0, "one failed hostname must not rotate the session");

  await assert.rejects(
    rotating.request(new URL("https://github.com/"), "GET", null, [], undefined),
    /connection reset/
  );
  assert.equal(rotating.generation, 1, "the second distinct failed hostname rotates the session");
  assert.equal(instances.length, 2);

  const third = await rotating.request(
    new URL("https://en.wikipedia.org/"), "GET", null, [], undefined
  );
  assert.equal(third.status, 200);
  assert.equal(third.generation, 1);
  assert.equal(rotating.generation, 1);
});

test("Curl 35 on one host does not contribute to the cross-host recovery threshold", async () => {
  const { MockClient, instances } = makeFactory(index => makeClient({
    request(remote) {
      if (index === 0 && remote.hostname === "misconfigured.example") {
        throw new TypeError("Request failed with error code 35: SSL connect error");
      }
      return { status: 200, body: null, generation: index };
    }
  }));
  const first = new MockClient({ wisp: Policy.DEFAULT_WISP_ENDPOINT });
  const rotating = new RotatingWispClient(first, Policy.DEFAULT_WISP_ENDPOINT, MockClient);
  await rotating.init();

  await assert.rejects(
    rotating.request(new URL("https://misconfigured.example/"), "GET", null, [], undefined),
    /error code 35/
  );
  const healthy = await rotating.request(
    new URL("https://github.com/"), "GET", null, [], undefined
  );
  assert.equal(healthy.generation, 0);
  assert.equal(rotating.generation, 0);
  assert.equal(instances.length, 1);
});


test("Curl 55 during a request rotates the Wisp session and retries on the new generation", async () => {
  const { MockClient, instances } = makeFactory(index => makeClient({
    request(remote) {
      this.requestCalls = (this.requestCalls || 0) + 1;
      if (index === 0) {
        const error = new TypeError("Request failed with error code 55: Failed sending data to the peer");
        error.code = 55;
        throw error;
      }
      return { status: 200, body: null, generation: index, host: remote.hostname };
    }
  }));
  const first = new MockClient({ wisp: Policy.DEFAULT_WISP_ENDPOINT });
  const rotating = new RotatingWispClient(first, Policy.DEFAULT_WISP_ENDPOINT, MockClient);
  await rotating.init();
  const response = await rotating.request(
    new URL("https://files.crazygames.com/Build/game.data.br"), "GET", null, [], undefined
  );
  assert.equal(rotating.generation, 1);
  assert.equal(instances.length, 2);
  assert.equal(instances[0].requestCalls, 1);
  assert.equal(instances[1].requestCalls, 1);
  assert.equal(response.status, 200);
  assert.equal(response.generation, 1);
});

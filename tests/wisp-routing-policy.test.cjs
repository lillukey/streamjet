"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Policy = require("../wisp-routing-policy.js");

const ENDPOINTS = {
  anura: "wss://anura.pro/",
  render: "wss://fastwisp.onrender.com/wisp/",
  cloudflare: "wss://wispcloud.lucas0li0825.workers.dev/"
};

test("built-in primary relays receive distinct alternate routes", () => {
  assert.equal(Policy.getBuiltInFallbackWispUrl(ENDPOINTS.anura, ENDPOINTS), ENDPOINTS.render);
  assert.equal(Policy.getBuiltInFallbackWispUrl(ENDPOINTS.render, ENDPOINTS), ENDPOINTS.cloudflare);
  assert.equal(Policy.getBuiltInFallbackWispUrl(ENDPOINTS.cloudflare, ENDPOINTS), ENDPOINTS.render);
});

test("custom, invalid, credential-bearing, and duplicate endpoints do not create a fallback loop", () => {
  assert.equal(Policy.getBuiltInFallbackWispUrl("wss://custom.example/wisp/", ENDPOINTS), null);
  assert.equal(Policy.getBuiltInFallbackWispUrl("https://anura.pro/", ENDPOINTS), null);
  assert.equal(Policy.getBuiltInFallbackWispUrl("wss://user:pass@anura.pro/", ENDPOINTS), null);
  const duplicate = { anura: "wss://same.example/", render: "wss://same.example/", cloudflare: "wss://other.example/" };
  assert.equal(Policy.getBuiltInFallbackWispUrl(duplicate.anura, duplicate), duplicate.cloudflare);
});

test("destination route-cache keys are normalized and scoped to the selected primary", () => {
  const cloud = Policy.getDestinationRouteCacheKey("Games.CrazyGames.com.", ENDPOINTS.cloudflare);
  const render = Policy.getDestinationRouteCacheKey("games.crazygames.com", ENDPOINTS.render);
  assert.equal(cloud, Policy.getDestinationRouteCacheKey("games.crazygames.com", ENDPOINTS.cloudflare));
  assert.notEqual(cloud, render);
  assert.equal(Policy.getDestinationRouteCacheKey("", ENDPOINTS.render), null);
});

test("only bodyless GET and HEAD requests may be replayed through another relay", () => {
  assert.equal(Policy.isReplayableRequest("GET", null), true);
  assert.equal(Policy.isReplayableRequest("HEAD", null), true);
  assert.equal(Policy.isReplayableRequest("POST", null), false);
  assert.equal(Policy.isReplayableRequest("PUT", null), false);
  assert.equal(Policy.isReplayableRequest("GET", new Uint8Array([1])), false);
});

function loadFailoverTransport({ primary, fallback, preferredRoute = null }) {
  const source = fs.readFileSync(path.join(__dirname, "..", "script.js"), "utf8");
  const start = source.indexOf("class WispFailoverTransport {");
  const end = source.indexOf("// Retry transient request failures only in sw.js", start);
  assert.ok(start >= 0 && end > start, "WispFailoverTransport class must exist");

  const remembered = [];
  const forgotten = [];
  const context = {
    window: { StreamJetWispRouting: Policy },
    Promise, AbortController, DOMException, ReadableStream, TextEncoder, setTimeout, clearTimeout,
    normalizeWispHostname: value => String(value || "").toLowerCase(),
    getRememberedWispRoute: () => preferredRoute,
    rememberWispRoute: (hostname, route, primaryUrl) => remembered.push({ hostname, route, primaryUrl }),
    forgetWispRoute: (hostname, primaryUrl) => forgotten.push({ hostname, primaryUrl }),
    async loadFallbackTransportModule() { return function FallbackClient() {}; },
    createRotatingWispClient() { return fallback; },
    withInitializationTimeout(promise) { return Promise.resolve(promise); },
    console: { info() {}, warn() {} }
  };
  vm.runInNewContext(
    source.slice(start, end) + "\nthis.WispFailoverTransport = WispFailoverTransport;",
    context,
    { filename: "WispFailoverTransport.test.js" }
  );
  return { Transport: context.WispFailoverTransport, remembered, forgotten };
}

test("GET navigation retries a failed primary through the alternate relay and remembers success", async () => {
  const primary = {
    async init() {},
    async request() { throw new Error("primary route reset"); }
  };
  const fallback = {
    calls: 0,
    async init() {},
    async request() {
      this.calls++;
      return { status: 200, headers: [["content-type", "text/html"]], body: null };
    }
  };
  const harness = loadFailoverTransport({ primary, fallback });
  const transport = new harness.Transport(primary, ENDPOINTS.cloudflare, ENDPOINTS.render);
  const response = await transport.request(new URL("https://chess.com/"), "GET", null, [], undefined);
  assert.equal(response.status, 200);
  assert.equal(fallback.calls, 1);
  assert.deepEqual(harness.remembered, [{
    hostname: "chess.com", route: "fallback", primaryUrl: ENDPOINTS.cloudflare
  }]);
});

test("POST requests are never replayed through the alternate relay", async () => {
  const primary = {
    async init() {},
    async request() { throw new Error("primary route reset"); }
  };
  const fallback = {
    calls: 0,
    async init() {},
    async request() { this.calls++; return { status: 200, body: null }; }
  };
  const harness = loadFailoverTransport({ primary, fallback });
  const transport = new harness.Transport(primary, ENDPOINTS.cloudflare, ENDPOINTS.render);
  await assert.rejects(
    transport.request(new URL("https://discord.com/api/action"), "POST", new Uint8Array([1]), [], undefined),
    /primary route reset/
  );
  assert.equal(fallback.calls, 0);
});

test("an interrupted response stream switches only before the first delivered byte", async () => {
  const primary = {
    async init() {},
    async request() {
      return {
        status: 200,
        headers: [["content-type", "application/octet-stream"], ["content-length", "99"]],
        body: new ReadableStream({ start(controller) { controller.error(new Error("primary body reset")); } })
      };
    }
  };
  const fallback = {
    calls: 0,
    async init() {},
    async request() {
      this.calls++;
      return {
        status: 200,
        headers: [["content-type", "application/octet-stream"], ["content-length", "4"]],
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2]));
            controller.enqueue(new Uint8Array([3, 4]));
            controller.close();
          }
        })
      };
    }
  };
  const harness = loadFailoverTransport({ primary, fallback });
  const transport = new harness.Transport(primary, ENDPOINTS.cloudflare, ENDPOINTS.render);
  const response = await transport.request(
    new URL("https://files.crazygames.com/space-waves/Build/game.data.br"),
    "GET", null, [], undefined
  );
  const reader = response.body.getReader();
  const bytes = [];
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    bytes.push(...part.value);
  }
  assert.deepEqual(bytes, [1, 2, 3, 4]);
  assert.equal(fallback.calls, 1);
  assert.equal(response.headers.some(item => String(item[0]).toLowerCase() === "content-length"), false);
  assert.equal(harness.remembered.at(-1).route, "fallback");
});

test("an interrupted stream after partial delivery is not replayed", async () => {
  const primary = {
    async init() {},
    async request() {
      return {
        status: 200,
        headers: [["content-type", "application/octet-stream"]],
        body: new ReadableStream({
          pulls: 0,
          pull(controller) {
            this.pulls++;
            if (this.pulls === 1) controller.enqueue(new Uint8Array([7, 8]));
            else controller.error(new Error("midstream reset"));
          }
        })
      };
    }
  };
  const fallback = {
    calls: 0,
    async init() {},
    async request() { this.calls++; return { status: 200, body: null }; }
  };
  const harness = loadFailoverTransport({ primary, fallback });
  const transport = new harness.Transport(primary, ENDPOINTS.cloudflare, ENDPOINTS.render);
  const response = await transport.request(
    new URL("https://files.crazygames.com/space-waves/Build/game.wasm.br"),
    "GET", null, [], undefined
  );
  const reader = response.body.getReader();
  assert.deepEqual(await reader.read(), { value: new Uint8Array([7, 8]), done: false });
  await assert.rejects(reader.read(), /midstream reset/);
  assert.equal(fallback.calls, 0);
});

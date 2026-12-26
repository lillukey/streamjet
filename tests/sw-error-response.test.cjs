"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadServiceWorker() {
  const listeners = new Map();
  const contextDelays = [];
  const self = {
    registration: { scope: "https://streamjet.example/" },
    StreamJetRetryPolicy: {
      createRetrySemaphore: () => ({ acquire: async () => () => {} }),
      getJitteredRetryDelayMs: () => 400,
      isCurl35Error: value => /error code\\s*35|SSL connect error/i.test(String(value?.message || value || "")),
      CURL35_NAVIGATION_RETRY_DELAY_MS: 300
    },
    addEventListener(type, listener) { listeners.set(type, listener); },
    clients: { claim: async () => {}, get: async () => null }
  };
  const context = {
    self,
    importScripts() {},
    URL,
    Response,
    Request,
    Headers,
    ReadableStream,
    TextEncoder,
    TextDecoder,
    setTimeout: (callback, delay) => {
      contextDelays.push(delay);
      return setTimeout(callback, 0);
    },
    clearTimeout,
    console: { warn() {}, error() {}, info() {} }
  };
  const source = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
  vm.runInNewContext(source, context, { filename: "sw.js" });
  context.__listeners = listeners;
  context.__delays = contextDelays;
  return context;
}

test("top-level navigation failures return a self-contained HTML 502 page", async () => {
  const context = loadServiceWorker();
  const request = {
    url: "https://streamjet.example/scramjet/controller/frame/https%3A%2F%2Faras.io%2F",
    mode: "navigate",
    destination: "document"
  };
  const response = await context.routeWithNavigationErrorPage(
    { request },
    async () => { throw new TypeError("Request failed with error code 35: SSL connect error"); }
  );
  const html = await response.text();
  assert.equal(response.status, 502);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.match(html, /Target-site connection or TLS issue/);
  assert.match(html, /aras\.io/);
  assert.match(html, /Reload/);
  assert.match(html, /Search the web/);
});

test("subresource failures return a lightweight non-HTML 502 response", async () => {
  const context = loadServiceWorker();
  const response = context.createNavigationErrorResponse({
    url: "https://streamjet.example/scramjet/controller/frame/https%3A%2F%2Faras.io%2Fimage.png",
    mode: "no-cors",
    destination: "image"
  }, new Error("destination unavailable"), new URL("https://aras.io/image.png"));
  assert.equal(response.status, 502);
  assert.match(response.headers.get("content-type"), /text\/plain/);
  assert.equal(await response.text(), "");
});

test("navigation error templates HTML-escape target, hostname, and error message", async () => {
  const context = loadServiceWorker();
  const hostileTarget = new URL("https://safe.example/?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E");
  const hostileError = new Error('<img src=x onerror="alert(1)"> & <script>alert(2)</script>');
  const response = context.createNavigationErrorResponse({
    url: "https://streamjet.example/proxy",
    mode: "navigate",
    destination: "document"
  }, hostileError, hostileTarget);
  const html = await response.text();
  assert.match(html, /&lt;img/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&amp;/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /safe\.example/);
});

test("relay failures are labeled separately from target-site TLS failures", async () => {
  const context = loadServiceWorker();
  const request = { url: "https://streamjet.example/proxy", mode: "navigate", destination: "document" };
  const relay = await context.createNavigationErrorResponse(request, new Error("Wisp relay session closed"));
  const target = await context.createNavigationErrorResponse(request, new Error("SSL connect error"), new URL("https://aras.io/"));
  assert.match(await relay.text(), /Wisp relay connection issue/);
  assert.match(await target.text(), /Target-site connection or TLS issue/);
});


test("curl 35 is treated as a target failure, not a retryable relay-session error", () => {
  const context = loadServiceWorker();
  assert.equal(context.isTargetConnectionFailure("Request failed with error code 35: SSL connect error"), true);
  assert.equal(context.isRetryableScramjetError("Request failed with error code 35: SSL connect error"), false);
  assert.equal(context.isRetryableScramjetError("Wisp connection throttled"), true);
});


test("Scramjet internal 500 responses become top-level 502 HTML error pages", async () => {
  const context = loadServiceWorker();
  const request = {
    url: "https://streamjet.example/scramjet/controller/frame/https%3A%2F%2Fwiwieoisdflasdkfals.com%2F",
    mode: "navigate",
    destination: "document"
  };
  const internalResponse = new Response(
    "Internal Service Worker Error: TypeError: Request failed with error code 60: SSL peer certificate or SSH remote key was not OK",
    { status: 500, headers: { "Content-Type": "text/plain" } }
  );
  const response = await context.routeWithNavigationErrorPage(
    { request },
    async () => internalResponse
  );
  assert.equal(response.status, 502);
  assert.match(response.headers.get("content-type"), /text\/html/);
  const html = await response.text();
  assert.match(html, /wiwieoisdflasdkfals\.com/);
  assert.match(html, /Target-site connection or TLS issue/);
  assert.match(html, /SSL peer certificate/);
  assert.match(html, /Reload/);
  assert.match(html, /Search the web/);
  assert.match(await internalResponse.text(), /^Internal Service Worker Error:/,
    "inspection must not consume the Scramjet response body");
});

test("Scramjet internal 500 subresource responses are converted without HTML", async () => {
  const context = loadServiceWorker();
  const request = {
    url: "https://streamjet.example/scramjet/controller/frame/https%3A%2F%2Fcdn.example%2Fapp.js",
    mode: "cors",
    destination: "script"
  };
  const response = await context.routeWithNavigationErrorPage(
    { request },
    async () => new Response("Internal Service Worker Error: curl error 6", { status: 500 })
  );
  assert.equal(response.status, 502);
  assert.match(response.headers.get("content-type"), /text\/plain/);
  assert.equal(await response.text(), "");
});

test("unrouted /scramjet/ document DNS failures do not fall through to a static-host 404", async () => {
  const context = loadServiceWorker();
  context.fetch = async () => new Response("Not Found", { status: 404 });
  const request = {
    url: "https://streamjet.example/scramjet/controller/frame/https%3A%2F%2Fwiwieoisdflasdkfals.com%2F",
    mode: "navigate",
    destination: "document",
    method: "GET",
    body: null
  };
  let responsePromise;
  const event = {
    request,
    respondWith(value) { responsePromise = Promise.resolve(value); },
    waitUntil() {}
  };
  context.__listeners.get("fetch")(event);
  assert.ok(responsePromise, "the service worker should claim this unrouted proxy navigation");
  const response = await responsePromise;
  assert.equal(response.status, 502);
  assert.match(response.headers.get("content-type"), /text\/html/);
  const html = await response.text();
  assert.match(html, /HTTP 404/);
  assert.match(html, /wiwieoisdflasdkfals\.com/);
});


test("Curl 55 and 56 are retryable session interruptions; Curl 35 remains separately classified", () => {
  const context = loadServiceWorker();
  assert.equal(context.isRetryableScramjetError("Request failed with error code 55: Failed sending data to the peer"), true);
  assert.equal(context.isRetryableScramjetError("Request failed with error code 56: Failure with receiving network data"), true);
  assert.equal(context.isRetryableScramjetError("Request failed with error code 35: SSL connect error"), false);
  assert.equal(context.isCurl35Error("Request failed with error code 35: SSL connect error"), true);
});

test("Curl 35 navigation failure receives exactly one 300ms retry", async () => {
  const context = loadServiceWorker();
  const calls = [];
  context.self.$scramjetController = {
    async route() {
      calls.push(calls.length + 1);
      if (calls.length === 1) {
        return new Response("Internal Service Worker Error: Request failed with error code 35: SSL connect error", {
          status: 500,
          headers: { "Content-Type": "text/plain" }
        });
      }
      return new Response("ok", { status: 200 });
    }
  };
  const response = await context.routeWithScramjetRetry({
    request: {
      url: "https://streamjet.example/scramjet/frame/https%3A%2F%2Fexample.com%2F",
      method: "GET",
      body: null,
      mode: "navigate",
      destination: "document"
    }
  });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(context.__delays, [300]);
});

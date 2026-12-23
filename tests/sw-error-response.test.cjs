"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadServiceWorker() {
  const listeners = new Map();
  const self = {
    registration: { scope: "https://streamjet.example/" },
    StreamJetRetryPolicy: { createRetrySemaphore: () => ({ acquire: async () => () => {} }) },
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
    setTimeout,
    clearTimeout,
    console: { warn() {}, error() {}, info() {} }
  };
  const source = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
  vm.runInNewContext(source, context, { filename: "sw.js" });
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

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Policy = require("../wisp-routing-policy.js");

test("Cloudflare Wisp is the sole default transport endpoint", () => {
  assert.equal(
    Policy.DEFAULT_WISP_ENDPOINT,
    "wss://wispcloud.lucas0li0825.workers.dev/"
  );
  assert.equal(Policy.normalizeEndpoint(Policy.DEFAULT_WISP_ENDPOINT), Policy.DEFAULT_WISP_ENDPOINT);
});

test("failure tracking requires two distinct hostnames within the recovery window", () => {
  assert.equal(Policy.RECOVERY_FAILURE_THRESHOLD, 2);
  assert.equal(Policy.RECOVERY_FAILURE_WINDOW_MS, 60_000);
  assert.equal(Policy.REQUEST_TIMEOUT_MS, 15_000);
});

test("Curl 35 and caller cancellations are excluded from session-failure tracking", () => {
  assert.equal(Policy.isCurl35Error(new TypeError("Request failed with error code 35: SSL connect error")), true);
  assert.equal(Policy.shouldCountTransportFailure(new TypeError("Request failed with error code 35: SSL connect error")), false);
  assert.equal(Policy.shouldCountTransportFailure(Object.assign(new Error("cancelled"), { name: "AbortError" })), false);
  assert.equal(Policy.shouldCountTransportFailure(new Error("Wisp request timed out after 15000ms")), true);
  assert.equal(Policy.shouldCountTransportFailure(new Error("connection reset")), true);
});

test("destination keys remain isolated by hostname and primary", () => {
  const primary = Policy.DEFAULT_WISP_ENDPOINT;
  const github = Policy.getDestinationRouteCacheKey("GitHub.com.", primary);
  const wikipedia = Policy.getDestinationRouteCacheKey("en.wikipedia.org", primary);
  assert.notEqual(github, wikipedia);
  assert.equal(github, Policy.getDestinationRouteCacheKey("github.com", primary));
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Policy = require("../wisp-routing-policy.js");

test("Cloudflare Wisp is the default and all three built-in presets are present", () => {
  assert.equal(Policy.DEFAULT_WISP_ENDPOINT, "wss://wispcloud.lucas0li0825.workers.dev/");
  assert.deepEqual(Policy.BUILT_IN_WISP_SERVERS.map(server => [server.name, server.url]), [
    ["Anura", "wss://anura.pro/"],
    ["Cloudflare Wisp", "wss://wispcloud.lucas0li0825.workers.dev/"],
    ["Render Wisp", "wss://fastwisp.onrender.com/wisp/"]
  ]);
  assert.deepEqual(Policy.FAILOVER_ORDER, [
    "wss://anura.pro/",
    "wss://wispcloud.lucas0li0825.workers.dev/",
    "wss://fastwisp.onrender.com/wisp/"
  ]);
});

test("failover candidate order follows Anura, Cloudflare, Render while excluding the current endpoint", () => {
  assert.deepEqual(Policy.getFailoverCandidates(Policy.DEFAULT_WISP_ENDPOINT), [
    Policy.ANURA_WISP, Policy.FASTWISP_WISP
  ]);
  assert.deepEqual(Policy.getFailoverCandidates(Policy.ANURA_WISP), [
    Policy.DEFAULT_WISP_ENDPOINT, Policy.FASTWISP_WISP
  ]);
});

test("Connection Settings reads built-in server presets from routing policy and renders all entries", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "script.js"), "utf8");
  assert.match(source, /const WISP_SERVERS = window\.StreamJetWispRouting\?\.BUILT_IN_WISP_SERVERS/);
  assert.match(source, /const allWisps = getAllWispServers\(\);/);
  assert.match(source, /allWisps\.forEach\(/);
  assert.match(source, /checkServerHealth\(server\.url, item\)/);
});

test("Curl 35 is excluded from session failures while Curl 55 and 56 request session recovery", () => {
  assert.equal(Policy.isCurl35Error(new TypeError("Request failed with error code 35: SSL connect error")), true);
  assert.equal(Policy.shouldCountTransportFailure(new TypeError("Request failed with error code 35: SSL connect error")), false);
  assert.equal(Policy.isCurl55Or56Error(new Error("Request failed with error code 55: Failed sending data to the peer")), true);
  assert.equal(Policy.isCurl55Or56Error(new Error("Request failed with error code 56: Failure with receiving network data")), true);
});

test("automatic background health checks are low-frequency and failover order is serialized", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "script.js"), "utf8");
  assert.match(source, /WISP_BACKGROUND_PING_INTERVAL_MS = 60_000/);
  assert.match(source, /let wispFailoverPromise = null/);
  assert.match(source, /for \(const candidateUrl of candidates\)/);
});

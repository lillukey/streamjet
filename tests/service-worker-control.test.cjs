"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Control = require("../service-worker-control.js");

const expected = "https://lillukey.github.io/streamjet/sw.js?v=20261225-controller-compat01";

test("accepts an older controller URL when its origin and script path match", () => {
  assert.equal(
    Control.isSameScriptPath(
      "https://lillukey.github.io/streamjet/sw.js",
      expected
    ),
    true
  );
  assert.equal(
    Control.isExactScriptURL(
      "https://lillukey.github.io/streamjet/sw.js",
      expected
    ),
    false
  );
});

test("does not treat another origin or another worker path as compatible", () => {
  assert.equal(
    Control.isSameScriptPath("https://other.example/streamjet/sw.js", expected),
    false
  );
  assert.equal(
    Control.isSameScriptPath("https://lillukey.github.io/other/sw.js", expected),
    false
  );
  assert.equal(
    Control.isSameScriptPath("https://lillukey.github.io/streamjet/other-sw.js", expected),
    false
  );
});

test("accepts the exact versioned controller URL", () => {
  assert.equal(Control.isExactScriptURL(expected, expected), true);
  assert.equal(
    Control.isExactScriptURL(
      "https://lillukey.github.io/streamjet/sw.js?v=older",
      expected
    ),
    false
  );
});

test("requests a guarded reload only when the expected version replaces an older same-path worker", () => {
  assert.equal(
    Control.shouldReloadForControllerChange(
      "https://lillukey.github.io/streamjet/sw.js",
      expected,
      expected
    ),
    true
  );
  assert.equal(
    Control.shouldReloadForControllerChange(expected, expected, expected),
    false
  );
  assert.equal(
    Control.shouldReloadForControllerChange(
      "https://lillukey.github.io/other-sw.js",
      expected,
      expected
    ),
    false
  );
  assert.equal(
    Control.shouldReloadForControllerChange(
      "https://lillukey.github.io/streamjet/sw.js",
      "https://lillukey.github.io/streamjet/other-sw.js",
      expected
    ),
    false
  );
});

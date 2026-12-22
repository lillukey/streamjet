"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const NavigationUi = require("../navigation-ui.js");

test("navigation submission blurs the address bar immediately", () => {
  let blurCalls = 0;
  const addressBar = { blur() { blurCalls++; } };

  assert.equal(NavigationUi.blurAddressBar(addressBar), true);
  assert.equal(blurCalls, 1);
});

test("frame navigation blurs the address bar unless the user is actively editing", () => {
  let blurCalls = 0;
  const addressBar = { blur() { blurCalls++; } };

  assert.equal(NavigationUi.blurAddressBarForFrameNavigation(addressBar, {}), true);
  assert.equal(blurCalls, 1);
  assert.equal(NavigationUi.blurAddressBarForFrameNavigation(addressBar, addressBar), false);
  assert.equal(blurCalls, 1);
});

test("navigation focuses the visible active iframe after frame.go", () => {
  let focusCalls = 0;
  const frame = {
    isConnected: true,
    hidden: false,
    classList: { contains: () => false },
    focus(options) {
      focusCalls++;
      assert.deepEqual(options, { preventScroll: true });
    }
  };

  assert.equal(NavigationUi.focusFrame(frame), true);
  assert.equal(focusCalls, 1);
});

test("SPA History API and fragment changes update the active tab URL and address bar", () => {
  const tab = { id: 2, url: "https://example.com/" };
  const addressBar = { value: "https://example.com/" };
  const updatedUrl = "https://example.com/en/g/item?mode=edit#details";

  assert.equal(
    NavigationUi.syncTabUrl(tab, updatedUrl, 2, addressBar, {}),
    true
  );
  assert.equal(tab.url, updatedUrl);
  assert.equal(addressBar.value, updatedUrl);
});

test("SPA URL updates preserve text while the user is editing the address bar", () => {
  const tab = { id: 3, url: "https://example.com/" };
  const addressBar = { value: "my unfinished search" };

  assert.equal(
    NavigationUi.syncTabUrl(tab, "https://example.com/new/path", 3, addressBar, addressBar),
    true
  );
  assert.equal(tab.url, "https://example.com/new/path");
  assert.equal(addressBar.value, "my unfinished search");
});

test("inactive-tab URL changes update its stored URL without replacing the active address", () => {
  const tab = { id: 4, url: "https://example.com/" };
  const addressBar = { value: "https://active.example/" };

  assert.equal(
    NavigationUi.syncTabUrl(tab, "https://example.com/other", 1, addressBar, {}),
    true
  );
  assert.equal(tab.url, "https://example.com/other");
  assert.equal(addressBar.value, "https://active.example/");
});

test("non-web and malformed URLs are ignored", () => {
  const tab = { id: 1, url: "https://example.com/" };
  const addressBar = { value: "https://example.com/" };

  assert.equal(NavigationUi.syncTabUrl(tab, "data:text/html,hello", 1, addressBar, {}), false);
  assert.equal(NavigationUi.syncTabUrl(tab, "not a URL", 1, addressBar, {}), false);
  assert.equal(tab.url, "https://example.com/");
  assert.equal(addressBar.value, "https://example.com/");
});

test("focus helper does not steal focus from a hidden frame", () => {
  let focusCalls = 0;
  const frame = {
    isConnected: true,
    classList: { contains: () => true },
    focus() { focusCalls++; }
  };

  assert.equal(NavigationUi.focusFrame(frame), false);
  assert.equal(focusCalls, 0);
});

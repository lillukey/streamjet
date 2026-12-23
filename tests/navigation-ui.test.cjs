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


test("first New Tab URL-bar Enter captures and starts navigation before blur clears the empty tab URL", () => {
  const addressBar = {
    value: "example.com",
    blur() {
      // This models the shell's onblur handler on a New Tab, which clears the
      // visible value because the tab has no remote URL yet.
      this.value = "";
      this.blurred = true;
    }
  };
  const tab = { url: "", localStartPage: true, title: "New Tab" };
  const events = [];

  assert.equal(
    NavigationUi.submitAddressBar(addressBar, rawValue => {
      events.push(["navigate", rawValue, addressBar.value, tab.url]);
      tab.url = "https://" + rawValue;
      tab.localStartPage = false;
    }),
    true
  );
  events.push(["blur", addressBar.blurred]);

  assert.deepEqual(events, [
    ["navigate", "example.com", "example.com", ""],
    ["blur", true]
  ]);
  assert.equal(tab.url, "https://example.com");
});

test("Back from a remote page restores the data: New Tab entry without iframe history access", () => {
  const tab = {
    id: 1,
    title: "example.com",
    url: "https://example.com/",
    localStartPage: false,
    history: ["data:text/html;base64,PGh0bWw+PC9odG1sPg==", "https://example.com/"],
    historyIndex: 1
  };

  const result = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(result.isStartPage, true);
  assert.equal(result.url, "data:text/html;base64,PGh0bWw+PC9odG1sPg==");
  assert.equal(tab.historyIndex, 0);
  assert.equal(tab.localStartPage, true);
  assert.equal(tab.isNewTab, true);
  assert.equal(tab.url, "");
  assert.equal(tab.title, "New Tab");
  assert.equal(NavigationUi.getTabHistoryState(tab).canGoForward, true);
});

test("Forward from the data: New Tab entry returns the next URL for direct frame.go navigation", () => {
  const tab = {
    id: 1,
    title: "New Tab",
    url: "",
    localStartPage: true,
    history: ["data:text/html;base64,PGh0bWw+PC9odG1sPg==", "https://example.com/en/g/item"],
    historyIndex: 0
  };

  const result = NavigationUi.moveTabHistory(tab, "forward");
  assert.equal(result.isStartPage, false);
  assert.equal(result.url, "https://example.com/en/g/item");
  assert.equal(tab.historyIndex, 1);
  assert.equal(tab.localStartPage, false);
  assert.equal(tab.url, "https://example.com/en/g/item");
  assert.equal(tab.title, "example.com");
  assert.equal(NavigationUi.getTabHistoryState(tab).canGoBack, true);
  assert.equal(NavigationUi.getTabHistoryState(tab).canGoForward, false);
});

const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";

test("new tabs begin with a data: entry and new navigation truncates forward history", () => {
  const tab = {};
  NavigationUi.initializeTabHistory(tab);
  assert.deepEqual(tab.history, ["data:"]);
  assert.equal(tab.historyIndex, 0);
  NavigationUi.recordUserNavigation(tab, "https://example.com/one");
  NavigationUi.recordUserNavigation(tab, "https://example.com/two");
  NavigationUi.moveTabHistory(tab, "back");
  NavigationUi.recordUserNavigation(tab, "https://example.com/three");
  assert.deepEqual(tab.history, ["data:", "https://example.com/one", "https://example.com/three"]);
  assert.equal(tab.historyIndex, 2);
});

test("an explicit address-bar or New Tab search submission creates one entry", () => {
  const tab = { history: [startPageUrl], historyIndex: 0 };
  assert.equal(NavigationUi.recordUserNavigation(tab, "https://www.google.com/search?q=hi"), true);
  assert.deepEqual(tab.history, [startPageUrl, "https://www.google.com/search?q=hi"]);
  assert.equal(tab.historyIndex, 1);
});

test("multi-hop server and client redirects replace one selected history entry", () => {
  const search = "https://www.google.com/search?q=hi";
  const interstitial = "https://www.google.com/sorry/index?continue=search";
  const destination = "https://example.com/final";
  const tab = { history: [startPageUrl], historyIndex: 0 };

  NavigationUi.recordUserNavigation(tab, search);
  assert.equal(NavigationUi.recordFrameNavigation(tab, interstitial), true);
  assert.deepEqual(tab.history, [startPageUrl, interstitial]);
  assert.equal(NavigationUi.recordFrameNavigation(tab, destination), true);
  assert.deepEqual(tab.history, [startPageUrl, destination]);
  assert.equal(tab.historyIndex, 1);

  const back = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(back.isStartPage, true);
  assert.deepEqual(tab.history, [startPageUrl, destination]);
});

test("trusted input in top-level and child frames allows the next location navigation to push", () => {
  const tab = { history: [startPageUrl], historyIndex: 0, userNavigationPending: false };
  const makeWindow = () => {
    const listeners = new Map();
    return {
      listeners,
      addEventListener(type, listener, options) {
        listeners.set(type, { listener, options });
      }
    };
  };
  const topWindow = makeWindow();
  const childWindow = makeWindow();
  assert.equal(NavigationUi.installFrameInteractionListeners(topWindow, tab), true);
  assert.equal(NavigationUi.installFrameInteractionListeners(childWindow, tab), true);

  for (const frameWindow of [topWindow, childWindow]) {
    for (const type of ["pointerdown", "keydown", "click", "submit"]) {
      const registration = frameWindow.listeners.get(type);
      assert.deepEqual(registration.options, { capture: true, passive: true });
      registration.listener({ isTrusted: false, key: "Enter", button: 0 });
      assert.equal(tab.userNavigationPending, false);
      registration.listener({
        isTrusted: true,
        key: "Enter",
        button: 0,
        target: { tagName: "INPUT", getAttribute: name => name === "type" ? "search" : null }
      });
      assert.equal(tab.userNavigationPending, true);
      NavigationUi.clearTabUserNavigation(tab);
    }
  }

  NavigationUi.recordUserNavigation(tab, "https://example.com/first");
  NavigationUi.markTabUserInteraction(tab, { kind: "link" });
  assert.equal(NavigationUi.recordFrameNavigation(tab, "https://example.com/second"), true);
  assert.deepEqual(tab.history, [
    startPageUrl,
    "https://example.com/first",
    "https://example.com/second"
  ]);
  assert.equal(tab.userNavigationPending, false);
});

test("New Tab -> Search -> click Images -> Back twice -> Forward twice preserves all three entries", () => {
  const searchUrl = "https://www.google.com/search?q=hi";
  const imagesUrl = "https://www.google.com/search?q=hi&udm=2";
  const fragmentUrl = "https://www.google.com/search?q=hi#images";
  const tab = {
    id: 50,
    history: ["data:"],
    historyIndex: 0,
    userNavigationPending: false,
    url: ""
  };
  const listeners = new Map();
  const anchor = {
    tagName: "A",
    getAttribute(name) {
      if (name === "href") return imagesUrl;
      return null;
    }
  };
  const frameWindow = {
    location: { href: searchUrl },
    addEventListener(type, listener, options) {
      listeners.set(type, { listener, options });
    }
  };

  // New Tab search is an explicit address-bar/New Tab submission.
  assert.equal(NavigationUi.recordUserNavigation(tab, searchUrl), true);
  assert.deepEqual(tab.history, ["data:", searchUrl]);
  assert.equal(tab.historyIndex, 1);

  // Clicking Images marks the tab before any page-side handlers run.
  assert.equal(NavigationUi.installFrameInteractionListeners(frameWindow, tab), true);
  const clickListener = listeners.get("click");
  assert.deepEqual(clickListener.options, { capture: true, passive: true });
  clickListener.listener({
    isTrusted: true,
    target: anchor,
    composedPath: () => [anchor]
  });
  assert.equal(tab.userNavigationPending, true);

  // Old-URL callbacks, telemetry replaceState, and an interim fragment must
  // not consume the click before the actual Images destination is reported.
  assert.equal(NavigationUi.recordFrameNavigation(tab, searchUrl), false);
  assert.equal(tab.userNavigationPending, true);
  assert.equal(NavigationUi.recordTabHistory(tab, searchUrl, "replace"), true);
  assert.equal(tab.userNavigationPending, true);
  assert.equal(NavigationUi.recordTabHistory(tab, searchUrl + "&sca_esv=123", "replace"), false);
  assert.equal(tab.userNavigationPending, true);
  assert.equal(NavigationUi.recordTabHistory(tab, fragmentUrl, "replace"), false);
  assert.equal(tab.userNavigationPending, true);
  assert.equal(NavigationUi.syncTabHistory(tab, searchUrl), true);
  assert.equal(tab.userNavigationPending, true);

  // The clicked Images destination is a distinct URL, even though Google
  // keeps the same origin and pathname. It gets its own stack entry.
  assert.equal(NavigationUi.recordFrameNavigation(tab, imagesUrl), true);
  assert.deepEqual(tab.history, ["data:", searchUrl, imagesUrl]);
  assert.equal(tab.historyIndex, 2);
  assert.equal(tab.userNavigationPending, false);

  const backToSearch = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(backToSearch.url, searchUrl);
  assert.equal(tab.historyIndex, 1);
  const backToNewTab = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(backToNewTab.isStartPage, true);
  assert.equal(tab.historyIndex, 0);

  const forwardToSearch = NavigationUi.moveTabHistory(tab, "forward");
  assert.equal(forwardToSearch.url, searchUrl);
  assert.equal(tab.historyIndex, 1);
  const forwardToImages = NavigationUi.moveTabHistory(tab, "forward");
  assert.equal(forwardToImages.url, imagesUrl);
  assert.equal(tab.historyIndex, 2);

  assert.deepEqual(tab.history, ["data:", searchUrl, imagesUrl]);
  assert.equal(NavigationUi.getTabHistoryState(tab).canGoBack, true);
  assert.equal(NavigationUi.getTabHistoryState(tab).canGoForward, false);
});

test("non-navigation gestures expire and cannot make a later background redirect push", () => {
  const base = "https://example.com/page";
  const redirected = "https://example.com/background-refresh";
  const tab = { history: [startPageUrl, base], historyIndex: 1 };
  const listeners = new Map();
  const frameWindow = {
    addEventListener(type, listener) { listeners.set(type, listener); }
  };

  NavigationUi.installFrameInteractionListeners(frameWindow, tab);
  listeners.get("keydown")({ isTrusted: true, key: "ArrowDown" });
  assert.equal(tab.userNavigationPending, undefined);
  listeners.get("keydown")({ isTrusted: true, key: "h" });
  assert.equal(tab.userNavigationPending, undefined);

  listeners.get("pointerdown")({ isTrusted: true, button: 0, target: { tagName: "DIV" } });
  listeners.get("click")({ isTrusted: true, target: { tagName: "DIV" } });
  assert.equal(NavigationUi.isUserNavigationPending(tab, Date.now()), true);
  assert.equal(NavigationUi.isUserNavigationPending(
    tab,
    Date.now() + NavigationUi.USER_NAVIGATION_INTENT_TTL_MS + 1
  ), false);
  assert.equal(tab.userNavigationPending, false);

  NavigationUi.markTabUserInteraction(tab, { kind: "link", now: 100 });
  assert.equal(NavigationUi.recordFrameNavigation(tab, redirected, 10_100), true);
  assert.deepEqual(tab.history, [startPageUrl, redirected]);
  assert.equal(tab.historyIndex, 1);
  assert.equal(tab.userNavigationPending, false);
});

test("Enter and submit events push changed search parameters when pages use replaceState", () => {
  const first = "https://duckduckgo.com/?q=first";
  const second = "https://duckduckgo.com/?q=second";
  const third = "https://duckduckgo.com/?q=third";
  const tab = { history: [startPageUrl, first], historyIndex: 1 };
  const listeners = new Map();
  const form = { tagName: "FORM", getAttribute: () => null };
  const input = { tagName: "INPUT", getAttribute: name => name === "type" ? "search" : null, parentNode: form };
  const button = { tagName: "BUTTON", getAttribute: name => name === "type" ? "submit" : null, parentNode: form };
  const frameWindow = { addEventListener(type, listener) { listeners.set(type, listener); } };
  NavigationUi.installFrameInteractionListeners(frameWindow, tab);

  listeners.get("keydown")({
    isTrusted: true, key: "Enter", target: input,
    composedPath: () => [input, form]
  });
  assert.equal(tab.userNavigationPendingKind, "enter");
  assert.equal(NavigationUi.recordTabHistory(tab, second, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, first, second]);

  listeners.get("click")({
    isTrusted: true, target: button,
    composedPath: () => [button, form]
  });
  listeners.get("submit")({
    isTrusted: true, target: form, submitter: button,
    composedPath: () => [form]
  });
  assert.equal(tab.userNavigationPendingKind, "submit");
  assert.equal(NavigationUi.recordTabHistory(tab, third, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, first, second, third]);
  assert.equal(tab.historyIndex, 3);
});

test("target blank links and window.open clear the original tab's pending gesture", () => {
  const current = "https://example.com/current";
  const background = "https://example.com/background-redirect";
  const tab = { history: [startPageUrl, current], historyIndex: 1 };
  const listeners = new Map();
  const blankLink = {
    tagName: "A",
    getAttribute(name) {
      if (name === "target") return "_blank";
      if (name === "href") return "https://other.example/";
      return null;
    }
  };
  const button = { tagName: "BUTTON", getAttribute: name => name === "type" ? "button" : null };
  const frameWindow = {
    addEventListener(type, listener) { listeners.set(type, listener); },
    open() { return "opened"; }
  };
  NavigationUi.installFrameInteractionListeners(frameWindow, tab);

  listeners.get("pointerdown")({
    isTrusted: true, button: 0, target: blankLink,
    composedPath: () => [blankLink]
  });
  listeners.get("click")({
    isTrusted: true, target: blankLink,
    composedPath: () => [blankLink]
  });
  assert.equal(tab.userNavigationPending, false);

  listeners.get("click")({
    isTrusted: true, target: button, composedPath: () => [button]
  });
  assert.equal(tab.userNavigationPending, true);
  assert.equal(frameWindow.open("https://other.example/"), "opened");
  assert.equal(tab.userNavigationPending, false);

  assert.equal(NavigationUi.recordFrameNavigation(tab, background), true);
  assert.deepEqual(tab.history, [startPageUrl, background]);
});

test("forms targeting a new context clear source-tab navigation intent", () => {
  const tab = { history: [startPageUrl, "https://example.com/form"], historyIndex: 1 };
  const listeners = new Map();
  const form = { tagName: "FORM", getAttribute: name => name === "target" ? "_blank" : null };
  const input = { tagName: "INPUT", getAttribute: name => name === "type" ? "submit" : null };
  const frameWindow = { addEventListener(type, listener) { listeners.set(type, listener); } };
  NavigationUi.installFrameInteractionListeners(frameWindow, tab);

  listeners.get("submit")({
    isTrusted: true, target: form, submitter: input, composedPath: () => [form]
  });
  assert.equal(tab.userNavigationPending, false);
});

test("Back followed by a new clicked link truncates the old forward entry", () => {
  const pageA = "https://example.com/a";
  const pageB = "https://example.com/b";
  const pageC = "https://example.com/c";
  const tab = { history: [startPageUrl, pageA, pageB], historyIndex: 2 };

  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, pageA);
  NavigationUi.markTabUserInteraction(tab, { kind: "link" });
  assert.equal(NavigationUi.recordFrameNavigation(tab, pageC), true);
  assert.deepEqual(tab.history, [startPageUrl, pageA, pageC]);
  assert.equal(tab.historyIndex, 2);
});

test("a clicked link to an existing forward URL creates a new visit and truncates that branch", () => {
  const pageA = "https://example.com/a";
  const pageB = "https://example.com/b";
  const oldForward = "https://example.com/old-forward";
  const tab = { history: [startPageUrl, pageA, pageB, oldForward], historyIndex: 1 };

  NavigationUi.markTabUserInteraction(tab, { kind: "link" });
  assert.equal(NavigationUi.syncTabHistory(tab, pageB), true);
  assert.deepEqual(tab.history, [startPageUrl, pageA, pageB]);
  assert.equal(tab.historyIndex, 2);
  assert.equal(tab.userNavigationPending, false);
});

test("pushState followed by popstate updates index and address bar without duplicate entries", () => {
  const home = "https://poki.com/";
  const route = "https://poki.com/en/g/level-devil";
  const tab = { id: 91, history: [startPageUrl, home], historyIndex: 1 };
  const addressBar = { value: route };
  const dispatch = url => NavigationUi.recordTabHistory(
    tab, url, tab.historyMutationMode || "push"
  );
  const history = {
    pushState(_state, _title, url) { dispatch(url); },
    replaceState(_state, _title, url) { dispatch(url); }
  };

  NavigationUi.installHistoryMutationTracking(history, tab);
  history.pushState(null, "", route);
  assert.deepEqual(tab.history, [startPageUrl, home, route]);
  assert.equal(tab.historyIndex, 2);

  assert.equal(NavigationUi.syncTabHistory(tab, home), true);
  NavigationUi.syncTabUrl(tab, tab.url, tab.id, addressBar, {});
  assert.deepEqual(tab.history, [startPageUrl, home, route]);
  assert.equal(tab.historyIndex, 1);
  assert.equal(addressBar.value, home);

  assert.equal(NavigationUi.syncTabHistory(tab, route), true);
  NavigationUi.syncTabUrl(tab, tab.url, tab.id, addressBar, {});
  assert.deepEqual(tab.history, [startPageUrl, home, route]);
  assert.equal(tab.historyIndex, 2);
  assert.equal(addressBar.value, route);
});

test("automatic location changes replace the current entry without an interaction", () => {
  const tab = {
    history: [startPageUrl, "https://example.com/start"],
    historyIndex: 1
  };
  assert.equal(NavigationUi.recordFrameNavigation(tab, "https://example.com/final"), true);
  assert.deepEqual(tab.history, [startPageUrl, "https://example.com/final"]);
  assert.equal(tab.historyIndex, 1);
});

test("automatic redirects after clicking Images replace only the newly pushed Images slot", () => {
  const searchUrl = "https://www.google.com/search?q=hi";
  const imagesUrl = "https://www.google.com/search?q=hi&udm=2";
  const redirectedUrl = "https://www.google.com/sorry/index?continue=images";
  const tab = { history: ["data:"], historyIndex: 0 };

  NavigationUi.recordUserNavigation(tab, searchUrl);
  NavigationUi.markTabUserInteraction(tab, { kind: "link" });
  assert.equal(NavigationUi.recordFrameNavigation(tab, imagesUrl), true);
  assert.deepEqual(tab.history, ["data:", searchUrl, imagesUrl]);
  assert.equal(tab.historyIndex, 2);

  assert.equal(NavigationUi.recordFrameNavigation(tab, redirectedUrl), true);
  assert.deepEqual(tab.history, ["data:", searchUrl, redirectedUrl]);
  assert.equal(tab.historyIndex, 2);
});

test("a user-initiated location change pushes once and subsequent redirects replace", () => {
  const tab = {
    history: [startPageUrl, "https://example.com/current"],
    historyIndex: 1
  };
  NavigationUi.markTabUserInteraction(tab, { kind: "link" });
  assert.equal(NavigationUi.recordFrameNavigation(tab, "https://example.com/next"), true);
  assert.deepEqual(tab.history, [
    startPageUrl,
    "https://example.com/current",
    "https://example.com/next"
  ]);
  assert.equal(NavigationUi.recordFrameNavigation(tab, "https://example.com/next-final"), true);
  assert.deepEqual(tab.history, [
    startPageUrl,
    "https://example.com/current",
    "https://example.com/next-final"
  ]);
  assert.equal(tab.historyIndex, 2);
});

test("redirects during Back and Forward replace the selected slot and preserve forward entries", () => {
  const a = "https://example.com/a";
  const b = "https://example.com/b";
  const c = "https://example.com/c";
  const tab = { history: [startPageUrl, a, b, c], historyIndex: 2 };

  const back = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(back.url, a);
  assert.equal(NavigationUi.recordFrameNavigation(tab, "https://example.com/a-final"), true);
  assert.deepEqual(tab.history, [startPageUrl, "https://example.com/a-final", b, c]);
  assert.equal(tab.historyIndex, 1);

  const forward = NavigationUi.moveTabHistory(tab, "forward");
  assert.equal(forward.url, b);
  assert.equal(NavigationUi.recordFrameNavigation(tab, "https://example.com/b-final"), true);
  assert.deepEqual(tab.history, [startPageUrl, "https://example.com/a-final", "https://example.com/b-final", c]);
  assert.equal(tab.historyIndex, 2);
});

test("same-origin same-path replaceState query and hash mutations are ignored", () => {
  const base = "https://www.google.com/search?q=hi";
  const tracked = "https://www.google.com/search?q=hi&sca_esv=123&ved=456";
  const hash = "https://www.google.com/search?q=hi#results";
  const tab = { history: [startPageUrl, base], historyIndex: 1, url: base };

  assert.equal(NavigationUi.recordTabHistory(tab, tracked, "replace"), false);
  assert.equal(NavigationUi.recordTabHistory(tab, hash, "replace"), false);
  assert.deepEqual(tab.history, [startPageUrl, base]);
  assert.equal(tab.url, base);
});

test("ignored tracking replaceState leaves the visible address bar unchanged", () => {
  const base = "https://www.google.com/search?q=hi";
  const tracked = "https://www.google.com/search?q=hi&sca_esv=123&ved=456";
  const tab = { id: 1, history: [startPageUrl, base], historyIndex: 1, url: base };
  const addressBar = { value: base };

  const shouldUpdate = NavigationUi.recordTabHistory(tab, tracked, "replace");
  if (shouldUpdate) {
    NavigationUi.syncTabUrl(tab, tab.url, 1, addressBar, {});
  }
  assert.equal(shouldUpdate, false);
  assert.equal(tab.url, base);
  assert.equal(addressBar.value, base);
});

test("replaceState to a new path updates the current entry without pushing", () => {
  const base = "https://poki.com/";
  const route = "https://poki.com/en/g/level-devil";
  const forward = "https://example.com/forward";
  const tab = { history: [startPageUrl, base, forward], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, route, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, route, forward]);
  assert.equal(tab.historyIndex, 1);
});

test("pushState to a new SPA route creates a history entry", () => {
  const home = "https://poki.com/";
  const route = "https://poki.com/en/g/level-devil";
  const tab = { history: [startPageUrl, home], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, route, "push"), true);
  assert.deepEqual(tab.history, [startPageUrl, home, route]);
  assert.equal(tab.historyIndex, 2);
});

test("pushState query routes are treated as explicit route entries", () => {
  const base = "https://example.com/search";
  const route = "https://example.com/search?tab=images";
  const tab = { history: [startPageUrl, base], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, route, "push"), true);
  assert.deepEqual(tab.history, [startPageUrl, base, route]);
});

test("popstate selects a known entry and replaces unknown URLs without adding a step", () => {
  const a = "https://example.com/a";
  const b = "https://example.com/b";
  const c = "https://example.com/c";
  const tab = { history: [startPageUrl, a, b], historyIndex: 2 };

  assert.equal(NavigationUi.syncTabHistory(tab, a), true);
  assert.equal(tab.historyIndex, 1);
  assert.equal(NavigationUi.syncTabHistory(tab, c), true);
  assert.deepEqual(tab.history, [startPageUrl, c, b]);
  assert.equal(tab.historyIndex, 1);
});

test("same-path query-only location tweaks without input do not change URL or history", () => {
  const base = "https://www.google.com/search?q=hi";
  const tracked = "https://www.google.com/search?q=hi&sca_esv=123&ved=456";
  const tab = { history: [startPageUrl, base], historyIndex: 1, url: base };

  assert.equal(NavigationUi.recordFrameNavigation(tab, tracked), false);
  assert.deepEqual(tab.history, [startPageUrl, base]);
  assert.equal(tab.url, base);
});

test("a clicked same-path query navigation is preserved as a real user navigation", () => {
  const base = "https://example.com/search?q=one";
  const next = "https://example.com/search?q=two";
  const tab = { history: [startPageUrl, base], historyIndex: 1 };

  NavigationUi.markTabUserInteraction(tab, { kind: "link" });
  assert.equal(NavigationUi.recordFrameNavigation(tab, next), true);
  assert.deepEqual(tab.history, [startPageUrl, base, next]);
});

test("clicked same-document anchor links push and Back returns to the page top", () => {
  const base = "https://example.com/articles";
  const hash = "https://example.com/articles#section";
  const tab = { history: [startPageUrl, base], historyIndex: 1 };
  const listeners = new Map();
  const anchor = {
    tagName: "A",
    getAttribute(name) {
      if (name === "href") return "#section";
      return null;
    }
  };
  const frameWindow = {
    location: { href: base },
    addEventListener(type, listener, options) {
      listeners.set(type, { listener, options });
    }
  };

  NavigationUi.installFrameInteractionListeners(frameWindow, tab);
  listeners.get("click").listener({
    isTrusted: true,
    target: anchor,
    composedPath: () => [anchor]
  });
  assert.equal(tab.userNavigationPendingKind, "anchor");
  assert.equal(NavigationUi.recordFrameNavigation(tab, hash), true);
  assert.deepEqual(tab.history, [startPageUrl, base, hash]);
  const back = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(back.url, base);
  const forward = NavigationUi.moveTabHistory(tab, "forward");
  assert.equal(forward.url, hash);
});

test("History wrappers distinguish pushState from replaceState", () => {
  const current = "https://example.com/current";
  const forward = "https://example.com/forward";
  const replaced = "https://example.com/current?tracking=1";
  const pushed = "https://example.com/next";
  const tab = {
    history: [startPageUrl, current, forward],
    historyIndex: 1
  };
  const dispatch = url => NavigationUi.recordTabHistory(
    tab,
    url,
    tab.historyMutationMode || "push"
  );
  const history = {
    pushState(_state, _title, url) { dispatch(url); },
    replaceState(_state, _title, url) { dispatch(url); }
  };

  assert.equal(NavigationUi.installHistoryMutationTracking(history, tab), true);
  history.replaceState(null, "", replaced);
  assert.deepEqual(tab.history, [startPageUrl, current, forward]);
  assert.equal(tab.historyIndex, 1);

  history.pushState(null, "", pushed);
  assert.deepEqual(tab.history, [startPageUrl, current, pushed]);
  assert.equal(tab.historyIndex, 2);
});

test("late URL callbacks cannot move the selected history index away from New Tab", () => {
  const search = "https://www.google.com/search?q=hi";
  const tab = {
    localStartPage: true,
    history: [startPageUrl, search],
    historyIndex: 1
  };
  NavigationUi.moveTabHistory(tab, "back");
  assert.equal(NavigationUi.shouldIgnoreFrameUrlUpdate(tab, search), true);
  assert.equal(tab.historyIndex, 0);
  assert.equal(tab.localStartPage, true);
  assert.equal(NavigationUi.getTabHistoryState(tab).canGoForward, true);
});


test("address normalization resolves searches and bare domains before URL validation", () => {
  assert.deepEqual(NavigationUi.normalizeAddressInput("poki.com"), {
    valid: true, url: "https://poki.com/"
  });
  assert.equal(NavigationUi.normalizeAddressInput("hello world").url,
    "https://www.google.com/search?q=hello%20world");
  assert.equal(NavigationUi.normalizeAddressInput("hello", "https://search.brave.com/search?q=").url,
    "https://search.brave.com/search?q=hello");
  assert.equal(NavigationUi.normalizeAddressInput("https://[invalid").valid, false);
  assert.equal(NavigationUi.normalizeAddressInput("javascript:alert(1)").valid, false);
});

test("rapid reload clicks are debounced until the current reload finishes", () => {
  const tab = {};
  assert.equal(NavigationUi.beginTabReload(tab, 1000), true);
  assert.equal(NavigationUi.beginTabReload(tab, 1100), false);
  assert.equal(NavigationUi.finishTabReload(tab), true);
  assert.equal(NavigationUi.beginTabReload(tab, 1500), false, "the post-load debounce remains active");
  assert.equal(NavigationUi.beginTabReload(tab, 2000), true);
  assert.equal(NavigationUi.finishTabReload(tab), true);
});

test("invalid local navigation entries truncate the forward history branch", () => {
  const tab = {
    history: ["https://a.example/", "https://b.example/", "https://c.example/"],
    historyIndex: 1
  };
  const dataUrl = "data:text/html,invalid";
  assert.equal(NavigationUi.recordLocalNavigation(tab, dataUrl), true);
  assert.deepEqual(tab.history, ["https://a.example/", "https://b.example/", dataUrl]);
  assert.equal(tab.historyIndex, 2);
  assert.equal(tab.localStartPage, true);
});


test("trusted SPA mode-switch gesture promotes same-path replaceState to a history push and address-bar update", () => {
  const base = "https://www.google.com/search?q=hi&hl=en";
  const aiMode = "https://www.google.com/search?q=hi&hl=en&udm=50";
  const tab = { id: 9, url: base, history: [startPageUrl, base], historyIndex: 1 };
  const listeners = new Map();
  const aiModeButton = {
    tagName: "BUTTON",
    getAttribute(name) { return name === "type" ? "button" : null; }
  };
  const frameWindow = {
    location: { href: base },
    document: { querySelector: () => null },
    addEventListener(type, listener) { listeners.set(type, listener); }
  };

  assert.equal(NavigationUi.installFrameInteractionListeners(frameWindow, tab), true);
  listeners.get("click")({
    isTrusted: true,
    target: aiModeButton,
    composedPath: () => [aiModeButton]
  });
  assert.equal(tab.userNavigationPending, true);
  assert.equal(tab.userNavigationPendingKind, "control");

  assert.equal(NavigationUi.recordTabHistory(tab, aiMode, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, base, aiMode]);
  assert.equal(tab.historyIndex, 2);
  assert.equal(tab.url, aiMode);

  const addressBar = { value: base };
  assert.equal(NavigationUi.syncTabUrl(tab, tab.url, tab.id, addressBar, {}), true);
  assert.equal(addressBar.value, aiMode);
});

test("background same-path replaceState tracking parameters remain ignored without a user gesture", () => {
  const base = "https://www.google.com/search?q=hi&hl=en";
  const tracking = base + "&sca_esv=123&sxsrf=456&ved=789&ei=abc&utm_source=test";
  const tab = { history: [startPageUrl, base], historyIndex: 1, url: base };
  const history = {
    replaceState(_state, _title, url) {
      NavigationUi.recordTabHistory(tab, url, tab.historyMutationMode || "push");
    },
    pushState(_state, _title, url) {
      NavigationUi.recordTabHistory(tab, url, tab.historyMutationMode || "push");
    }
  };

  assert.equal(NavigationUi.installHistoryMutationTracking(history, tab), true);
  history.replaceState(null, "", tracking);
  assert.deepEqual(tab.history, [startPageUrl, base]);
  assert.equal(tab.url, base);
  assert.equal(tab.userNavigationPending, undefined);
});


test("trusted custom SPA tab gesture promotes same-path replaceState even without button or link semantics", () => {
  const base = "https://www.google.com/search?q=hi&hl=en";
  const mode = "https://www.google.com/search?q=hi&hl=en&udm=50";
  const tab = { history: [startPageUrl, base], historyIndex: 1, url: base };
  const listeners = new Map();
  const customTab = {
    tagName: "DIV",
    getAttribute(name) { return name === "role" ? "tab" : null; }
  };
  const frameWindow = {
    location: { href: base },
    document: { querySelector: () => null },
    addEventListener(type, listener) { listeners.set(type, listener); }
  };

  NavigationUi.installFrameInteractionListeners(frameWindow, tab);
  listeners.get("click")({
    isTrusted: true,
    target: customTab,
    composedPath: () => [customTab]
  });
  assert.equal(tab.userNavigationPending, true);
  assert.equal(tab.userNavigationPendingKind, "interaction");

  assert.equal(NavigationUi.recordTabHistory(tab, mode, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, base, mode]);
  assert.equal(tab.url, mode);
});


test("Google All, Images, and Videos result modes each get a Back/Forward history entry", () => {
  const all = "https://www.google.com/search?q=hi&hl=en";
  const images = "https://www.google.com/search?q=hi&hl=en&udm=2";
  const videos = "https://www.google.com/search?q=hi&hl=en&udm=7";
  const tab = { history: [startPageUrl, all], historyIndex: 1, url: all };

  // Google may update result-mode URLs with replaceState instead of a
  // conventional link navigation. The visible filter change is still a visit.
  assert.equal(NavigationUi.recordTabHistory(tab, images, "replace"), true);
  const imagesWithTracking = "https://www.google.com/search?q=hi&hl=en&udm=2&sca_esv=123&ved=456";
  assert.equal(NavigationUi.recordTabHistory(tab, imagesWithTracking, "replace"), false);
  assert.equal(NavigationUi.recordTabHistory(tab, videos, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, all, images, videos]);
  assert.equal(tab.historyIndex, 3);

  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, images);
  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, all);
  assert.equal(NavigationUi.moveTabHistory(tab, "forward").url, images);
  assert.equal(NavigationUi.moveTabHistory(tab, "forward").url, videos);
  assert.deepEqual(tab.history, [startPageUrl, all, images, videos]);
});

test("Google legacy tbm filter switches are also distinct result-mode visits", () => {
  const all = "https://www.google.com/search?q=hi&hl=en";
  const images = "https://www.google.com/search?q=hi&hl=en&tbm=isch";
  const videos = "https://www.google.com/search?q=hi&hl=en&tbm=vid";
  const tab = { history: [startPageUrl, all], historyIndex: 1, url: all };

  assert.equal(NavigationUi.recordTabHistory(tab, images, "replace"), true);
  assert.equal(NavigationUi.recordTabHistory(tab, videos, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, all, images, videos]);
  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, images);
});

test("Google search query changes are not mistaken for result-mode switches", () => {
  const first = "https://www.google.com/search?q=hi&hl=en";
  const second = "https://www.google.com/search?q=hello&hl=en";
  const tab = { history: [startPageUrl, first], historyIndex: 1, url: first };

  assert.equal(NavigationUi.recordTabHistory(tab, second, "replace"), false);
  assert.deepEqual(tab.history, [startPageUrl, first]);
});


test("Google mode URLs that omit q retain the search term across All, Images, Videos, and AI Mode", () => {
  const all = "https://www.google.com/search?q=hi&hl=en";
  const images = "https://www.google.com/search?hl=en&udm=2";
  const videos = "https://www.google.com/search?hl=en&udm=vids";
  const ai = "https://www.google.com/search?hl=en&udm=50";
  const tab = { history: [startPageUrl, all], historyIndex: 1, url: all };

  assert.equal(NavigationUi.recordTabHistory(tab, images, "replace"), true);
  assert.equal(tab.history[2], "https://www.google.com/search?hl=en&udm=2&q=hi");
  assert.equal(NavigationUi.recordTabHistory(tab, videos, "replace"), true);
  assert.equal(tab.history[3], "https://www.google.com/search?hl=en&udm=vids&q=hi");
  assert.equal(NavigationUi.recordTabHistory(tab, ai, "replace"), true);
  assert.equal(tab.history[4], "https://www.google.com/search?hl=en&udm=50&q=hi");

  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, tab.history[3]);
  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, tab.history[2]);
  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, all);
  assert.equal(NavigationUi.moveTabHistory(tab, "forward").url, tab.history[2]);
  assert.equal(NavigationUi.moveTabHistory(tab, "forward").url, tab.history[3]);
  assert.equal(NavigationUi.moveTabHistory(tab, "forward").url, tab.history[4]);
});

test("Google numeric and named aliases for the same mode do not create duplicate entries", () => {
  const numeric = "https://www.google.com/search?q=hi&udm=7";
  const named = "https://www.google.com/search?q=hi&udm=vids";
  const tab = { history: [startPageUrl, numeric], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, named, "replace"), false);
  assert.deepEqual(tab.history, [startPageUrl, numeric]);
});

test("Google mode switch preserves tracking parameters but does not record tracking-only updates", () => {
  const all = "https://www.google.com/search?q=hi";
  const images = "https://www.google.com/search?q=hi&udm=2&sca_esv=123&ved=456";
  const trackedImages = images + "&ei=abc&utm_source=test";
  const tab = { history: [startPageUrl, all], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, images, "replace"), true);
  assert.equal(NavigationUi.recordTabHistory(tab, trackedImages, "replace"), false);
  assert.equal(tab.history.length, 3);
});

test("Google filter transition with a different query is not merged into the previous search", () => {
  const all = "https://www.google.com/search?q=hi";
  const otherQuery = "https://www.google.com/search?q=hello&udm=2";
  const tab = { history: [startPageUrl, all], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, otherQuery, "replace"), false);
  assert.deepEqual(tab.history, [startPageUrl, all]);
});

test("Bing web, image, and video result paths are separate history entries", () => {
  const web = "https://www.bing.com/search?q=hi";
  const images = "https://www.bing.com/images/search?q=hi";
  const videos = "https://www.bing.com/videos/search?q=hi";
  const tab = { history: [startPageUrl, web], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, images, "replace"), true);
  assert.equal(NavigationUi.recordTabHistory(tab, videos, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, web, images, videos]);
  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, images);
  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, web);
});

test("DuckDuckGo ia/iax vertical changes create separate entries", () => {
  const web = "https://duckduckgo.com/?q=hi";
  const images = "https://duckduckgo.com/?q=hi&ia=images&iax=images";
  const videos = "https://duckduckgo.com/?q=hi&ia=videos&iax=videos";
  const tab = { history: [startPageUrl, web], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, images, "replace"), true);
  assert.equal(NavigationUi.recordTabHistory(tab, videos, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, web, images, videos]);
  assert.equal(NavigationUi.moveTabHistory(tab, "back").url, images);
});

test("Brave and Ecosia vertical paths are distinct result-mode visits", () => {
  const cases = [
    {
      web: "https://search.brave.com/search?q=hi",
      images: "https://search.brave.com/images?q=hi",
      videos: "https://search.brave.com/videos?q=hi"
    },
    {
      web: "https://www.ecosia.org/search?q=hi",
      images: "https://www.ecosia.org/images?q=hi",
      videos: "https://www.ecosia.org/videos?q=hi"
    }
  ];

  for (const urls of cases) {
    const tab = { history: [startPageUrl, urls.web], historyIndex: 1 };
    assert.equal(NavigationUi.recordTabHistory(tab, urls.images, "replace"), true);
    assert.equal(NavigationUi.recordTabHistory(tab, urls.videos, "replace"), true);
    assert.deepEqual(tab.history, [startPageUrl, urls.web, urls.images, urls.videos]);
    assert.equal(NavigationUi.moveTabHistory(tab, "back").url, urls.images);
  }
});

test("Yahoo image and video subdomains create separate entries", () => {
  const web = "https://search.yahoo.com/search?p=hi";
  const images = "https://images.search.yahoo.com/search/images?p=hi";
  const videos = "https://video.search.yahoo.com/search/video?p=hi";
  const tab = { history: [startPageUrl, web], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, images, "replace"), true);
  assert.equal(NavigationUi.recordTabHistory(tab, videos, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, web, images, videos]);
});

test("Qwant t parameter vertical changes create separate entries", () => {
  const web = "https://www.qwant.com/?q=hi&t=web";
  const images = "https://www.qwant.com/?q=hi&t=images";
  const videos = "https://www.qwant.com/?q=hi&t=videos";
  const tab = { history: [startPageUrl, web], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, images, "replace"), true);
  assert.equal(NavigationUi.recordTabHistory(tab, videos, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, web, images, videos]);
});

test("unrecognized hosts and unrelated route changes are not treated as search mode switches", () => {
  const current = "https://notgoogle.com/search?q=hi";
  const destination = "https://notgoogle.com/search?q=hi&udm=2";
  const tab = { history: [startPageUrl, current], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, destination, "replace"), false);
  assert.deepEqual(tab.history, [startPageUrl, current]);
});

test("a search-mode selection after Back truncates the previous Forward branch", () => {
  const web = "https://www.bing.com/search?q=hi";
  const images = "https://www.bing.com/images/search?q=hi";
  const videos = "https://www.bing.com/videos/search?q=hi";
  const oldForward = "https://www.bing.com/news/search?q=hi";
  const tab = { history: [startPageUrl, web, images, oldForward], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, videos, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, web, videos]);
  assert.equal(tab.historyIndex, 2);
});


test("search result paths tolerate trailing slashes and regional Google domains", () => {
  const bingWeb = "https://www.bing.com/search/?q=hi";
  const bingImages = "https://www.bing.com/images/search/?q=hi";
  const tab = { history: [startPageUrl, bingWeb], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, bingImages, "replace"), true);
  assert.deepEqual(tab.history, [startPageUrl, bingWeb, bingImages]);

  const googleWeb = "https://www.google.co.uk/search?q=hi";
  const googleVideos = "https://www.google.co.uk/search?udm=vids";
  const googleTab = { history: [startPageUrl, googleWeb], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(googleTab, googleVideos, "replace"), true);
  assert.equal(googleTab.history[2], "https://www.google.co.uk/search?udm=vids&q=hi");
});

test("a result-mode URL with an explicitly empty query does not inherit an old query", () => {
  const web = "https://www.google.com/search?q=hi";
  const emptyImages = "https://www.google.com/search?q=&udm=2";
  const tab = { history: [startPageUrl, web], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, emptyImages, "replace"), false);
  assert.deepEqual(tab.history, [startPageUrl, web]);
});

test("result-mode URLs without a known prior query are not grouped", () => {
  const images = "https://www.google.com/search?udm=2";
  const videos = "https://www.google.com/search?udm=vids";
  const tab = { history: [startPageUrl, images], historyIndex: 1 };

  assert.equal(NavigationUi.recordTabHistory(tab, videos, "replace"), false);
  assert.deepEqual(tab.history, [startPageUrl, images]);
});


test("parent navigation generations invalidate callbacks from the previous document", () => {
  const docA = {};
  const docB = {};
  const tab = { history: [startPageUrl, "https://example.com/a"], historyIndex: 1 };

  const firstGeneration = NavigationUi.beginTabNavigation(tab);
  const stateA = NavigationUi.bindTabFrameDocument(tab, docA, docA, "https://example.com/a");
  assert.equal(stateA.generation, firstGeneration);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, stateA, docA), true);

  const secondGeneration = NavigationUi.beginTabNavigation(tab);
  assert.ok(secondGeneration > firstGeneration);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, stateA, docA), false);

  const stateB = NavigationUi.bindTabFrameDocument(tab, docB, docB, "https://example.com/b");
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, stateB, docB), true);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, stateA, docA), false);
});

test("a delayed init callback cannot replace the state for the current frame document", () => {
  const oldDocument = {};
  const currentDocument = {};
  const tab = { navigationGeneration: 4 };

  const currentState = NavigationUi.bindTabFrameDocument(
    tab, currentDocument, currentDocument, "https://example.com/current"
  );
  assert.ok(currentState);

  const staleState = NavigationUi.bindTabFrameDocument(
    tab, oldDocument, currentDocument, "https://example.com/old"
  );
  assert.equal(staleState, null);
  assert.equal(tab.frameDocumentState, currentState);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, currentState, currentDocument), true);
});

test("a user navigation intent preserves callbacks from its own document but rejects its delayed load event", () => {
  const doc = {};
  const tab = {};
  const state = NavigationUi.bindTabFrameDocument(tab, doc, doc, "https://example.com/start");

  const generation = NavigationUi.beginTabNavigation(tab, { preserveCurrentDocument: true });
  assert.equal(state.generation, generation);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, state, doc), true);
  assert.equal(NavigationUi.isCurrentTabFrameLoad(tab, state, doc), false);

  const nextDocument = {};
  const nextState = NavigationUi.bindTabFrameDocument(
    tab, nextDocument, nextDocument, "https://example.com/next"
  );
  assert.equal(NavigationUi.isCurrentTabFrameLoad(tab, nextState, nextDocument), true);
});

test("same-document hash Back/Forward preserves its document generation", () => {
  const base = "https://example.com/article";
  const hash = "https://example.com/article#section";
  const doc = {};
  const tab = { history: [startPageUrl, base, hash], historyIndex: 2 };
  const state = NavigationUi.bindTabFrameDocument(tab, doc, doc, hash);

  const back = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(back.url, base);
  assert.equal(back.isSameDocument, true);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, state, doc), true);
  assert.equal(NavigationUi.isCurrentTabFrameLoad(tab, state, doc), true);
});

test("rapid Forward clicks invalidate each superseded document and retain only the final Document", () => {
  const all = "https://www.google.com/search?q=hi";
  const images = "https://www.google.com/search?q=hi&udm=2";
  const videos = "https://www.google.com/search?q=hi&udm=vids";
  const ai = "https://www.google.com/search?q=hi&udm=50";
  const docs = [{}, {}, {}, {}];
  const tab = { history: [startPageUrl, all, images, videos, ai], historyIndex: 1 };
  const allState = NavigationUi.bindTabFrameDocument(tab, docs[0], docs[0], all);

  assert.equal(NavigationUi.moveTabHistory(tab, "forward").url, images);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, allState, docs[0]), false);
  const imagesState = NavigationUi.bindTabFrameDocument(tab, docs[1], docs[1], images);

  assert.equal(NavigationUi.moveTabHistory(tab, "forward").url, videos);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, imagesState, docs[1]), false);
  const videosState = NavigationUi.bindTabFrameDocument(tab, docs[2], docs[2], videos);

  assert.equal(NavigationUi.moveTabHistory(tab, "forward").url, ai);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, videosState, docs[2]), false);
  const aiState = NavigationUi.bindTabFrameDocument(tab, docs[3], docs[3], ai);

  assert.equal(tab.historyIndex, 4);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, aiState, docs[3]), true);
  assert.equal(NavigationUi.isCurrentTabFrameLoad(tab, aiState, docs[3]), true);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, allState, docs[0]), false);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, imagesState, docs[1]), false);
  assert.equal(NavigationUi.isCurrentTabFrameDocument(tab, videosState, docs[2]), false);
});

test("a stale load event from the outgoing document cannot finish a newer navigation", () => {
  const oldDocument = {};
  const newDocument = {};
  const tab = {};
  const oldState = NavigationUi.bindTabFrameDocument(
    tab, oldDocument, oldDocument, "https://example.com/old"
  );

  NavigationUi.beginTabNavigation(tab);
  assert.equal(NavigationUi.isCurrentTabFrameLoad(tab, oldState, oldDocument), false);

  const newState = NavigationUi.bindTabFrameDocument(
    tab, newDocument, newDocument, "https://example.com/new"
  );
  assert.equal(NavigationUi.isCurrentTabFrameLoad(tab, newState, newDocument), true);
  assert.equal(NavigationUi.completeTabFrameNavigation(tab, newDocument), true);
  assert.equal(tab.navigationSourceDocument, null);
  assert.equal(NavigationUi.isCurrentTabFrameLoad(tab, newState, newDocument), true);
});

test("frame interaction callback is limited to actionable same-tab intents", () => {
  const listeners = new Map();
  const tab = {};
  let navigationIntents = 0;
  const frameWindow = {
    location: { href: "https://example.com/start" },
    addEventListener(type, listener) { listeners.set(type, listener); }
  };
  const anchor = {
    tagName: "A",
    getAttribute(name) { return name === "href" ? "/next" : null; }
  };
  const blankAnchor = {
    tagName: "A",
    getAttribute(name) {
      if (name === "href") return "/new-tab";
      if (name === "target") return "_blank";
      return null;
    }
  };

  NavigationUi.installFrameInteractionListeners(frameWindow, tab, () => navigationIntents++);
  listeners.get("click")({
    isTrusted: true, target: anchor, composedPath: () => [anchor]
  });
  assert.equal(navigationIntents, 1);

  listeners.get("click")({
    isTrusted: true, target: blankAnchor, composedPath: () => [blankAnchor]
  });
  assert.equal(navigationIntents, 1);

  const nonNavigationTarget = { tagName: "DIV", getAttribute: () => null };
  listeners.get("click")({
    isTrusted: true,
    target: nonNavigationTarget,
    composedPath: () => [nonNavigationTarget]
  });
  assert.equal(navigationIntents, 1);
});

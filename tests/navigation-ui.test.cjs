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

test("new tab history starts with an explicit data: entry and truncates forward entries on new navigation", () => {
  const tab = { id: 3 };
  NavigationUi.initializeTabHistory(tab);
  assert.deepEqual(tab.history, ["data:"]);
  assert.equal(tab.historyIndex, 0);

  NavigationUi.recordTabHistory(tab, "https://example.com/one");
  NavigationUi.recordTabHistory(tab, "https://example.com/two");
  NavigationUi.moveTabHistory(tab, "back");
  // The next navigation is explicitly initiated by the user; this starts
  // a fresh history entry and resets the preceding redirect-replacement window.
  NavigationUi.recordUserNavigation(tab, "https://example.com/three");

  assert.deepEqual(tab.history, ["data:", "https://example.com/one", "https://example.com/three"]);
  assert.equal(tab.historyIndex, 2);
});

test("New Tab -> search hi -> Back ignores late Scramjet URL feedback -> Forward restores hi", () => {
  const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";
  const searchUrl = "https://www.google.com/search?q=hi";
  const tab = {
    id: 7,
    title: "New Tab",
    url: "",
    localStartPage: true,
    isNewTab: true,
    history: [startPageUrl],
    historyIndex: 0
  };

  // First navigation records exactly one remote entry after the start page.
  assert.equal(NavigationUi.recordTabHistory(tab, searchUrl, "push"), true);
  assert.deepEqual(tab.history, [startPageUrl, searchUrl]);
  assert.equal(tab.historyIndex, 1);

  // Back restores the local start page and its index.
  const back = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(back.isStartPage, true);
  assert.equal(tab.localStartPage, true);
  assert.equal(tab.url, "");
  assert.equal(tab.title, "New Tab");
  assert.equal(tab.historyIndex, 0);

  // A late urlchange from the old Scramjet page must not sync/re-record it.
  const staleUrl = "https://www.google.com/search?q=hi";
  assert.equal(NavigationUi.shouldIgnoreFrameUrlUpdate(tab, staleUrl), true);
  if (!NavigationUi.shouldIgnoreFrameUrlUpdate(tab, staleUrl)) {
    NavigationUi.syncTabHistory(tab, staleUrl);
  }
  // The data: iframe load path also remains local while this flag is set.
  assert.equal(tab.localStartPage, true);
  assert.deepEqual(tab.history, [startPageUrl, searchUrl]);
  assert.equal(tab.historyIndex, 0);
  assert.equal(NavigationUi.getTabHistoryState(tab).canGoForward, true);

  // Forward selects the original search entry, not a duplicate created by
  // the stale event, and normal remote URL callbacks are accepted again.
  const forward = NavigationUi.moveTabHistory(tab, "forward");
  assert.equal(forward.isStartPage, false);
  assert.equal(forward.url, searchUrl);
  assert.equal(tab.historyIndex, 1);
  assert.equal(tab.localStartPage, false);
  assert.equal(tab.url, searchUrl);
  assert.equal(NavigationUi.shouldIgnoreFrameUrlUpdate(tab, searchUrl), false);
  assert.equal(NavigationUi.syncTabHistory(tab, searchUrl), true);
  assert.deepEqual(tab.history, [startPageUrl, searchUrl]);
  assert.equal(tab.historyIndex, 1);
  assert.equal(NavigationUi.getTabHistoryState(tab).canGoBack, true);
  assert.equal(NavigationUi.getTabHistoryState(tab).canGoForward, false);
});

test("initial server redirect replaces the search entry so Back returns directly to New Tab", () => {
  const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";
  const searchUrl = "https://www.google.com/search?q=hi";
  const redirectUrl = "https://www.google.com/sorry/index?continue=search";

  const tab = {
    id: 8,
    title: "New Tab",
    url: "",
    localStartPage: true,
    history: [startPageUrl],
    historyIndex: 0,
    awaitingInitialLoad: false,
    pendingNavigationUrl: null
  };

  // The user's search is one navigation and occupies exactly one new slot.
  assert.equal(NavigationUi.recordTabHistory(tab, searchUrl, "push"), true);
  assert.deepEqual(tab.history, [startPageUrl, searchUrl]);
  tab.awaitingInitialLoad = true;
  tab.pendingNavigationUrl = searchUrl;

  // A redirect URLchange arrives before the first document load completes.
  // Even though the hook normally asks to push, it replaces the search slot.
  assert.equal(NavigationUi.recordTabHistory(tab, redirectUrl, "push"), true);
  assert.deepEqual(tab.history, [startPageUrl, redirectUrl]);
  assert.equal(tab.historyIndex, 1);

  // The final load also records the effective URL as a replacement, then
  // completes the pending navigation state.
  assert.equal(NavigationUi.recordTabHistory(tab, redirectUrl, "replace"), true);
  tab.awaitingInitialLoad = false;
  tab.pendingNavigationUrl = null;

  const back = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(back.isStartPage, true);
  assert.equal(back.url, startPageUrl);
  assert.equal(tab.historyIndex, 0);
  assert.equal(tab.localStartPage, true);
  assert.equal(tab.url, "");
  assert.equal(tab.title, "New Tab");
  assert.deepEqual(tab.history, [startPageUrl, redirectUrl]);
});

test("redirects during Back/Forward traversal replace the traversed history slot", () => {
  const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";
  const firstUrl = "https://example.com/first";
  const redirectedFirstUrl = "https://example.com/first-redirected";
  const secondUrl = "https://example.com/second";
  const tab = {
    id: 9,
    history: [startPageUrl, firstUrl, secondUrl],
    historyIndex: 2,
    awaitingInitialLoad: false,
    pendingNavigationUrl: null
  };

  const back = NavigationUi.moveTabHistory(tab, "back");
  assert.equal(back.url, firstUrl);
  assert.equal(tab.awaitingInitialLoad, true);
  assert.equal(tab.pendingNavigationUrl, firstUrl);

  // sync/popstate can fire during the traversal; it must replace the selected
  // slot, not find/push another entry and perturb the user's history position.
  assert.equal(NavigationUi.syncTabHistory(tab, redirectedFirstUrl), true);
  assert.deepEqual(tab.history, [startPageUrl, redirectedFirstUrl, secondUrl]);
  assert.equal(tab.historyIndex, 1);
  assert.equal(tab.pendingNavigationUrl, firstUrl);

  const forward = NavigationUi.moveTabHistory(tab, "forward");
  assert.equal(forward.url, secondUrl);
  assert.equal(tab.awaitingInitialLoad, true);
  assert.equal(tab.pendingNavigationUrl, secondUrl);
  assert.equal(NavigationUi.recordTabHistory(tab, "https://example.com/second-final", "push"), true);
  assert.deepEqual(tab.history, [startPageUrl, redirectedFirstUrl, "https://example.com/second-final"]);
  assert.equal(tab.historyIndex, 2);
});


test("multi-hop automatic redirects keep replacing the same New Tab history entry across load events", () => {
  const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";
  const siteA = "https://www.google.com/search?q=hi";
  const siteB = "https://www.google.com/sorry/index?continue=search";
  const siteC = "https://www.google.com/sorry/final";
  const tab = {
    id: 10,
    title: "New Tab",
    url: "",
    localStartPage: true,
    history: [startPageUrl],
    historyIndex: 0,
    awaitingInitialLoad: false,
    pendingNavigationUrl: null
  };

  // A is explicitly submitted by the user and becomes one new history entry.
  assert.equal(NavigationUi.recordUserNavigation(tab, siteA, 1_000), true);
  assert.deepEqual(tab.history, [startPageUrl, siteA]);
  assert.equal(tab.historyIndex, 1);
  assert.equal(tab.lastUserNavigationAt, 1_000);
  assert.equal(NavigationUi.isInitialNavigationPending(tab, 1_001), true);

  // Intermediate load for A completes, but the automatic redirect window stays
  // active because there has been no input inside the page.
  assert.equal(NavigationUi.completeTabInitialLoad(tab), true);
  assert.equal(tab.awaitingInitialLoad, false);
  assert.equal(tab.pendingNavigationUrl, null);
  assert.equal(NavigationUi.isInitialNavigationPending(tab, 1_200), true);

  // A -> B -> C happens automatically. Each urlchange/load replaces slot 1.
  assert.equal(NavigationUi.recordTabHistory(tab, siteB, "push", 1_300), true);
  assert.deepEqual(tab.history, [startPageUrl, siteB]);
  assert.equal(NavigationUi.completeTabInitialLoad(tab), true);
  assert.equal(NavigationUi.recordTabHistory(tab, siteC, "push", 1_600), true);
  assert.deepEqual(tab.history, [startPageUrl, siteC]);
  assert.equal(tab.historyIndex, 1);

  // Back from the final redirected entry goes directly to the local start page.
  const back = NavigationUi.moveTabHistory(tab, "back", 1_700);
  assert.equal(back.isStartPage, true);
  assert.equal(back.url, startPageUrl);
  assert.equal(tab.historyIndex, 0);
  assert.equal(tab.localStartPage, true);
  assert.equal(tab.isNewTab, true);
  assert.equal(tab.url, "");
  assert.equal(tab.title, "New Tab");
  assert.deepEqual(tab.history, [startPageUrl, siteC]);
});

test("a real interaction ends redirect replacement so later navigation gets a new entry", () => {
  const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";
  const siteA = "https://example.com/start";
  const siteB = "https://example.com/after-click";
  const tab = {
    id: 11,
    history: [startPageUrl],
    historyIndex: 0,
    awaitingInitialLoad: false,
    pendingNavigationUrl: null
  };

  assert.equal(NavigationUi.recordUserNavigation(tab, siteA, 2_000), true);
  NavigationUi.completeTabInitialLoad(tab);
  assert.equal(NavigationUi.markTabUserInteraction(tab, 2_100), true);
  assert.equal(NavigationUi.isInitialNavigationPending(tab, 2_101), false);
  assert.equal(NavigationUi.recordTabHistory(tab, siteB, "push", 2_200), true);
  assert.deepEqual(tab.history, [startPageUrl, siteA, siteB]);
  assert.equal(tab.historyIndex, 2);
});


test("post-load automatic location redirects replace the current slot for the refreshed grace window", () => {
  const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";
  const siteA = "https://www.google.com/search?q=hi";
  const siteB = "https://www.google.com/search?q=hi&sa=X&sca_esv=tracking";
  const tab = { history: [startPageUrl], historyIndex: 0 };

  assert.equal(NavigationUi.recordUserNavigation(tab, siteA, 1_000), true);
  assert.deepEqual(tab.history, [startPageUrl, siteA]);
  assert.equal(NavigationUi.completeTabInitialLoad(tab, 1_100), true);
  assert.equal(tab.redirectReplaceUntil, 3_600);
  assert.equal(tab.awaitingInitialLoad, false);

  // Location navigation after load is still automatic and replaces A with B.
  assert.equal(NavigationUi.recordFrameNavigation(tab, siteB, 1_300), true);
  assert.deepEqual(tab.history, [startPageUrl, siteB]);
  assert.equal(tab.historyIndex, 1);
  assert.equal(NavigationUi.completeTabInitialLoad(tab, 1_450), true);

  const back = NavigationUi.moveTabHistory(tab, "back", 1_500);
  assert.equal(back.isStartPage, true);
  assert.equal(tab.historyIndex, 0);
  assert.equal(tab.localStartPage, true);
  assert.deepEqual(tab.history, [startPageUrl, siteB]);
});

test("pointerdown and keydown in top-level or child frame contexts clear redirect grace passively", () => {
  const tab = {
    redirectReplaceUntil: 5_000,
    awaitingInitialLoad: true,
    pendingNavigationUrl: "https://example.com/",
    userInteracted: false
  };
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
    for (const type of ["pointerdown", "keydown"]) {
      const registration = frameWindow.listeners.get(type);
      assert.deepEqual(registration.options, { capture: true, passive: true });
      registration.listener({ isTrusted: false });
      assert.equal(tab.redirectReplaceUntil, 5_000);
      registration.listener({ isTrusted: true });
      assert.equal(tab.redirectReplaceUntil, 0);
      assert.equal(tab.awaitingInitialLoad, false);
      assert.equal(tab.pendingNavigationUrl, null);
      assert.equal(tab.userInteracted, true);

      // Restore the state to exercise the other listener/context.
      tab.redirectReplaceUntil = 5_000;
      tab.awaitingInitialLoad = true;
      tab.pendingNavigationUrl = "https://example.com/";
      tab.userInteracted = false;
      tab.redirectGraceCancelled = false;
    }
  }
});

test("History replaceState always replaces; pushState after interaction creates an entry", () => {
  const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";
  const currentUrl = "https://example.com/current";
  const forwardUrl = "https://example.com/forward";
  const replacedUrl = "https://example.com/current?tracking=1";
  const pushedUrl = "https://example.com/next";
  const tab = {
    history: [startPageUrl, currentUrl, forwardUrl],
    historyIndex: 1,
    userInteracted: true,
    redirectGraceCancelled: true,
    redirectReplaceUntil: 0
  };
  const dispatch = url => NavigationUi.recordTabHistory(
    tab,
    url,
    tab.historyMutationMode || "push",
    10_000
  );
  const history = {
    pushState(_state, _title, url) { dispatch(url); },
    replaceState(_state, _title, url) { dispatch(url); }
  };

  assert.equal(NavigationUi.installHistoryMutationTracking(history, tab), true);
  history.replaceState(null, "", replacedUrl);
  assert.deepEqual(tab.history, [startPageUrl, replacedUrl, forwardUrl]);
  assert.equal(tab.historyIndex, 1);

  history.pushState(null, "", pushedUrl);
  assert.deepEqual(tab.history, [startPageUrl, replacedUrl, pushedUrl]);
  assert.equal(tab.historyIndex, 2);
});

test("automatic redirect replacement preserves forward entries on Back and Forward traversals", () => {
  const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";
  const a = "https://example.com/a";
  const aRedirect = "https://example.com/a-final";
  const b = "https://example.com/b";
  const bRedirect = "https://example.com/b-final";
  const c = "https://example.com/c";
  const tab = {
    history: [startPageUrl, a, b, c],
    historyIndex: 2,
    userInteracted: false,
    redirectGraceCancelled: false
  };

  const back = NavigationUi.moveTabHistory(tab, "back", 20_000);
  assert.equal(back.url, a);
  assert.equal(NavigationUi.recordFrameNavigation(tab, aRedirect, 20_100), true);
  assert.deepEqual(tab.history, [startPageUrl, aRedirect, b, c]);
  assert.equal(tab.historyIndex, 1);
  assert.equal(tab.history[2], b);
  assert.equal(tab.history[3], c);

  const forward = NavigationUi.moveTabHistory(tab, "forward", 20_200);
  assert.equal(forward.url, b);
  assert.equal(NavigationUi.recordFrameNavigation(tab, bRedirect, 20_300), true);
  assert.deepEqual(tab.history, [startPageUrl, aRedirect, bRedirect, c]);
  assert.equal(tab.historyIndex, 2);
  assert.equal(tab.history[3], c);
});

test("hash-only navigation pushes after interaction while query tracking replaceState preserves the slot", () => {
  const startPageUrl = "data:text/html;base64,PGh0bWw+PC9odG1sPg==";
  const pageUrl = "https://example.com/articles";
  const hashUrl = "https://example.com/articles#section";
  const trackedUrl = "https://example.com/articles?source=tracking#section";
  const tab = {
    history: [startPageUrl, pageUrl],
    historyIndex: 1,
    userInteracted: true,
    redirectGraceCancelled: true,
    redirectReplaceUntil: 0
  };

  assert.equal(NavigationUi.recordTabHistory(tab, hashUrl, "push", 30_000), true);
  assert.deepEqual(tab.history, [startPageUrl, pageUrl, hashUrl]);
  assert.equal(NavigationUi.recordTabHistory(tab, trackedUrl, "replace", 30_100), true);
  assert.deepEqual(tab.history, [startPageUrl, pageUrl, trackedUrl]);
  assert.equal(tab.historyIndex, 2);

  const backToPage = NavigationUi.moveTabHistory(tab, "back", 30_200);
  assert.equal(backToPage.url, pageUrl);
  const backToNewTab = NavigationUi.moveTabHistory(tab, "back", 30_300);
  assert.equal(backToNewTab.isStartPage, true);
  assert.equal(tab.historyIndex, 0);
  assert.deepEqual(tab.history, [startPageUrl, pageUrl, trackedUrl]);
});

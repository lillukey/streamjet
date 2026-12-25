"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const NavigationUi = require("../navigation-ui.js");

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

test("non-web and malformed URLs are ignored", () => {
  const tab = { id: 1, url: "https://example.com/" };
  const addressBar = { value: "https://example.com/" };

  assert.equal(NavigationUi.syncTabUrl(tab, "data:text/html,hello", 1, addressBar, {}), false);
  assert.equal(NavigationUi.syncTabUrl(tab, "not a URL", 1, addressBar, {}), false);
  assert.equal(tab.url, "https://example.com/");
  assert.equal(addressBar.value, "https://example.com/");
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

test("a clicked same-path query navigation is preserved as a real user navigation", () => {
  const base = "https://example.com/search?q=one";
  const next = "https://example.com/search?q=two";
  const tab = { history: [startPageUrl, base], historyIndex: 1 };

  NavigationUi.markTabUserInteraction(tab, { kind: "link" });
  assert.equal(NavigationUi.recordFrameNavigation(tab, next), true);
  assert.deepEqual(tab.history, [startPageUrl, base, next]);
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

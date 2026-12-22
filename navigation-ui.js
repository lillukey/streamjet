(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetNavigationUi = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const START_PAGE_HISTORY_ENTRY = "data:";

  function submitAddressBar(addressBar, navigate) {
    if (!addressBar || typeof navigate !== "function") return false;
    const rawValue = String(addressBar.value ?? "").trim();
    if (!rawValue) return false;

    // Start navigation with the captured value first. Blurring fires onblur,
    // which may refresh the visible address from the tab's previous URL.
    try {
      navigate(rawValue);
    } finally {
      blurAddressBar(addressBar);
    }
    return true;
  }

  function isStartPageHistoryEntry(entry) {
    return typeof entry === "string" && entry.startsWith("data:");
  }

  function initializeTabHistory(tab) {
    if (!tab) return null;
    if (!Array.isArray(tab.history) || tab.history.length === 0) {
      tab.history = [tab.startPageUrl || START_PAGE_HISTORY_ENTRY];
      tab.historyIndex = 0;
    } else {
      const index = Number.isInteger(tab.historyIndex) ? tab.historyIndex : tab.history.length - 1;
      tab.historyIndex = Math.max(0, Math.min(index, tab.history.length - 1));
    }
    return tab.history;
  }

  function setStartPageHistoryEntry(tab, dataUrl) {
    if (!tab || !isStartPageHistoryEntry(dataUrl)) return false;
    const history = initializeTabHistory(tab);
    const existingIndex = history.findIndex(isStartPageHistoryEntry);
    if (existingIndex === -1) {
      history.unshift(dataUrl);
      tab.historyIndex++;
    } else {
      history[existingIndex] = dataUrl;
    }
    tab.startPageUrl = dataUrl;
    return true;
  }

  function applyTabHistoryEntry(tab, entry) {
    if (isStartPageHistoryEntry(entry)) {
      tab.localStartPage = true;
      tab.isNewTab = true;
      tab.url = "";
      tab.title = "New Tab";
      tab.favicon = null;
      return true;
    }

    let destination;
    try {
      destination = new URL(String(entry));
    } catch {
      return false;
    }
    if (destination.protocol !== "http:" && destination.protocol !== "https:") return false;

    tab.localStartPage = false;
    tab.isNewTab = false;
    tab.url = destination.href;
    tab.title = destination.hostname;
    tab.favicon = `https://www.google.com/s2/favicons?domain=${destination.hostname}&sz=32`;
    return true;
  }

  function isInitialNavigationPending(tab) {
    return Boolean(tab && (tab.awaitingInitialLoad || tab.pendingNavigationUrl));
  }

  function recordTabHistory(tab, candidateUrl, mode = "push") {
    if (!tab) return false;
    let destination;
    try {
      destination = new URL(String(candidateUrl));
    } catch {
      return false;
    }
    if (destination.protocol !== "http:" && destination.protocol !== "https:") return false;

    const url = destination.href;
    const history = initializeTabHistory(tab);
    const current = history[tab.historyIndex];
    if (current === url) {
      applyTabHistoryEntry(tab, url);
      return true;
    }

    // While a full document navigation is still settling, redirects belong
    // to the same user navigation and must replace its current slot.
    const effectiveMode = isInitialNavigationPending(tab) ? "replace" : mode;
    if (effectiveMode === "replace") {
      history[tab.historyIndex] = url;
    } else {
      history.splice(tab.historyIndex + 1);
      history.push(url);
      tab.historyIndex = history.length - 1;
    }
    return applyTabHistoryEntry(tab, url);
  }

  function syncTabHistory(tab, candidateUrl) {
    if (!tab) return false;
    let destination;
    try {
      destination = new URL(String(candidateUrl));
    } catch {
      return false;
    }
    if (destination.protocol !== "http:" && destination.protocol !== "https:") return false;

    const url = destination.href;
    // A navigation traversal or first document load owns the selected slot.
    // Even a sync/popstate callback must not jump to an older duplicate entry
    // or append a redirect while that navigation is still loading.
    if (isInitialNavigationPending(tab)) {
      return recordTabHistory(tab, url, "replace");
    }

    const history = initializeTabHistory(tab);
    const existingIndex = history.lastIndexOf(url);
    if (existingIndex !== -1) {
      tab.historyIndex = existingIndex;
      return applyTabHistoryEntry(tab, url);
    }
    return recordTabHistory(tab, url, "push");
  }

  function moveTabHistory(tab, direction) {
    if (!tab) return null;
    const history = initializeTabHistory(tab);
    const offset = direction === "back" ? -1 : direction === "forward" ? 1 : 0;
    if (!offset) return null;

    const nextIndex = tab.historyIndex + offset;
    if (nextIndex < 0 || nextIndex >= history.length) return null;

    tab.historyIndex = nextIndex;
    const url = history[nextIndex];
    if (!applyTabHistoryEntry(tab, url)) return null;

    // Back/Forward starts a new document navigation for remote entries. Any
    // immediate server redirect must replace this selected history slot.
    const isStartPage = isStartPageHistoryEntry(url);
    tab.awaitingInitialLoad = !isStartPage;
    tab.pendingNavigationUrl = isStartPage ? null : url;

    return {
      url,
      isStartPage,
      historyIndex: tab.historyIndex,
      canGoBack: tab.historyIndex > 0,
      canGoForward: tab.historyIndex < history.length - 1
    };
  }

  function getTabHistoryState(tab) {
    if (!tab) return { canGoBack: false, canGoForward: false };
    const history = initializeTabHistory(tab);
    return {
      canGoBack: tab.historyIndex > 0,
      canGoForward: tab.historyIndex < history.length - 1
    };
  }

  function blurAddressBar(addressBar) {
    if (!addressBar || typeof addressBar.blur !== "function") return false;
    addressBar.blur();
    return true;
  }

  function blurAddressBarForFrameNavigation(addressBar, activeElement) {
    // Do not steal the user's focus or discard text while they are editing.
    if (activeElement === addressBar) return false;
    return blurAddressBar(addressBar);
  }

  function focusFrame(frameElement) {
    if (!frameElement ||
        frameElement.isConnected === false ||
        frameElement.hidden === true ||
        frameElement.classList?.contains("hidden") ||
        typeof frameElement.focus !== "function") {
      return false;
    }

    try {
      frameElement.focus({ preventScroll: true });
    } catch {
      frameElement.focus();
    }
    return true;
  }

  function shouldIgnoreFrameUrlUpdate(tab, candidateUrl) {
    if (!tab?.localStartPage || candidateUrl == null) return false;

    // A Scramjet lifecycle callback from the page being left can arrive after
    // Back has selected the opaque local start page. Do not let that stale
    // remote URL move the explicit tab history index away from the data: entry.
    try {
      const destination = new URL(String(candidateUrl));
      return destination.protocol === "http:" || destination.protocol === "https:";
    } catch {
      return false;
    }
  }

  function syncTabUrl(tab, candidateUrl, activeTabId, addressBar, activeElement) {
    if (!tab || candidateUrl == null) return false;

    let destination;
    try {
      destination = new URL(String(candidateUrl));
    } catch {
      return false;
    }

    if (destination.protocol !== "http:" && destination.protocol !== "https:") {
      return false;
    }

    tab.url = destination.href;
    tab.isNewTab = false;
    tab.localStartPage = false;

    if (tab.id === activeTabId && addressBar && activeElement !== addressBar) {
      addressBar.value = destination.href;
    }

    return true;
  }

  return {
    START_PAGE_HISTORY_ENTRY,
    blurAddressBar,
    blurAddressBarForFrameNavigation,
    focusFrame,
    getTabHistoryState,
    initializeTabHistory,
    isInitialNavigationPending,
    moveTabHistory,
    recordTabHistory,
    setStartPageHistoryEntry,
    submitAddressBar,
    syncTabHistory,
    shouldIgnoreFrameUrlUpdate,
    syncTabUrl
  };
});

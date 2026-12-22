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

  function parseHttpUrl(value) {
    try {
      const destination = new URL(String(value));
      return destination.protocol === "http:" || destination.protocol === "https:"
        ? destination
        : null;
    } catch {
      return null;
    }
  }

  function hasSameOriginAndPath(first, second) {
    const left = parseHttpUrl(first);
    const right = parseHttpUrl(second);
    return Boolean(left && right &&
      left.origin === right.origin &&
      left.pathname === right.pathname);
  }

  function recordUserNavigation(tab, candidateUrl) {
    if (!tab) return false;
    tab.userNavigationPending = false;
    return recordTabHistory(tab, candidateUrl, "push");
  }

  function differsOnlyByHash(first, second) {
    const left = parseHttpUrl(first);
    const right = parseHttpUrl(second);
    return Boolean(left && right &&
      left.origin === right.origin &&
      left.pathname === right.pathname &&
      left.search === right.search &&
      left.hash !== right.hash);
  }

  function recordFrameNavigation(tab, candidateUrl) {
    if (!tab) return false;
    const destination = parseHttpUrl(candidateUrl);
    if (!destination) return false;

    const current = initializeTabHistory(tab)[tab.historyIndex];
    const url = destination.href;

    // Scramjet can report the old URL or a fragment while a clicked link is
    // still navigating. Neither is the destination, so retain the gesture.
    if (current === url || (tab.userNavigationPending && differsOnlyByHash(current, url))) {
      return false;
    }

    // The first real destination after trusted frame input pushes. Every
    // subsequent location change is an automatic redirect and replaces it.
    const mode = tab.userNavigationPending ? "push" : "replace";
    return recordTabHistory(tab, url, mode);
  }

  function markTabUserInteraction(tab) {
    if (!tab) return false;
    tab.userNavigationPending = true;
    return true;
  }

  function recordTabHistory(tab, candidateUrl, mode = "push") {
    if (!tab || (mode !== "push" && mode !== "replace")) return false;
    const destination = parseHttpUrl(candidateUrl);
    if (!destination) return false;

    const url = destination.href;
    const history = initializeTabHistory(tab);
    const current = history[tab.historyIndex];

    if (current === url) {
      // A duplicate URL callback is not a completed user navigation.
      applyTabHistoryEntry(tab, url);
      return true;
    }

    // Same-origin, same-path replaceState calls are typically tracking or
    // telemetry query updates, not navigable route changes.
    if (mode === "replace" && hasSameOriginAndPath(current, url)) return false;

    if (mode === "push") {
      history.splice(tab.historyIndex + 1);
      history.push(url);
      tab.historyIndex = history.length - 1;
    } else {
      // Automatic redirects and replaceState path changes replace the
      // selected item without discarding the forward stack.
      history[tab.historyIndex] = url;
    }

    // Consume the gesture only after a genuinely new destination was stored.
    tab.userNavigationPending = false;

    return applyTabHistoryEntry(tab, url);
  }

  function syncTabHistory(tab, candidateUrl) {
    if (!tab) return false;
    const destination = parseHttpUrl(candidateUrl);
    if (!destination) return false;

    const url = destination.href;
    const history = initializeTabHistory(tab);
    const existingIndex = history.lastIndexOf(url);
    if (existingIndex !== -1) {
      // The current URL can be re-reported immediately after a click. Do not
      // consume that click unless this sync actually traversed to another slot.
      if (existingIndex !== tab.historyIndex) tab.userNavigationPending = false;
      tab.historyIndex = existingIndex;
      return applyTabHistoryEntry(tab, url);
    }

    // A sync callback can be the first observable report of a clicked
    // destination. Route it through the same one-shot push decision.
    if (tab.userNavigationPending) return recordFrameNavigation(tab, url);

    // Initial sync and popstate are reconciliation signals, not a request to
    // add a step. Unknown URLs replace the selected entry.
    return recordTabHistory(tab, url, "replace");
  }

  function moveTabHistory(tab, direction) {
    if (!tab) return null;
    const history = initializeTabHistory(tab);
    const offset = direction === "back" ? -1 : direction === "forward" ? 1 : 0;
    if (!offset) return null;

    const nextIndex = tab.historyIndex + offset;
    if (nextIndex < 0 || nextIndex >= history.length) return null;

    const url = history[nextIndex];
    if (!applyTabHistoryEntry(tab, url)) return null;
    tab.historyIndex = nextIndex;
    tab.userNavigationPending = false;

    return {
      url,
      isStartPage: isStartPageHistoryEntry(url),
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

  const trackedHistoryObjects = new WeakSet();
  const trackedFrameWindows = new WeakSet();

  function installFrameInteractionListeners(frameWindow, tab) {
    if (!frameWindow || typeof frameWindow.addEventListener !== "function" || !tab) {
      return false;
    }
    if (trackedFrameWindows.has(frameWindow)) return true;

    const noteInteraction = event => {
      if (event?.isTrusted === false) return;
      markTabUserInteraction(tab);
    };

    try {
      for (const type of ["pointerdown", "keydown", "click"]) {
        frameWindow.addEventListener(type, noteInteraction, {
          capture: true,
          passive: true
        });
      }
      trackedFrameWindows.add(frameWindow);
      return true;
    } catch {
      return false;
    }
  }

  function installHistoryMutationTracking(historyObject, tab) {
    if (!historyObject || !tab || typeof historyObject !== "object") return false;
    if (trackedHistoryObjects.has(historyObject)) return true;

    let installed = 0;
    for (const method of ["pushState", "replaceState"]) {
      const original = historyObject[method];
      if (typeof original !== "function") continue;

      const mode = method === "replaceState" ? "replace" : "push";
      const wrapped = function (...args) {
        const previousMode = tab.historyMutationMode;
        tab.historyMutationMode = mode;
        try {
          return Reflect.apply(original, this, args);
        } finally {
          if (previousMode === undefined) delete tab.historyMutationMode;
          else tab.historyMutationMode = previousMode;
        }
      };

      try {
        historyObject[method] = wrapped;
        if (historyObject[method] === wrapped) installed++;
      } catch {
        // Keep the other method available if the browser locks this one.
      }
    }

    if (installed > 0) trackedHistoryObjects.add(historyObject);
    return installed === 2;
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
    installFrameInteractionListeners,
    installHistoryMutationTracking,
    markTabUserInteraction,
    moveTabHistory,
    parseHttpUrl,
    recordFrameNavigation,
    recordTabHistory,
    recordUserNavigation,
    setStartPageHistoryEntry,
    submitAddressBar,
    syncTabHistory,
    shouldIgnoreFrameUrlUpdate,
    syncTabUrl
  };
});

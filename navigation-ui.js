(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetNavigationUi = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const START_PAGE_HISTORY_ENTRY = "data:";
  const USER_NAVIGATION_INTENT_TTL_MS = 3000;
  const NAVIGATION_INTENT_KINDS = new Set([
    "anchor", "link", "control", "enter", "submit"
  ]);

  function normalizeAddressInput(value, searchEngine = "https://www.google.com/search?q=") {
    const raw = String(value ?? "").trim();
    if (!raw) return { valid: false, error: "Enter a URL or search query." };
    let candidate;
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
      if (!/^https?:\/\//i.test(raw)) return { valid: false, error: "Only HTTP and HTTPS URLs are supported." };
      candidate = raw;
    } else if (!/\s/.test(raw) && /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z]{2,})(?::\d+)?(?:[/?#].*)?$/i.test(raw)) {
      candidate = "https://" + raw;
    } else {
      const allowed = ["https://www.google.com/search?q=", "https://search.brave.com/search?q="];
      const engine = allowed.includes(searchEngine) ? searchEngine : allowed[0];
      candidate = engine + encodeURIComponent(raw);
    }
    try {
      const destination = new URL(candidate);
      if (!["http:", "https:"].includes(destination.protocol) || !destination.hostname) throw new TypeError("Invalid web URL");
      return { valid: true, url: destination.href };
    } catch {
      return { valid: false, error: "That URL is not valid. Check its address and try again." };
    }
  }

  function beginTabReload(tab, now = Date.now(), debounceMs = 900) {
    if (!tab || tab.reloadInFlight) return false;
    if (Number.isFinite(tab.lastReloadAt) && now - tab.lastReloadAt < debounceMs) return false;
    tab.lastReloadAt = now;
    tab.reloadInFlight = true;
    return true;
  }

  function finishTabReload(tab) {
    if (!tab) return false;
    clearTimeout(tab.reloadGuardTimer);
    tab.reloadGuardTimer = null;
    const wasInFlight = Boolean(tab.reloadInFlight);
    tab.reloadInFlight = false;
    return wasInFlight;
  }

  function beginTabNavigation(tab, options = {}) {
    if (!tab) return null;
    const currentGeneration = Number.isSafeInteger(tab.navigationGeneration) &&
      tab.navigationGeneration >= 0 ? tab.navigationGeneration : 0;
    const generation = currentGeneration >= Number.MAX_SAFE_INTEGER ? 1 : currentGeneration + 1;
    const sourceDocument = tab.frameDocumentState?.document || tab.lastLoadedDocument || null;

    tab.navigationGeneration = generation;
    tab.expectedDocumentGeneration = generation;
    tab.navigationSourceDocument = sourceDocument;
    tab.navigationExpectedDocumentChange = options.sameDocument !== true;

    if (options.preserveCurrentDocument && tab.frameDocumentState) {
      tab.frameDocumentState.generation = generation;
    }
    return generation;
  }

  function bindTabFrameDocument(tab, frameDocument, currentFrameDocument, initialUrl = "") {
    if (!tab || !frameDocument || frameDocument !== currentFrameDocument) return null;
    const state = {
      document: frameDocument,
      generation: Number.isSafeInteger(tab.navigationGeneration) ? tab.navigationGeneration : 0,
      url: String(initialUrl || "")
    };
    tab.frameDocumentState = state;
    return state;
  }

  function isCurrentTabFrameDocument(tab, state, currentFrameDocument) {
    return Boolean(
      tab && state && state === tab.frameDocumentState &&
      state.document === currentFrameDocument &&
      state.generation === (Number.isSafeInteger(tab.navigationGeneration)
        ? tab.navigationGeneration
        : 0)
    );
  }

  function isCurrentTabFrameLoad(tab, state, currentFrameDocument) {
    if (!tab || !currentFrameDocument) return false;
    const generation = Number.isSafeInteger(tab.navigationGeneration) ? tab.navigationGeneration : 0;
    if (tab.expectedDocumentGeneration !== generation) return false;

    const sourceDocument = tab.navigationSourceDocument || null;
    const documentChanged = currentFrameDocument !== sourceDocument;
    if (tab.navigationExpectedDocumentChange !== false && !documentChanged) return false;

    if (isCurrentTabFrameDocument(tab, state, currentFrameDocument)) return true;

    // Service-worker error pages may not run Scramjet's client init hook.
    // A genuinely changed Document still belongs to this navigation generation.
    return documentChanged;
  }

  function completeTabFrameNavigation(tab, currentFrameDocument) {
    if (!tab || !currentFrameDocument) return false;
    const generation = Number.isSafeInteger(tab.navigationGeneration) ? tab.navigationGeneration : 0;
    if (tab.expectedDocumentGeneration !== generation) return false;
    if (tab.navigationExpectedDocumentChange !== false &&
        currentFrameDocument === (tab.navigationSourceDocument || null)) return false;

    tab.lastLoadedDocument = currentFrameDocument;
    tab.navigationSourceDocument = null;
    tab.navigationExpectedDocumentChange = false;
    if (tab.frameDocumentState?.document !== currentFrameDocument) {
      tab.frameDocumentState = null;
    }
    return true;
  }

  function recordLocalNavigation(tab, dataUrl) {
    if (!tab || typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return false;
    beginTabNavigation(tab);
    const history = initializeTabHistory(tab);
    history.splice(tab.historyIndex + 1);
    history.push(dataUrl);
    tab.historyIndex = history.length - 1;
    tab.startPageUrl = dataUrl;
    tab.localStartPage = true;
    tab.isNewTab = true;
    tab.url = "";
    return true;
  }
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

  const BACKGROUND_TRACKING_PARAM_PATTERN = /^(?:sca_esv|sxsrf|ved|ei|utm_.+)$/i;

  function changesOnlyBackgroundTrackingParams(first, second) {
    const left = parseHttpUrl(first);
    const right = parseHttpUrl(second);
    if (!left || !right ||
        left.origin !== right.origin ||
        left.pathname !== right.pathname ||
        left.hash !== right.hash) {
      return false;
    }

    const keys = new Set([
      ...left.searchParams.keys(),
      ...right.searchParams.keys()
    ]);
    let changed = false;
    for (const key of keys) {
      const before = left.searchParams.getAll(key);
      const after = right.searchParams.getAll(key);
      if (before.length === after.length && before.every((value, index) => value === after[index])) {
        continue;
      }
      changed = true;
      if (!BACKGROUND_TRACKING_PARAM_PATTERN.test(key)) return false;
    }
    return changed;
  }

  function isDomainOrSubdomain(hostname, domain) {
    return hostname === domain || hostname.endsWith("." + domain);
  }

  function getGoogleSearchMode(url) {
    const udm = String(url.searchParams.get("udm") || "").trim().toLowerCase();
    if (udm) {
      const namedModes = {
        "2": "images",
        "7": "videos",
        "vids": "videos",
        "12": "news",
        "14": "web",
        "web": "web",
        "18": "forums",
        "28": "shopping",
        "36": "books",
        "39": "short-videos",
        "short_vids": "short-videos",
        "50": "ai"
      };
      return namedModes[udm] || "udm:" + udm;
    }

    const tbm = String(url.searchParams.get("tbm") || "").trim().toLowerCase();
    if (!tbm) return "all";
    const legacyModes = {
      isch: "images",
      vid: "videos",
      nws: "news",
      shop: "shopping",
      bks: "books"
    };
    return legacyModes[tbm] || "tbm:" + tbm;
  }

  function getSearchPageInfo(value) {
    const url = parseHttpUrl(value);
    if (!url) return null;

    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const isGoogleDomain = hostname === "google.com" ||
      isDomainOrSubdomain(hostname, "google.com") ||
      /(?:^|\.)google\.(?:com(?:\.[a-z]{2})?|co\.[a-z]{2}|[a-z]{2,3})$/.test(hostname);

    if (isGoogleDomain && pathname === "/search") {
      return {
        engine: "google",
        mode: getGoogleSearchMode(url),
        queryParam: "q",
        url
      };
    }

    if (isDomainOrSubdomain(hostname, "bing.com")) {
      const modes = {
        "/search": "web",
        "/images/search": "images",
        "/videos/search": "videos",
        "/news/search": "news"
      };
      const mode = modes[pathname];
      return mode ? { engine: "bing", mode, queryParam: "q", url } : null;
    }

    if (isDomainOrSubdomain(hostname, "duckduckgo.com") && pathname === "/") {
      const mode = String(
        url.searchParams.get("iax") || url.searchParams.get("ia") || "web"
      ).trim().toLowerCase();
      return {
        engine: "duckduckgo",
        mode,
        queryParam: "q",
        url
      };
    }

    if (hostname === "search.brave.com") {
      const modes = {
        "/search": "web",
        "/images": "images",
        "/videos": "videos",
        "/news": "news"
      };
      const mode = modes[pathname];
      return mode ? { engine: "brave", mode, queryParam: "q", url } : null;
    }

    if (isDomainOrSubdomain(hostname, "ecosia.org")) {
      const modes = {
        "/search": "web",
        "/images": "images",
        "/videos": "videos",
        "/news": "news"
      };
      const mode = modes[pathname];
      return mode ? { engine: "ecosia", mode, queryParam: "q", url } : null;
    }

    if (hostname === "search.yahoo.com" && /^\/search(?:\/|$)/.test(pathname)) {
      return { engine: "yahoo", mode: "web", queryParam: "p", url };
    }
    if (hostname === "images.search.yahoo.com" &&
        /^\/search(?:\/images)?(?:\/|$)/.test(pathname)) {
      return { engine: "yahoo", mode: "images", queryParam: "p", url };
    }
    if (hostname === "video.search.yahoo.com" &&
        /^\/search(?:\/video)?(?:\/|$)/.test(pathname)) {
      return { engine: "yahoo", mode: "videos", queryParam: "p", url };
    }

    if (isDomainOrSubdomain(hostname, "qwant.com") && pathname === "/") {
      const mode = String(url.searchParams.get("t") || "web").trim().toLowerCase();
      return {
        engine: "qwant",
        mode,
        queryParam: "q",
        url
      };
    }

    return null;
  }

  function normalizeSearchModeTransition(currentValue, destinationValue) {
    const current = getSearchPageInfo(currentValue);
    const destination = getSearchPageInfo(destinationValue);
    if (!current || !destination ||
        current.engine !== destination.engine ||
        current.mode === destination.mode) {
      return null;
    }

    // A vertical switch belongs to the current search only when the source
    // has a real query and the destination either keeps it or omits it.
    // Never merge two different queries into one search-history sequence.
    const currentQuery = current.url.searchParams.get(current.queryParam);
    if (currentQuery == null || !currentQuery.trim()) return null;

    if (destination.url.searchParams.has(destination.queryParam)) {
      const destinationQuery = destination.url.searchParams.get(destination.queryParam);
      if (!destinationQuery || destinationQuery !== currentQuery) return null;
    } else {
      // Some Google result modes omit q even though the query remains visible
      // in the page. Store it in the URL so the entry can be restored directly.
      destination.url.searchParams.set(destination.queryParam, currentQuery);
    }

    return destination.url.href;
  }

  function clearTabUserNavigation(tab) {
    if (!tab) return false;
    if (tab.userNavigationPendingTimer != null) {
      clearTimeout(tab.userNavigationPendingTimer);
    }
    tab.userNavigationPendingToken = (tab.userNavigationPendingToken || 0) + 1;
    tab.userNavigationPendingTimer = null;
    tab.userNavigationPending = false;
    tab.userNavigationPendingUntil = 0;
    tab.userNavigationPendingKind = null;
    return true;
  }

  function isUserNavigationPending(tab, now = Date.now()) {
    if (!tab?.userNavigationPending) return false;
    if (!Number.isFinite(tab.userNavigationPendingUntil) ||
        tab.userNavigationPendingUntil <= now) {
      clearTabUserNavigation(tab);
      return false;
    }
    return true;
  }

  function hasActionableNavigationIntent(tab, now = Date.now()) {
    return isUserNavigationPending(tab, now) &&
      NAVIGATION_INTENT_KINDS.has(tab.userNavigationPendingKind);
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

  function recordUserNavigation(tab, candidateUrl) {
    if (!tab) return false;
    clearTabUserNavigation(tab);
    beginTabNavigation(tab);
    return recordTabHistory(tab, candidateUrl, "push");
  }

  function recordFrameNavigation(tab, candidateUrl, now = Date.now()) {
    if (!tab) return false;
    const destination = parseHttpUrl(candidateUrl);
    if (!destination) return false;

    const current = initializeTabHistory(tab)[tab.historyIndex];
    const url = destination.href;
    const pending = isUserNavigationPending(tab, now);
    const kind = pending ? tab.userNavigationPendingKind : null;

    // Duplicate callbacks and incidental fragment changes must not consume
    // an unrelated gesture while a real destination is still pending.
    if (current === url) return false;
    if (pending && differsOnlyByHash(current, url) && kind !== "anchor") {
      return false;
    }

    // Only navigation-capable gestures create a new entry. Blank-area clicks
    // and ordinary pointer activity still allow redirects to replace the slot.
    const mode = hasActionableNavigationIntent(tab, now) ? "push" : "replace";
    return recordTabHistory(tab, url, mode, now);
  }

  function markTabUserInteraction(tab, options = {}) {
    if (!tab) return false;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    if (tab.userNavigationPendingTimer != null) {
      clearTimeout(tab.userNavigationPendingTimer);
    }

    tab.userNavigationPendingToken = (tab.userNavigationPendingToken || 0) + 1;
    const token = tab.userNavigationPendingToken;
    tab.userNavigationPending = true;
    tab.userNavigationPendingAt = now;
    tab.userNavigationPendingUntil = now + USER_NAVIGATION_INTENT_TTL_MS;
    tab.userNavigationPendingKind = options.kind || "interaction";

    tab.userNavigationPendingTimer = setTimeout(() => {
      if (tab.userNavigationPendingToken !== token) return;
      tab.userNavigationPendingTimer = null;
      tab.userNavigationPending = false;
      tab.userNavigationPendingUntil = 0;
      tab.userNavigationPendingKind = null;
    }, USER_NAVIGATION_INTENT_TTL_MS);
    // Keep Node's test process from waiting on a browser-only cleanup timer.
    tab.userNavigationPendingTimer?.unref?.();
    return true;
  }

  function recordTabHistory(tab, candidateUrl, mode = "push", now = Date.now()) {
    if (!tab || (mode !== "push" && mode !== "replace")) return false;
    const destination = parseHttpUrl(candidateUrl);
    if (!destination) return false;

    const history = initializeTabHistory(tab);
    const current = history[tab.historyIndex];
    const searchModeUrl = normalizeSearchModeTransition(current, destination.href);
    const url = searchModeUrl || destination.href;
    const pending = isUserNavigationPending(tab, now);
    const kind = pending ? tab.userNavigationPendingKind : null;
    // A recognized search-result mode switch is a distinct visit even when
    // the engine reports it through replaceState or its tab click is not
    // exposed as a semantic link/button to the browser wrapper.
    const promoteReplaceToPush = mode === "replace" &&
      (pending || Boolean(searchModeUrl));
    const effectiveMode = promoteReplaceToPush ? "push" : mode;

    if (current === url) {
      // A duplicate URL callback is not a completed user navigation.
      applyTabHistoryEntry(tab, url);
      return true;
    }

    if (mode === "replace" && hasSameOriginAndPath(current, url)) {
      // Intermediate fragments and pure tracking-param mutations must not
      // consume a pending click before the page's actual SPA destination arrives.
      if (differsOnlyByHash(current, url) && kind !== "anchor") return false;
      if (changesOnlyBackgroundTrackingParams(current, url)) return false;

      // Unrecognized same-path replaceState changes remain background noise.
      // Known search-mode changes and fresh user actions were promoted above.
      if (!promoteReplaceToPush) return false;
    }

    if (effectiveMode === "push") {
      history.splice(tab.historyIndex + 1);
      history.push(url);
      tab.historyIndex = history.length - 1;
    } else {
      // Automatic redirects and replaceState path changes replace the
      // selected item without discarding the forward stack.
      history[tab.historyIndex] = url;
    }

    clearTabUserNavigation(tab);
    return applyTabHistoryEntry(tab, url);
  }

  function syncTabHistory(tab, candidateUrl, now = Date.now()) {
    if (!tab) return false;
    const destination = parseHttpUrl(candidateUrl);
    if (!destination) return false;

    const url = destination.href;
    const history = initializeTabHistory(tab);

    // A fresh user navigation to a URL already present in the stack is still
    // a new visit: push it and discard the old forward branch, not pop to it.
    if (hasActionableNavigationIntent(tab, now) &&
        history[tab.historyIndex] !== url) {
      return recordFrameNavigation(tab, url, now);
    }

    const existingIndex = history.lastIndexOf(url);
    if (existingIndex !== -1) {
      // The current URL can be re-reported immediately after a click. Do not
      // consume that click unless this sync actually traversed to another slot.
      if (existingIndex !== tab.historyIndex) clearTabUserNavigation(tab);
      tab.historyIndex = existingIndex;
      return applyTabHistoryEntry(tab, url);
    }

    // A sync callback can be the first observable report of a clicked
    // destination. Route it through the same one-shot push decision.
    if (isUserNavigationPending(tab, now)) return recordFrameNavigation(tab, url, now);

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

    const currentUrl = history[tab.historyIndex];
    const url = history[nextIndex];
    if (!applyTabHistoryEntry(tab, url)) return null;
    tab.historyIndex = nextIndex;
    clearTabUserNavigation(tab);
    const isSameDocument = differsOnlyByHash(currentUrl, url);
    beginTabNavigation(tab, {
      preserveCurrentDocument: isSameDocument,
      sameDocument: isSameDocument
    });

    return {
      url,
      isStartPage: isStartPageHistoryEntry(url),
      isSameDocument,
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

  function getEventPath(event) {
    try {
      const path = event?.composedPath?.();
      if (Array.isArray(path) && path.length) return path;
    } catch {}
    const path = [];
    const seen = new Set();
    let node = event?.target || null;
    while (node && !seen.has(node)) {
      path.push(node);
      seen.add(node);
      node = node.parentNode || node.host || null;
    }
    return path;
  }

  function firstEventElement(path, tags) {
    return path.find(node => {
      const tag = String(node?.tagName || "").toLowerCase();
      return tag && tags.includes(tag);
    }) || null;
  }

  function eventAttribute(element, name) {
    try {
      const value = element?.getAttribute?.(name);
      if (value != null) return value;
    } catch {}
    return element?.[name] ?? null;
  }

  function hasEventAttribute(element, name) {
    if (!element) return false;
    try {
      if (typeof element.hasAttribute === "function") return element.hasAttribute(name);
      if (typeof element.getAttribute === "function") return element.getAttribute(name) != null;
    } catch {}
    return Boolean(element[name]);
  }

  function getEffectiveTarget(element, frameWindow, override) {
    const explicit = override || eventAttribute(element, "target");
    if (explicit) return String(explicit).trim().toLowerCase();
    try {
      return String(frameWindow?.document?.querySelector?.("base[target]")?.target || "")
        .trim().toLowerCase();
    } catch {
      return "";
    }
  }

  function getEventNavigationElements(event) {
    const path = getEventPath(event);
    return {
      path,
      anchor: firstEventElement(path, ["a", "area"]),
      form: firstEventElement(path, ["form"]),
      control: path.find(node => {
        const tag = String(node?.tagName || "").toLowerCase();
        const type = String(eventAttribute(node, "type") || "").toLowerCase();
        const role = String(eventAttribute(node, "role") || "").toLowerCase();
        return tag === "button" ||
          (tag === "input" && ["submit", "image", "button"].includes(type)) ||
          role === "button";
      }) || null
    };
  }

  function opensAnotherContext(event, frameWindow, elements = getEventNavigationElements(event)) {
    const { anchor, form, control } = elements;
    if (anchor && hasEventAttribute(anchor, "download")) return true;

    const submitter = event?.submitter || control;
    const formTarget = (form || submitter)
      ? getEffectiveTarget(form, frameWindow, eventAttribute(submitter, "formtarget"))
      : "";
    const anchorTarget = anchor ? getEffectiveTarget(anchor, frameWindow) : "";
    return [formTarget, anchorTarget].some(target => target && target !== "_self");
  }

  function isSameDocumentAnchor(anchor, frameWindow) {
    const href = eventAttribute(anchor, "href");
    if (!href) return false;
    try {
      const current = parseHttpUrl(frameWindow?.location?.href);
      const destination = current && new URL(String(href), current.href);
      return Boolean(current && destination &&
        destination.origin === current.origin &&
        destination.pathname === current.pathname &&
        destination.search === current.search &&
        destination.hash !== current.hash);
    } catch {
      return false;
    }
  }

  function getGestureKind(event, eventType, frameWindow, elements) {
    const { anchor, control } = elements;
    if (anchor) return isSameDocumentAnchor(anchor, frameWindow) ? "anchor" : "link";
    if (eventType === "submit") return "submit";
    if (control) return "control";
    if (eventType === "keydown" && event?.key === "Enter") return "enter";
    return "interaction";
  }

  function installFrameInteractionListeners(frameWindow, tab, onNavigationIntent = null) {
    if (!frameWindow || typeof frameWindow.addEventListener !== "function" || !tab) {
      return false;
    }
    if (trackedFrameWindows.has(frameWindow)) return true;

    const noteInteraction = (event, eventType) => {
      if (event?.isTrusted === false) return;
      const elements = getEventNavigationElements(event);

      if (eventType === "auxclick" ||
          (eventType === "pointerdown" && event.button != null && event.button !== 0) ||
          opensAnotherContext(event, frameWindow, elements)) {
        clearTabUserNavigation(tab);
        return;
      }

      if (eventType === "keydown") {
        const isEnter = event.key === "Enter";
        const isSpaceActivation = (event.key === " " || event.key === "Spacebar") &&
          Boolean(elements.control || elements.anchor);
        if (!isEnter && !isSpaceActivation) return;
      }

      const kind = getGestureKind(event, eventType, frameWindow, elements);
      markTabUserInteraction(tab, { kind });
      if (NAVIGATION_INTENT_KINDS.has(kind) && typeof onNavigationIntent === "function") {
        try {
          onNavigationIntent(kind, eventType);
        } catch (error) {
          console.warn("[StreamJet navigation] Could not mark a frame navigation intent:", error);
        }
      }
    };

    try {
      for (const type of ["pointerdown", "keydown", "click", "submit", "auxclick"]) {
        frameWindow.addEventListener(type, event => noteInteraction(event, type), {
          capture: true,
          passive: true
        });
      }

      // A script-opened context does not navigate this tab. Clear its pending
      // intent immediately; expiry remains a fallback if Window.open is locked.
      const originalOpen = frameWindow.open;
      if (typeof originalOpen === "function") {
        const wrappedOpen = function (...args) {
          clearTabUserNavigation(tab);
          return Reflect.apply(originalOpen, this, args);
        };
        try {
          frameWindow.open = wrappedOpen;
        } catch {}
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
    normalizeAddressInput,
    beginTabReload,
    beginTabNavigation,
    bindTabFrameDocument,
    completeTabFrameNavigation,
    finishTabReload,
    isCurrentTabFrameDocument,
    isCurrentTabFrameLoad,
    recordLocalNavigation,
    blurAddressBar,
    blurAddressBarForFrameNavigation,
    focusFrame,
    getTabHistoryState,
    initializeTabHistory,
    installFrameInteractionListeners,
    installHistoryMutationTracking,
    markTabUserInteraction,
    clearTabUserNavigation,
    isUserNavigationPending,
    USER_NAVIGATION_INTENT_TTL_MS,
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

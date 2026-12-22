(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.StreamJetNavigationUi = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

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

  return { blurAddressBar, blurAddressBarForFrameNavigation, focusFrame, syncTabUrl };
});

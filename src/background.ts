// Use browser namespace for Firefox compatibility
const browserAPI = typeof browser !== "undefined" ? browser : chrome;

// Tracked Tabs
//
// Tabs that should reopen the reader after each navigation. MV3 service workers
// can be killed after ~30s of inactivity, so this lives in session storage with
// no in-memory copy to fall out of step. Each tab has its own key so that
// updating one never rewrites the others.

const trackingKey = (tabId: number) => `readerTab:${tabId}`;

function trackTab(tabId: number): Promise<void> {
  return browserAPI.storage.session.set({ [trackingKey(tabId)]: true });
}

function untrackTab(tabId: number): Promise<void> {
  return browserAPI.storage.session.remove(trackingKey(tabId));
}

async function isTracked(tabId: number): Promise<boolean> {
  const key = trackingKey(tabId);
  return key in (await browserAPI.storage.session.get(key));
}

// Reader Injection
//
// The reader bundle is large, so it is injected the first time a page needs it
// rather than declared as a content script that every page would pay for.

/** Runs in the page. Returns true for the first caller in each document. */
function claimReader(): boolean {
  if ("readerClaimed" in globalThis) return false;
  Object.assign(globalThis, { readerClaimed: true });
  return true;
}

async function sendToReader(
  tabId: number,
  action: "openReader" | "toggleReader",
): Promise<void> {
  const target = { tabId };
  try {
    // Running content.js twice in one document would reset its state and add a
    // second listener. Claiming in the page prevents that, even with
    // concurrent calls or a service worker restart.
    const [claim] = await browserAPI.scripting.executeScript({
      target,
      func: claimReader,
    });
    if (claim?.result) {
      await browserAPI.scripting.executeScript({
        target,
        files: ["content.js"],
      });
    }
    await browserAPI.tabs.sendMessage(tabId, { action });
  } catch (err) {
    // Expected on restricted pages, when the tab navigates or closes, and when
    // a second click arrives before the first has finished injecting.
    console.warn(`Failed to send ${action} to tab ${tabId}:`, err);
  }
}

// Icon Click Handler

browserAPI.action.onClicked.addListener((tab) => {
  if (!tab.id) return;

  // If the tab is tracked, the user is toggling reader mode off via the icon,
  // so future navigations should stay in normal mode.
  void untrackTab(tab.id);
  void sendToReader(tab.id, "toggleReader");
});

// Message Handlers

browserAPI.runtime.onMessage.addListener(
  (message: { action: string }, sender) => {
    switch (message.action) {
      // The content script sends this when the reader opens. Tracking the tab
      // from then on lets the browser follow the reader's links itself.
      case "enterReaderMode": {
        const tabId = sender.tab?.id;
        if (tabId !== undefined) void trackTab(tabId);
        break;
      }

      // The content script sends this when the user explicitly closes reader
      // mode (close button, Escape). Stop tracking the tab so subsequent
      // navigations don't re-activate.
      case "exitReaderMode": {
        const tabId = sender.tab?.id;
        if (tabId !== undefined) void untrackTab(tabId);
        break;
      }
    }
  },
);

// Tab Lifecycle

// Intentionally keep tracking the tab so that back/forward navigations also
// re-activate reader mode. Tracking only stops when the user explicitly exits
// (close button, Escape, or icon toggle).
async function reopenIfTracked(tabId: number): Promise<void> {
  if (await isTracked(tabId)) await sendToReader(tabId, "openReader");
}

// "complete" can fire again for the same document (pushState, hash changes,
// back/forward cache restores), so this must open rather than toggle.
browserAPI.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "complete") void reopenIfTracked(tabId);
});

// A tab or window opened from the reader opens in the reader too.
browserAPI.webNavigation.onCreatedNavigationTarget.addListener(
  ({ sourceTabId, tabId }) => {
    void trackIfSourceTracked(sourceTabId, tabId);
  },
);

async function trackIfSourceTracked(
  sourceTabId: number,
  tabId: number,
): Promise<void> {
  if (await isTracked(sourceTabId)) await trackTab(tabId);
}

// Clean up tracking when a tab is closed.
browserAPI.tabs.onRemoved.addListener((tabId) => {
  void untrackTab(tabId);
});

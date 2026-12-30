// Use browser namespace for Firefox compatibility
const browserAPI = typeof browser !== "undefined" ? browser : chrome;

// Persistence for Pending Reader-Mode Tabs
//
// MV3 service workers can be killed after ~30s of inactivity. An in-memory
// Set would lose all tracked tabs. We use chrome.storage.session as the
// source of truth and keep an in-memory Set as a write-through cache so
// the high-frequency onUpdated listener can check synchronously.

const STORAGE_KEY = "pendingReaderModeTabs";
const pendingReaderModeTabs = new Set<number>();

/** Restore the in-memory cache from session storage on every SW startup. */
async function hydratePendingTabs(): Promise<void> {
  try {
    const result = await browserAPI.storage.session.get(STORAGE_KEY);
    const stored = (result[STORAGE_KEY] as number[] | undefined) ?? [];
    for (const id of stored) {
      pendingReaderModeTabs.add(id);
    }
  } catch (err) {
    console.warn("Failed to hydrate pendingReaderModeTabs:", err);
  }
}

/** Fire-and-forget write of the current set to session storage. */
function persistPendingTabs(): void {
  browserAPI.storage.session
    .set({ [STORAGE_KEY]: [...pendingReaderModeTabs] })
    .catch((err: unknown) =>
      console.warn("Failed to persist pendingReaderModeTabs:", err),
    );
}

function addPendingTab(tabId: number): void {
  pendingReaderModeTabs.add(tabId);
  persistPendingTabs();
}

function removePendingTab(tabId: number): void {
  pendingReaderModeTabs.delete(tabId);
  persistPendingTabs();
}

// Hydrate immediately on every service worker startup.
void hydratePendingTabs();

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

  // If the tab is being tracked for persistent reader mode, the user is
  // toggling it off via the icon — stop tracking before sending the
  // toggle message so future navigations stay in normal mode.
  if (pendingReaderModeTabs.has(tab.id)) {
    removePendingTab(tab.id);
  }

  void sendToReader(tab.id, "toggleReader");
});

// Message Handlers

browserAPI.runtime.onMessage.addListener(
  (message: { action: string; url?: string }, sender) => {
    switch (message.action) {
      // Navigate in-place while asking the background script to re-activate
      // reader mode once the new page has loaded.
      case "navigateInReaderMode": {
        if (!message.url) break;
        const tabId = sender.tab?.id;
        if (tabId === undefined) break;

        addPendingTab(tabId);
        browserAPI.tabs.update(tabId, { url: message.url }).catch((err) => {
          console.warn("Failed to navigate tab:", err);
          removePendingTab(tabId);
        });
        break;
      }

      // Open a URL in a new tab and track it for reader mode, so
      // Ctrl/Cmd-click and middle-click on links stay in reader mode.
      case "openInReaderModeNewTab": {
        if (!message.url) break;
        browserAPI.tabs
          .create({ url: message.url })
          .then((newTab) => {
            if (newTab.id !== undefined) {
              addPendingTab(newTab.id);
            }
          })
          .catch((err: unknown) =>
            console.warn("Failed to open new tab in reader mode:", err),
          );
        break;
      }

      // The content script sends this when the user explicitly closes reader
      // mode (close button, Escape). Stop tracking the tab so subsequent
      // navigations don't re-activate.
      case "exitReaderMode": {
        const tabId = sender.tab?.id;
        if (tabId !== undefined) {
          removePendingTab(tabId);
        }
        break;
      }
    }
  },
);

// Tab Lifecycle

// When a pending tab finishes loading, re-activate reader mode. "complete" can
// fire again for the same document (pushState, hash changes, back/forward cache
// restores), so this must open rather than toggle.
browserAPI.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "complete" && pendingReaderModeTabs.has(tabId)) {
    // Intentionally keep the tab in pendingReaderModeTabs so that
    // back/forward navigations also re-activate reader mode. The tab is
    // only removed when the user explicitly exits (close button, Escape,
    // or icon toggle).
    void sendToReader(tabId, "openReader");
  }
});

// Clean up tracking when a tab is closed.
browserAPI.tabs.onRemoved.addListener((tabId) => {
  removePendingTab(tabId);
});

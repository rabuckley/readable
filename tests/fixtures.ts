import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  test as base,
  expect,
  type BrowserContext,
  type Page,
  type Worker,
} from "@playwright/test";

const extensionPath = path.resolve(import.meta.dirname, "../dist");

export interface Extension {
  clickIcon(page: Page): Promise<void>;
  /** Stops the service worker, as Chrome does when it has been idle. */
  stopWorker(): Promise<void>;
  /** Reinstalls the extension over itself, as an update does. */
  update(): Promise<void>;
}

export const test = base.extend<{
  context: BrowserContext;
  extension: Extension;
}>({
  // Extensions need a persistent context, and the full browser rather than the
  // default headless shell. The pages come from a real server because a tab the
  // extension opens starts loading before Playwright can intercept its requests.
  context: async ({ playwright }, provide) => {
    const server = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html");
      response.end(articlePage(`${request.headers.host}${request.url}`));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;

    const context = await playwright.chromium.launchPersistentContext("", {
      channel: "chromium",
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        `--host-resolver-rules=MAP *.test 127.0.0.1:${port}`,
      ],
    });
    await provide(context);
    await context.close();
    server.close();
  },

  extension: async ({ context }, provide) => {
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker"));
    await listening(worker);

    const id = new URL(worker.url()).host;
    const cdp = await context.browser()!.newBrowserCDPSession();

    await provide({
      async clickIcon(page) {
        // Chrome runs the action on the window's active tab, whichever tab the
        // command names.
        await page.bringToFront();
        const { targetInfos } = await cdp.send("Target.getTargets", {
          filter: [{ type: "tab" }],
        });
        const tab = targetInfos.find((target) => target.url === page.url());
        if (!tab) throw new Error(`No tab is showing ${page.url()}`);
        await cdp.send("Extensions.triggerAction", {
          id,
          targetId: tab.targetId,
        });
      },

      async stopWorker() {
        const findTarget = async () => {
          const { targetInfos } = await cdp.send("Target.getTargets");
          return targetInfos.find(({ url }) => url === worker.url());
        };
        const target = await findTarget();
        if (!target) throw new Error("The service worker is not running");
        await cdp.send("Target.closeTarget", { targetId: target.targetId });
        await expect.poll(findTarget).toBeUndefined();
      },

      async update() {
        const restarted = context.waitForEvent("serviceworker");
        await cdp.send("Extensions.loadUnpacked", { path: extensionPath });
        await listening(await restarted);
      },
    });
  },
});

export { expect };

export const reader = (page: Page) =>
  page.getByRole("dialog", { name: "Readable article view" });

export async function expectOpen(page: Page) {
  await expect(reader(page)).toContainText("A long enough sentence");
}

export async function openWithCode(
  page: Page,
  extension: Extension,
  html: string,
) {
  await page.goto("http://one.test/");
  await page.evaluate((code) => {
    const block = document.createElement("div");
    // Unlike innerHTML, this creates the shadow roots in the markup.
    block.setHTMLUnsafe(code);
    document.querySelector("article")!.append(...block.childNodes);
  }, html);
  await extension.clickIcon(page);
  await expectOpen(page);
}

/** A click before the worker has added its listeners is silently lost. */
function listening(worker: Worker): Promise<void> {
  return worker.evaluate(async () => {
    while (!chrome.action.onClicked.hasListeners()) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });
}

function articlePage(title: string): string {
  const paragraph = `<p>${"A long enough sentence, with commas, to look like an article. ".repeat(12)}</p>`;
  return `<!doctype html>
    <title>${title}</title>
    <article>
      <h1>${title}</h1>
      ${paragraph.repeat(4)}
      <p>Read <a href="/next">the next page</a> or <a href="http://two.test/">another site</a>.</p>
    </article>`;
}

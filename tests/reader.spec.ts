import type { BrowserContext, Page } from "@playwright/test";
import { expect, test, type Extension } from "./fixtures";

const reader = (page: Page) =>
  page.getByRole("dialog", { name: "Readable article view" });

/** The dialog opens before the article has loaded, and ignores the icon until then. */
async function expectOpen(page: Page) {
  await expect(reader(page)).toContainText("A long enough sentence");
}

/**
 * The container is in the page from the moment the reader starts to open, so its
 * absence means closed rather than not yet open.
 */
async function expectClosed(page: Page) {
  await expect(page.locator("#readable-container")).toHaveCount(0);
}

/** Following a link in the reader is what keeps it open on later pages. */
async function followLinkInReader(page: Page, extension: Extension) {
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  await reader(page).getByRole("link", { name: "the next page" }).click();
  await expect(page).toHaveURL("http://one.test/next");
  await expectOpen(page);
}

/**
 * Waits until the extension has had its chance to react to earlier navigations.
 * Doing nothing gives no signal, so this reopens the reader in a second tab,
 * whose navigation the extension handles after those.
 */
async function navigationsHandled(
  context: BrowserContext,
  extension: Extension,
) {
  await followLinkInReader(await context.newPage(), extension);
}

test("the icon opens and closes the reader", async ({ page, extension }) => {
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  await expectOpen(page);
  await extension.clickIcon(page);
  await expectClosed(page);
  await extension.clickIcon(page);
  await expectOpen(page);
});

test("the reader stays open across sites and on going back", async ({
  page,
  extension,
}) => {
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  await reader(page).getByRole("link", { name: "another site" }).click();
  await expect(page).toHaveURL("http://two.test/");
  await expectOpen(page);
  await page.goBack();
  await expect(page).toHaveURL("http://one.test/");
  await expectOpen(page);
});

test("a modified click opens the link in a new tab, in the reader", async ({
  page,
  context,
  extension,
}) => {
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  const opened = context.waitForEvent("page");
  await reader(page)
    .getByRole("link", { name: "another site" })
    .click({ modifiers: ["ControlOrMeta"] });
  const tab = await opened;
  await expect(tab).toHaveURL("http://two.test/");
  await expectOpen(tab);
});

const waysToClose: Record<
  string,
  (page: Page, extension: Extension) => Promise<void>
> = {
  "the close button": (page) =>
    reader(page).getByRole("button", { name: "Close readable view" }).click(),
  Escape: (page) => page.keyboard.press("Escape"),
  "the icon": (page, extension) => extension.clickIcon(page),
};

for (const [control, close] of Object.entries(waysToClose)) {
  test(`closing the reader with ${control} keeps it closed on later pages`, async ({
    page,
    context,
    extension,
  }) => {
    await followLinkInReader(page, extension);
    await close(page, extension);
    await expectClosed(page);
    await page.goto("http://two.test/");
    await navigationsHandled(context, extension);
    await expectClosed(page);
  });
}

test("the reader survives a worker shutdown between pages", async ({
  page,
  extension,
}) => {
  await followLinkInReader(page, extension);
  await extension.stopWorker();
  await page.goto("http://two.test/");
  await expectOpen(page);
});

test("in-page navigation leaves the reader open", async ({
  page,
  context,
  extension,
}) => {
  await followLinkInReader(page, extension);
  await page.evaluate(() => history.pushState({}, "", "/pushed"));
  await navigationsHandled(context, extension);
  await expectOpen(page);
});

test("the icon replaces a reader left open across an update", async ({
  page,
  extension,
}) => {
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  await expectOpen(page);
  // The abandoned reader looks the same as its replacement, so hold on to it.
  const abandoned = await reader(page).elementHandle();
  await extension.update();
  await extension.clickIcon(page);
  await abandoned?.waitForElementState("hidden");
  await expectOpen(page);
  await extension.clickIcon(page);
  await expectClosed(page);
});

test("the reader opens over a page's own modal", async ({
  page,
  extension,
}) => {
  await page.goto("http://one.test/");
  await page.evaluate(() => {
    const modal = document.createElement("dialog");
    modal.textContent = "Subscribe to our newsletter";
    document.body.append(modal);
    modal.showModal();
  });
  await extension.clickIcon(page);
  await expectOpen(page);
  // Playwright only clicks what a user could: a covered or inert button fails.
  await reader(page)
    .getByRole("button", { name: "Close readable view" })
    .click();
  await expectClosed(page);
});

test("the reader stays open when the page replaces its body", async ({
  page,
  extension,
}) => {
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  await expectOpen(page);
  await page.evaluate(() => {
    document.body = document.createElement("body");
  });
  await expectOpen(page);
});

test("the page cannot take focus until the reader closes", async ({
  page,
  extension,
}) => {
  await page.goto("http://one.test/");
  const pageLink = page.locator("body > article a").first();
  await pageLink.focus();
  await extension.clickIcon(page);
  await expectOpen(page);
  await pageLink.evaluate((link) => link.focus());
  await expect(pageLink).not.toBeFocused();
  await page.keyboard.press("Escape");
  await expectClosed(page);
  await expect(pageLink).toBeFocused();
});

test("Escape closes the reader even if the page cancels the key", async ({
  page,
  extension,
}) => {
  await page.goto("http://one.test/");
  await page.evaluate(() => {
    addEventListener("keydown", (event) => event.preventDefault(), true);
  });
  await extension.clickIcon(page);
  await expectOpen(page);
  await page.keyboard.press("Escape");
  await expectClosed(page);
});

test("the font size shortcut works after clicking the article", async ({
  page,
  extension,
}) => {
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  const text = reader(page).getByText("A long enough sentence").first();
  await text.click();
  const fontSize = () =>
    text.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const before = await fontSize();
  await page.keyboard.press("ControlOrMeta+=");
  await expect.poll(fontSize).toBeGreaterThan(before);
});

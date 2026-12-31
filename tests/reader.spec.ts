import type { BrowserContext, Locator, Page } from "@playwright/test";
import {
  expect,
  expectOpen,
  openWithCode,
  reader,
  test,
  type Extension,
} from "./fixtures";

/**
 * The container is in the page from the moment the reader starts to open, so its
 * absence means closed rather than not yet open.
 */
async function expectClosed(page: Page) {
  await expect(page.locator("#readable-container")).toHaveCount(0);
}

async function followLinkInReader(page: Page, extension: Extension) {
  // clickIcon finds the tab by URL, so avoid the one that tests leave open.
  await page.goto("http://one.test/start");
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

test("the reader reopens on whatever page the tab visits next", async ({
  page,
  extension,
}) => {
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  await expectOpen(page);
  await page.goto("http://two.test/");
  await expectOpen(page);
});

const newTabClicks: Record<string, Parameters<Locator["click"]>[0]> = {
  "a Ctrl/Cmd-click": { modifiers: ["ControlOrMeta"] },
  "a middle click": { button: "middle" },
  "a Shift-click": { modifiers: ["Shift"] },
};

for (const [click, options] of Object.entries(newTabClicks)) {
  test(`${click} opens the link once, in the reader, and leaves the page alone`, async ({
    page,
    context,
    extension,
  }) => {
    await page.goto("http://one.test/");
    await extension.clickIcon(page);
    await expectOpen(page);
    const opened = context.waitForEvent("page");
    await reader(page)
      .getByRole("link", { name: "another site" })
      .click(options);
    const tab = await opened;
    await expect(tab).toHaveURL("http://two.test/");
    await expectOpen(tab);
    await navigationsHandled(context, extension);
    const urls = context.pages().map((other) => other.url());
    expect(urls.filter((url) => url === "http://two.test/")).toHaveLength(1);
    await expect(page).toHaveURL("http://one.test/");
  });
}

test("right-clicking a link does not follow it", async ({
  page,
  context,
  extension,
}) => {
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  await expectOpen(page);
  await reader(page)
    .getByRole("link", { name: "another site" })
    .click({ button: "right" });
  await navigationsHandled(context, extension);
  const urls = context.pages().map((other) => other.url());
  expect(urls).not.toContain("http://two.test/");
  await expectOpen(page);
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

const codeLineMarkup: Record<string, string> = {
  "<br>": "const a = 1;<br>const b = 2;<br><br>const c = 3;",
  "a <div> per line":
    "<div>const a = 1;</div><div>const b = 2;</div><div></div><div>const c = 3;</div>",
  "a <div> per line, ending in <br>":
    "<div>const a = 1;<br></div><div>const b = 2;<br></div><div><br></div><div>const c = 3;<br></div>",
  "nested <div>s":
    "<div><div><div>const a = 1;</div></div><div><div>const b = 2;</div></div><div><div>\n</div></div><div><div>const c = 3;</div></div></div>",
  "table rows":
    "<table><tr><td>const a = 1;</td></tr><tr><td>const b = 2;</td></tr><tr><td></td></tr><tr><td>const c = 3;</td></tr></table>",
  "indented table rows":
    "<table>\n  <tr>\n    <td>const a = 1;</td>\n  </tr>\n  <tr>\n    <td>const b = 2;</td>\n  </tr>\n  <tr>\n    <td></td>\n  </tr>\n  <tr>\n    <td>const c = 3;</td>\n  </tr>\n</table>",
  "table rows with an empty line number <div>":
    "<table><tr><td><div></div></td><td>const a = 1;</td></tr><tr><td><div></div></td><td>const b = 2;</td></tr><tr><td><div></div></td><td></td></tr><tr><td><div></div></td><td>const c = 3;</td></tr></table>",
  "a <div> after bare text":
    "const a = 1;<div>const b = 2;</div><div></div>const c = 3;",
  "a <div> per line, below a toolbar":
    "<div><div><button>Copy</button></div> <button>Wrap</button></div><div>const a = 1;</div><div>const b = 2;</div><div></div><div>const c = 3;</div>",
};

for (const [markup, html] of Object.entries(codeLineMarkup)) {
  test(`code lines marked up with ${markup} stay on their own lines`, async ({
    page,
    extension,
  }) => {
    await page.goto("http://one.test/");
    await page.evaluate((lines) => {
      const pre = document.createElement("pre");
      pre.innerHTML = `<code class="language-js">${lines}</code>`;
      document.querySelector("article")!.append(pre);
    }, html);
    await extension.clickIcon(page);
    await expectOpen(page);
    const code = await reader(page).locator("pre").innerText();
    expect(code.replace(/\n$/, "")).toBe(
      "const a = 1;\nconst b = 2;\n\nconst c = 3;",
    );
  });
}

const numberedLineMarkup: Record<string, string> = {
  "table cells":
    "<pre><table><tr><td>1</td><td>const a = 1;</td></tr><tr><td>2</td><td>const b = 2;</td></tr></table></pre>",
  "table cells inside <code>":
    "<pre><code><table><tr><td>1</td><td><div>const a = 1;</div></td></tr><tr><td>2</td><td><div>const b = 2;</div></td></tr></table></code></pre>",
};

for (const [markup, html] of Object.entries(numberedLineMarkup)) {
  test(`line numbers in ${markup} are on the line of their code but apart from it`, async ({
    page,
    extension,
  }) => {
    await openWithCode(page, extension, html);
    const code = await reader(page).locator("pre").innerText();
    expect(code.replace(/\n$/, "")).toBe("1\tconst a = 1;\n2\tconst b = 2;");
  });
}

// A guess would not find the SQL and CSS comments, so those cases fail if the
// reader ignores the label.
const labelledCode: Record<string, [html: string, comment: string]> = {
  "a class on <code>": [
    `<pre><code class="language-sql">note -- note</code></pre>`,
    "-- note",
  ],
  "a class on <pre>": [
    `<pre class="lang-sql"><code>note -- note</code></pre>`,
    "-- note",
  ],
  "a class between <pre> and <code>": [
    `<pre><div class="language-sql"><code>note -- note</code></div></pre>`,
    "-- note",
  ],
  "a short class between <pre> and <code>": [
    `<pre><div class="lang-sql"><code>note -- note</code></div></pre>`,
    "-- note",
  ],
  "a data attribute": [
    `<pre data-lang="sql"><code>note -- note</code></pre>`,
    "-- note",
  ],
  Jekyll: [
    `<div class="language-sql highlighter-rouge"><div class="highlight"><pre class="highlight"><code>note -- note</code></pre></div></div>`,
    "-- note",
  ],
  GitHub: [
    `<div class="highlight highlight-source-sql"><pre>note -- note</pre></div>`,
    "-- note",
  ],
  Sphinx: [
    `<div class="highlight-sql notranslate"><div class="highlight"><pre>note -- note</pre></div></div>`,
    "-- note",
  ],
  MDN: [
    `<div class="code-example"><pre class="brush: sql notranslate"><code>note -- note</code></pre></div>`,
    "-- note",
  ],
  Sandpack: [
    `<div class="sp-code-editor"><pre class="sp-cm sp-pristine sp-css"><code># /* note */</code></pre></div>`,
    "/* note */",
  ],
  "a shell label": [
    `<pre><code class="language-shell"># note</code></pre>`,
    "# note",
  ],
  "a YAML label": [
    `<pre><code class="language-yaml"># note</code></pre>`,
    "# note",
  ],
  "a Swift label": [
    `<pre><code class="language-swift">// note</code></pre>`,
    "// note",
  ],
};

for (const [label, [html, comment]] of Object.entries(labelledCode)) {
  test(`code is highlighted in the language given by ${label}`, async ({
    page,
    extension,
  }) => {
    await openWithCode(page, extension, html);
    await expect(reader(page).locator("pre .hljs-comment")).toHaveText(comment);
  });
}

test("code labelled C++ is not highlighted as C", async ({
  page,
  extension,
}) => {
  await openWithCode(
    page,
    extension,
    `<pre><code class="language-c++">using a;</code></pre>`,
  );
  await expect(reader(page).locator("pre .hljs-keyword")).toHaveText("using");
});

test("code in a language the reader does not know is left plain", async ({
  page,
  extension,
}) => {
  await openWithCode(
    page,
    extension,
    `<pre data-language="Plain Text"><code>const a = 1;</code></pre>`,
  );
  await expect(reader(page).locator("pre")).toHaveText("const a = 1;");
  await expect(reader(page).locator("pre span")).toHaveCount(0);
});

test("code without a label or a <code> element is highlighted", async ({
  page,
  extension,
}) => {
  await openWithCode(page, extension, `<pre>const a = "text";</pre>`);
  await expect(reader(page).locator("pre .hljs-keyword")).toHaveText("const");
});

test("formatting in preformatted text is kept", async ({ page, extension }) => {
  await openWithCode(
    page,
    extension,
    `<pre><b>ls</b> [<u>file</u>] <span class="comment">lists files</span></pre>`,
  );
  const text = reader(page).locator("pre");
  await expect(text).toHaveText("ls [file] lists files");
  await expect(text.locator("b")).toHaveText("ls");
  await expect(text.locator("u")).toHaveText("file");
});

test("a diagram in a <pre> is kept", async ({ page, extension }) => {
  await openWithCode(
    page,
    extension,
    `<pre class="mermaid"><svg viewBox="0 0 80 40"><rect width="80" height="40"></rect><text y="20">Start</text></svg></pre>`,
  );
  await expect(reader(page).locator("pre svg rect")).toBeVisible();
});

test("a label for the language of the prose is not taken for the code's", async ({
  page,
  extension,
}) => {
  await openWithCode(
    page,
    extension,
    `<div class="lang-en" data-lang="en"><pre>const a = "text";</pre></div>`,
  );
  await expect(reader(page).locator("pre .hljs-keyword")).toHaveText("const");
});

test("a wrapper's label for a language the reader does not know is respected", async ({
  page,
  extension,
}) => {
  await openWithCode(
    page,
    extension,
    `<div class="language-haskell"><pre><code>const a = "text";</code></pre></div>`,
  );
  await expect(reader(page).locator("pre")).toHaveText('const a = "text";');
  await expect(reader(page).locator("pre span")).toHaveCount(0);
});

test("a huge log is left plain rather than guessed at", async ({
  page,
  extension,
}) => {
  const log = 'INFO request path="/api/items" status=200\n'.repeat(2_500);
  await openWithCode(page, extension, `<pre>${log}</pre>`);
  await expect(reader(page).locator("pre")).toContainText("INFO request");
  await expect(reader(page).locator("pre span")).toHaveCount(0);
});

test("links in preformatted text keep working", async ({ page, extension }) => {
  await openWithCode(
    page,
    extension,
    `<pre>See <a href="/next">section 2</a>.</pre>`,
  );
  await reader(page).getByRole("link", { name: "section 2" }).click();
  await expect(page).toHaveURL("http://one.test/next");
});

test("code uses the GitHub theme that matches the reader's", async ({
  page,
  extension,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openWithCode(
    page,
    extension,
    `<pre><code class="language-js">const a = 1;</code></pre>`,
  );
  const code = reader(page).locator("pre code");
  const keyword = code.locator(".hljs-keyword");
  await expect(keyword).toHaveCSS("color", "rgb(215, 58, 73)");
  await reader(page).getByRole("radio", { name: "Dark theme" }).click();
  await expect(keyword).toHaveCSS("color", "rgb(255, 123, 114)");
  await expect(code).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(code).toHaveCSS("padding", "0px");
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

test("the reader appears in one step, in the saved theme", async ({
  page,
  extension,
}) => {
  // The saved theme has to differ from the OS theme to show which one is used.
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("http://one.test/");
  await extension.clickIcon(page);
  const text = reader(page).getByText("A long enough sentence").first();
  const textColor = () => text.evaluate((el) => getComputedStyle(el).color);
  const lightColor = await textColor();
  await reader(page).getByRole("radio", { name: "Dark theme" }).click();
  await expect.poll(textColor).not.toBe(lightColor);
  const darkColor = await textColor();
  await page.keyboard.press("Escape");
  await expectClosed(page);

  // Any state the reader is left in can be painted, but on a fast page often is
  // not. So note how it looks after each change rather than in each frame.
  const looks = await page.evaluateHandle(() => {
    const seen = new Set<string>();
    const observer = new MutationObserver(() => {
      const root = document.querySelector("#readable-container")?.shadowRoot;
      if (!root) return;
      observer.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
      });
      if (!root.querySelector("dialog")?.open) return;
      const paragraph = root.querySelector("dialog p");
      seen.add(paragraph ? getComputedStyle(paragraph).color : "no article");
    });
    observer.observe(document.documentElement, { childList: true });
    return seen;
  });
  await extension.clickIcon(page);
  await expectOpen(page);
  expect(await looks.evaluate((seen) => [...seen])).toEqual([darkColor]);
});

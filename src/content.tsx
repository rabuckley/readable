import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { Readability } from "@mozilla/readability";
import DOMPurify from "dompurify";
import ReadableContent from "./ReadableContent";
import ErrorBoundary from "./ErrorBoundary";
import { loadSettings } from "./settings";

// The dialog holding the readable view while it is open.
let readerDialog: HTMLDialogElement | null = null;

// Whether the view is still being prepared, to guard against rapid clicks.
let isTransitioning = false;

// Hold a reference to the React root so we can unmount on close, avoiding a
// memory leak from orphaned subscriptions and internal state.
let reactRoot: Root | null = null;

// Tracks the <style> element injected into the main document to reset the
// <html> font-size while the overlay is active. See createReadableView().
let htmlFontSizeReset: HTMLStyleElement | null = null;

// Use browser namespace for Firefox compatibility
const browserAPI = typeof browser !== "undefined" ? browser : chrome;

// Listen for messages from the background script. The listener returns nothing:
// `return true` would promise a response, and the sender's promise rejects when
// none comes.
browserAPI.runtime.onMessage.addListener((message: { action: string }) => {
  const isToggle = message.action === "toggleReader";
  if (!isToggle && message.action !== "openReader") return;

  // Ignore messages while a transition is already in progress.
  if (isTransitioning) return;

  if (!readerDialog) {
    isTransitioning = true;
    createReadableView()
      .catch((err) => {
        console.error("Failed to create readable view:", err);
        removeReadableView();
      })
      .finally(() => {
        isTransitioning = false;
      });
  } else if (isToggle) {
    readerDialog.close();
  }
});

const STYLESHEET_TIMEOUT_MS = 5_000;

/**
 * Cloning a page leaves out its shadow roots, where sites such as MDN keep their
 * code. The clone must not have been changed yet, so that its elements line up
 * with the page's.
 */
function copyShadowCode(page: Document, clone: Document): void {
  const cloned = clone.querySelectorAll("*");
  page.querySelectorAll("*").forEach((element, index) => {
    for (const pre of element.shadowRoot?.querySelectorAll("pre") ?? []) {
      cloned[index].append(pre.cloneNode(true));
    }
  });
}

const LANGUAGE_CLASSES = [
  /(?:^|\s)language-([\w+#-]+)/,
  /(?:^|\s)highlight-(?:source|text)-([\w+#-]+)/,
  // Sphinx writes "default" when the author gives no language.
  /(?:^|\s)highlight-(?!default\s)([\w+#-]+) notranslate/,
  /(?:^|\s)brush:\s*([\w+#-]+)/,
  /(?:^|\s)sp-(javascript|typescript|html|css)(?:\s|$)/,
];

function languageLabel(element: Element): string | undefined {
  const attribute = element.getAttribute("data-language");
  if (attribute) return attribute;

  for (const pattern of LANGUAGE_CLASSES) {
    const match = pattern.exec(element.className);
    if (match) return match[1];
  }

  // On an element around the block, "lang" usually means a human language.
  if (element.closest("pre")) {
    return (
      element.getAttribute("data-lang") ||
      /(?:^|\s)lang-([\w+#-]+)/.exec(element.className)?.[1]
    );
  }
}

// Elements that sites use to lay out the lines of a code block.
const CODE_LAYOUT =
  "pre, div, ol, ul, li, table, thead, tbody, tfoot, tr, th, td";

/**
 * Highlighting keeps only the text of a block, and Readability strips the
 * classes that hold language labels and rewrites the elements that separate
 * lines. So put the labels in `data-language` and the line breaks in the text.
 */
function normalizeCodeBlocks(doc: Document): void {
  for (const pre of doc.querySelectorAll("pre")) {
    removeClutter(pre);
    for (const br of pre.querySelectorAll("br")) br.replaceWith("\n");

    if (!pre.querySelector("code")) {
      const code = doc.createElement("code");
      // Links, images and formatting would not survive highlighting. Wrap them
      // even so, because Readability removes elements outside a <code> whose
      // class looks like clutter, such as "comment".
      const isPlain = pre.querySelector(`:not(span, ${CODE_LAYOUT})`) !== null;
      code.append(takeContents(pre));
      pre.append(code);
      if (isPlain) {
        code.setAttribute("data-language", "plaintext");
        continue;
      }
    }

    const wrappers: Element[] = [];
    for (
      let parent = pre.parentElement;
      parent && wrappers.length < 2;
      parent = parent.parentElement
    ) {
      // A label around several blocks may not describe this one.
      if (parent.querySelectorAll("pre").length > 1) break;
      wrappers.push(parent);
    }

    for (const code of pre.querySelectorAll("code")) {
      flattenLines(code);

      const labelled: Element[] = [code];
      while (labelled.at(-1) !== pre) {
        labelled.push(labelled.at(-1)!.parentElement!);
      }

      for (const element of [...labelled, ...wrappers]) {
        const language = languageLabel(element);
        if (!language) continue;
        code.setAttribute("data-language", language);
        break;
      }
    }
  }
}

function takeContents(element: Element): DocumentFragment {
  const contents = element.ownerDocument.createDocumentFragment();
  while (element.firstChild) contents.append(element.firstChild);
  return contents;
}

// Buttons, and the line numbers of Chroma (Hugo) and Rouge (Jekyll).
const CODE_CLUTTER = "button, .chroma .ln, .lineno";

/**
 * Readability removes buttons as well, but by then their labels would be part
 * of the code.
 */
function removeClutter(pre: Element): void {
  for (const clutter of pre.querySelectorAll(CODE_CLUTTER)) {
    let parent = clutter.parentElement;
    clutter.remove();
    // An empty toolbar would look like a blank line.
    while (parent && isEmptyLayout(parent)) {
      const toolbar = parent;
      parent = parent.parentElement;
      toolbar.remove();
    }
  }
}

function isEmptyLayout(element: Element): boolean {
  return (
    element.matches(`:is(span, ${CODE_LAYOUT})`) &&
    !element.childElementCount &&
    !element.textContent.trim()
  );
}

/**
 * Replaces the elements that lay out lines of code with newlines, and with tabs
 * between the cells of a row.
 */
function flattenLines(code: Element): void {
  let length = 0;
  let atLineStart = true;

  const newline = () => {
    length += 1;
    atLineStart = true;
    return "\n";
  };

  const visit = (parent: Element) => {
    let next: ChildNode | null;
    for (let node = parent.firstChild; node; node = next) {
      next = node.nextSibling;
      if (node instanceof Text) {
        // Only indentation of the HTML can appear here.
        if (parent.matches("table, thead, tbody, tfoot, tr, ol, ul")) {
          node.remove();
        } else if (node.length) {
          length += node.length;
          atLineStart = node.data.endsWith("\n");
        }
      } else if (node instanceof Element) {
        // The line is the row, not the <div> that fills one of its cells.
        const fillsCell =
          parent.matches("th, td") && parent.childNodes.length === 1;
        const isLine = node.matches("div, li, tr") && !fillsCell;

        if (isLine && !atLineStart) node.before(newline());
        if (node.matches("th, td") && !atLineStart) node.before("\t");
        const start = length;
        visit(node);
        const isBlank = length === start;
        if (isLine && (isBlank || !atLineStart)) node.after(newline());

        if (node.matches(CODE_LAYOUT)) node.replaceWith(takeContents(node));
      }
    }
  };

  visit(code);
}

/**
 * Wait for a stylesheet `<link>` to finish loading inside a shadow root.
 * Resolves once the browser has fetched and applied the CSS, preventing a
 * flash of unstyled content (FOUC). Falls back after a timeout — unstyled
 * content is better than an indefinite hang.
 */
function loadStylesheet(shadowRoot: ShadowRoot, href: string): Promise<void> {
  return new Promise((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;

    const timer = setTimeout(() => {
      console.warn(
        `Stylesheet load timed out after ${STYLESHEET_TIMEOUT_MS}ms, proceeding unstyled`,
      );
      resolve();
    }, STYLESHEET_TIMEOUT_MS);

    link.addEventListener("load", () => {
      clearTimeout(timer);
      resolve();
    });
    link.addEventListener("error", () => {
      clearTimeout(timer);
      console.error(`Failed to load stylesheet: ${href}`);
      resolve();
    });

    shadowRoot.appendChild(link);
  });
}

async function createReadableView() {
  // Updating the extension while the reader is open kills its script but leaves
  // its elements in the page.
  document
    .querySelectorAll("#readable-container, #readable-html-font-reset")
    .forEach((el) => el.remove());

  const container = document.createElement("div");
  container.id = "readable-container";

  // Attach to <html> because some pages replace the contents of <body>.
  document.documentElement.appendChild(container);

  const shadowRoot = container.attachShadow({ mode: "open" });

  // Inject a :host reset so the shadow DOM starts from a clean slate. It is
  // !important because the page's own rules for the host would otherwise win,
  // and hiding the host would hide the dialog.
  const hostReset = document.createElement("style");
  hostReset.textContent = `:host { all: initial !important; display: contents !important; }`;
  shadowRoot.appendChild(hostReset);

  // A modal dialog is drawn above everything already on the page, whatever its
  // z-index, and makes the page behind it inert.
  const dialog = document.createElement("dialog");
  dialog.ariaLabel = "Readable article view";
  // Intentionally no background color here — the React component handles
  // both light and dark backgrounds via Tailwind classes.
  dialog.style.cssText =
    "width:100%;height:100%;max-width:none;max-height:none;" +
    "margin:0;padding:0;border:none;outline:none;background:none;" +
    "overflow:auto;overscroll-behavior:contain;font-family:sans-serif;";
  shadowRoot.appendChild(dialog);

  // The browser can close the dialog itself, so clean up here rather than
  // wherever we call close().
  dialog.addEventListener("close", () => {
    removeReadableView();
    browserAPI.runtime
      .sendMessage({ action: "exitReaderMode" })
      .catch((err: unknown) =>
        console.warn("Failed to send exitReaderMode:", err),
      );
  });

  const [, settings, article] = await Promise.all([
    loadStylesheet(shadowRoot, browserAPI.runtime.getURL("assets/content.css")),
    loadSettings(),
    parseArticle(),
  ]);

  const onClose = () => dialog.close();
  const appContainer = document.createElement("div");
  dialog.appendChild(appContainer);
  reactRoot = createRoot(appContainer);

  // Everything from here on changes what the user sees. It must stay
  // synchronous so that the page gives way to the finished reader in one frame.

  // Ensure rem units inside the shadow DOM resolve against the browser's
  // default font size, not a custom value the host page may have set on
  // <html> (e.g. font-size: 62.5%). Shadow DOM does not create a new
  // root for rem calculations — they always reference the document root.
  htmlFontSizeReset = document.createElement("style");
  htmlFontSizeReset.id = "readable-html-font-reset";
  htmlFontSizeReset.textContent = `html { font-size: initial !important; }`;
  document.head.appendChild(htmlFontSizeReset);

  // Opening before there is anything to focus puts focus on the dialog itself.
  // Focusing its first button would show that button's tooltip.
  dialog.showModal();
  readerDialog = dialog;

  flushSync(() => {
    reactRoot?.render(
      <ErrorBoundary onClose={onClose}>
        {article ? (
          <ReadableContent
            title={article.title || ""}
            content={DOMPurify.sanitize(article.content || "")}
            byline={article.byline || undefined}
            siteName={article.siteName || undefined}
            initialSettings={settings}
            onClose={onClose}
          />
        ) : (
          // Readability couldn't extract content — still open the overlay so
          // the user gets feedback rather than a silent no-op.
          <ReadableContent
            title=""
            content=""
            errorMessage="Couldn't extract article content from this page."
            initialSettings={settings}
            onClose={onClose}
          />
        )}
      </ErrorBoundary>,
    );
  });

  browserAPI.runtime
    .sendMessage({ action: "enterReaderMode" })
    .catch((err: unknown) =>
      console.warn("Failed to send enterReaderMode:", err),
    );
}

/**
 * Clone the document and run Readability on the clone. Returns `null`
 * when extraction fails.
 */
function parseArticle() {
  const documentClone = document.cloneNode(true) as Document;
  copyShadowCode(document, documentClone);
  normalizeCodeBlocks(documentClone);
  const reader = new Readability(documentClone);
  return reader.parse();
}

/**
 * Unmounts React and removes the container (which also removes the shadow DOM
 * and all its contents). To close the view, close the dialog instead, which
 * also returns focus to the page.
 */
function removeReadableView() {
  readerDialog = null;

  if (reactRoot) {
    reactRoot.unmount();
    reactRoot = null;
  }

  if (htmlFontSizeReset) {
    htmlFontSizeReset.remove();
    htmlFontSizeReset = null;
  }

  const container = document.getElementById("readable-container");
  if (container) {
    container.remove();
  }
}

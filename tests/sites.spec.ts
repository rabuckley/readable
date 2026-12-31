import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, openWithCode, reader, test } from "./fixtures";

const directory = path.join(import.meta.dirname, "sites");
const read = (file: string) => readFileSync(path.join(directory, file), "utf8");
const trimEnd = (code: string) => code.replace(/\n+$/, "");

// Sites the reader does not show correctly yet. Remove each one when it is fixed.
const broken: string[] = [];

for (const file of readdirSync(directory)) {
  if (!file.endsWith(".html")) continue;
  const site = path.basename(file, ".html");

  test(`code from ${site} is shown as on the site`, async ({
    page,
    extension,
  }) => {
    test.fail(broken.includes(site));
    await openWithCode(page, extension, read(file));
    const blocks = await reader(page).locator("pre").allInnerTexts();
    // Some sites put the line numbers in a block of their own, which is fine.
    const code = blocks.filter((block) => /[^\d\s]/.test(block));
    expect(code.map(trimEnd)).toEqual([trimEnd(read(`${site}.txt`))]);
  });
}

import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const base = process.env.STORYBOOK_URL;
assert.ok(base, "Set STORYBOOK_URL to this worktree's Storybook.");
const output = resolve(".openbot-build/side-thread-selection-e2e");
const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors: string[] = [];
const report = {
  passed: false,
  selectionReachedSideDraft: false,
  noAutomaticQuestion: false,
  answerStayedInSideChat: false,
  errors,
};
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
  page.on("pageerror", (error) => report.errors.push(error.message));
  await page.goto(`${base}/iframe.html?id=conversation-agent-threads--side-thread&viewMode=story&globals=locale:en`, {
    waitUntil: "commit",
  });
  const thread = page.locator('[data-thread-id="pricing"]');
  await thread.waitFor({ timeout: 90_000 });
  await thread.click();
  const selectedText = "Hire agents. Keep your data.";
  const threadMessages = page.getByRole("region", { name: "Thread Pricing page copy", exact: true });
  const message = threadMessages.getByText(selectedText, { exact: true });
  await message.waitFor({ timeout: 90_000 });
  await message.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }));
  });
  const ask = page.getByRole("button", { name: "Ask in side chat", exact: true });
  await ask.waitFor({ timeout: 15_000 });
  await ask.click();
  const draft = page.getByRole("textbox", { name: "Ask in side chat", exact: true });
  await draft.waitFor({ timeout: 15_000 });
  const quote = await draft.innerText();
  assert.ok(quote.includes(selectedText));
  assert.ok(quote.trimStart().startsWith(">"));
  report.selectionReachedSideDraft = true;
  const sideMessages = page.getByRole("region", { name: "Side chat messages", exact: true });
  assert.equal(await sideMessages.getByText("You asked:", { exact: false }).count(), 0);
  report.noAutomaticQuestion = true;
  await page.getByRole("button", { name: "Send to side chat", exact: true }).click();
  await sideMessages.getByText("You asked:", { exact: false }).waitFor({ timeout: 15_000 });
  assert.ok((await sideMessages.innerText()).includes(selectedText));
  assert.ok(await message.isVisible());
  report.answerStayedInSideChat = true;
  assert.deepEqual(report.errors, []);
  report.passed = true;
} finally {
  await browser.close();
  await mkdir(output, { recursive: true });
  await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2));
}
process.stdout.write(`${JSON.stringify(report)}\n`);

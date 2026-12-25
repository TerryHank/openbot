import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const base = process.env.STORYBOOK_URL;
assert.ok(base, "Set STORYBOOK_URL to this worktree's Storybook.");
const out = resolve(import.meta.dirname, "../.openbot-build/general-chat-rail-e2e");
const browser = await chromium.launch({ channel: "chrome", headless: true });
const report = { passed: false, logo: false, action: false, pending: false, appOpen: false, appSend: false };
try {
  const page = await browser.newPage({ locale: "en-US" });
  for (const entry of ["logo", "action"] as const) {
    await page.goto(`${base}/iframe.html?id=window-pagerail--general-chat-${entry}&viewMode=story&globals=locale:en`, {
      waitUntil: "commit",
    });
    const button = page.getByRole("button", { name: "General chat", exact: true });
    await button.waitFor({ state: "visible", timeout: 90000 });
    const opened = page.evaluate(
      () =>
        new Promise<boolean>((done, fail) => {
          const timeout = setTimeout(() => fail(new Error("General chat did not open.")), 15000);
          window.addEventListener(
            "general-chat-opened",
            () => {
              clearTimeout(timeout);
              done(true);
            },
            { once: true },
          );
        }),
    );
    await button.click();
    assert.equal(await opened, true);
    report[entry] = true;
  }
  await page.goto(`${base}/iframe.html?id=window-pagerail--general-chat-pending&viewMode=story&globals=locale:en`, {
    waitUntil: "commit",
  });
  const pending = page.getByRole("button", { name: "General chat", exact: true });
  await pending.waitFor({ state: "visible", timeout: 90000 });
  assert.equal(await pending.isDisabled(), true);
  report.pending = true;
  await page.goto(`${base}/iframe.html?id=app--playground&viewMode=story&globals=locale:en`, {
    waitUntil: "commit",
  });
  await page.getByRole("button", { name: "General chat", exact: true }).first().click();
  const draft = page.getByRole("textbox", { name: "Message General chat", exact: true });
  await draft.waitFor({ state: "visible", timeout: 90000 });
  report.appOpen = true;
  const message = "General app fixture message";
  await draft.fill(message);
  await draft.press("Enter");
  await page.locator("[data-selection-message-id]").filter({ hasText: message }).first().waitFor({
    state: "visible",
  });
  assert.equal(await draft.innerText(), "");
  report.appSend = true;
  report.passed = true;
} finally {
  await browser.close();
  await mkdir(out, { recursive: true });
  await writeFile(resolve(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.stdout.write(`${JSON.stringify(report)}\n`);

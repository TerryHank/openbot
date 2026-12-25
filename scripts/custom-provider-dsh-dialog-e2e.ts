import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const base = process.env.STORYBOOK_URL;
assert.ok(base, "Set STORYBOOK_URL to this worktree's running Storybook.");
const out = resolve(import.meta.dirname, "../.openbot-build/custom-provider-dsh-dialog-e2e");
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const report = { passed: false, selected: false, saved: false };
const page = await browser.newPage({ locale: "en-US" });
const errors: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
try {
  await page.goto(
    `${base}/iframe.html?id=conversation-customproviderdialog--dsh-first-endpoint&viewMode=story&globals=locale:en`,
    {
      waitUntil: "commit",
      timeout: 90000,
    },
  );
  await page.getByText("OpenCode", { exact: true }).click({ timeout: 90000 });
  await page.getByText("DeepSeek Harness", { exact: true }).click();
  report.selected = true;
  const submitted = page.evaluate(
    () =>
      new Promise<unknown>((done, fail) => {
        const timeout = setTimeout(() => fail(new Error("The DSH endpoint was not submitted.")), 30000);
        window.addEventListener(
          "dsh-endpoint-submitted",
          (event) => {
            clearTimeout(timeout);
            done(event instanceof CustomEvent ? event.detail : null);
          },
          { once: true },
        );
      }),
  );
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  const value = await submitted;
  assert.ok(value && typeof value === "object");
  assert.ok("harness" in value && value.harness === "acp");
  assert.ok("id" in value && value.id === "studio-local");
  assert.ok("models" in value && Array.isArray(value.models) && value.models.length === 2);
  report.saved = true;
  report.passed = true;
} catch (error) {
  await mkdir(out, { recursive: true });
  await writeFile(
    resolve(out, "failure.json"),
    JSON.stringify({ errors, body: await page.locator("body").innerText() }, null, 2),
  );
  throw error;
} finally {
  await browser.close();
  await mkdir(out, { recursive: true });
  await writeFile(resolve(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.stdout.write(`${JSON.stringify(report)}\n`);

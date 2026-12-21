import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Page } from "playwright-core";

const OUT = resolve(import.meta.dirname, "../.openbot-build/unread-jump-progress-e2e");
const STORY = "conversation-conversation--progress-reply-while-reading-long-history";
const SCROLL = ".conversation-scroll";
const ANSWER = '[data-chat-search-message="progress-reply-turn:assistant"]';
const PROGRESS = '[data-chat-search-message="progress-reply-turn:narration:0"]';
const FIRST = '[data-chat-search-message="reading-history-1"]';
const LAST = '[data-chat-search-message="reading-history-120"]';

const storybook = process.argv.find((arg) => arg.startsWith("--storybook="))?.slice("--storybook=".length);
assert.ok(storybook, "Pass --storybook=<url> with the URL that `bun run storybook` reports.");

interface Report {
  answerDrawnBeforeJump: boolean;
  answerInView: boolean;
  progressAboveAnswer: boolean;
  dividerAboveProgress: boolean;
  passed: boolean;
  error?: string;
}

const report: Report = {
  answerDrawnBeforeJump: false,
  answerInView: false,
  progressAboveAnswer: false,
  dividerAboveProgress: false,
  passed: false,
};

async function readToTop(page: Page): Promise<void> {
  const box = await page.locator(SCROLL).boundingBox();
  assert.ok(box, "The conversation is missing.");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let step = 0; step < 200; step += 1) {
    const atTop = await page.evaluate(
      ({ scroll, first }) => document.querySelector(first) !== null && document.querySelector(scroll)?.scrollTop === 0,
      { scroll: SCROLL, first: FIRST },
    );
    if (atTop) return;
    await page.mouse.wheel(0, -2_000);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(undefined))));
  }
  assert.fail("The chat did not reach its first message.");
}

async function inView(page: Page, selector: string): Promise<boolean> {
  return page.evaluate(
    ({ scroll, target }) => {
      const view = document.querySelector(scroll)?.getBoundingClientRect();
      const box = document.querySelector(target)?.getBoundingClientRect();
      return Boolean(view && box && box.top >= view.top && box.bottom <= view.bottom);
    },
    { scroll: SCROLL, target: selector },
  );
}

async function top(page: Page, selector: string): Promise<number | null> {
  return page.evaluate((target) => document.querySelector(target)?.getBoundingClientRect().top ?? null, selector);
}

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", args: ["--disable-smooth-scrolling"] });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 860 } });
  await page.goto(`${storybook}/iframe.html?id=${STORY}&viewMode=story`);
  await page.locator(`${SCROLL} ${LAST}`).waitFor();
  await readToTop(page);
  await page.locator(".unread-messages-jump").waitFor();
  report.answerDrawnBeforeJump = (await page.locator(ANSWER).count()) > 0;
  assert.equal(
    report.answerDrawnBeforeJump,
    false,
    "The unread answer is drawn before the jump, so the test is invalid.",
  );

  await page.locator(".unread-messages-jump").click();
  await page
    .waitForFunction(
      ({ scroll, target }) => {
        const view = document.querySelector(scroll)?.getBoundingClientRect();
        const box = document.querySelector(target)?.getBoundingClientRect();
        return Boolean(view && box && box.top >= view.top && box.bottom <= view.bottom);
      },
      { scroll: SCROLL, target: ANSWER },
      { timeout: 5_000 },
    )
    .catch(() => undefined);
  report.answerInView = await inView(page, ANSWER);
  await page.screenshot({ path: resolve(OUT, "after-jump.png") });
  const answerState = (await page.locator(ANSWER).count()) > 0 ? "drawn out of view" : "not drawn";
  assert.ok(report.answerInView, `The jump to unread messages did not open the unread answer: it is ${answerState}.`);

  const [dividerTop, progressTop, answerTop] = await Promise.all([
    top(page, ".unread-messages-divider"),
    top(page, PROGRESS),
    top(page, ANSWER),
  ]);
  report.progressAboveAnswer = progressTop !== null && answerTop !== null && progressTop < answerTop;
  report.dividerAboveProgress = dividerTop !== null && progressTop !== null && dividerTop < progressTop;
  assert.ok(report.progressAboveAnswer, "The progress update of the unread answer is not above the answer.");
  assert.ok(report.dividerAboveProgress, "The NEW line is not above the progress update of the unread answer.");
  report.passed = true;
} catch (cause) {
  report.error = cause instanceof Error ? cause.message : String(cause);
  throw cause;
} finally {
  writeFileSync(resolve(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  await browser.close();
}

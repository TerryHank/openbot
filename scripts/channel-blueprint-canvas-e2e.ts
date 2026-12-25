import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isChannelBlueprint } from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { chromium } from "playwright-core";
import { type OrgGraph, readGraph } from "../src/renderer/src/features/organization/organization-graph";

declare global {
  interface Window {
    recordChannelBlueprint: (kind: string, value: unknown) => Promise<void>;
  }
}
const base = process.env.STORYBOOK_URL;
assert.ok(base, "Set STORYBOOK_URL to this worktree's Storybook.");
const out = resolve(import.meta.dirname, "../.openbot-build/channel-blueprint-canvas-e2e");
const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors: string[] = [];
const report = {
  passed: false,
  portDrag: false,
  keyboardLink: false,
  nodeDrag: false,
  recipient: false,
  sharedUpdate: false,
  undoWhileSaving: false,
  errors,
};
const events: { graph: OrgGraph; persist: boolean }[] = [];
const savedCounts: number[] = [];
let recipient = "";
const listeners = new Set<() => void>();
function waitFor(check: () => boolean) {
  if (check()) return Promise.resolve();
  return new Promise<void>((done, fail) => {
    const timeout = setTimeout(() => {
      listeners.delete(listener);
      fail(new Error("Canvas event did not arrive."));
    }, 15000);
    const listener = () => {
      if (!check()) return;
      clearTimeout(timeout);
      listeners.delete(listener);
      done();
    };
    listeners.add(listener);
  });
}
try {
  const page = await browser.newPage({ viewport: { width: 700, height: 800 }, locale: "en-US" });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.exposeFunction("recordChannelBlueprint", (kind: string, value: unknown) => {
    if (kind === "graph") {
      assert.ok(isDynamicRecord(value));
      const graph = readGraph(JSON.stringify(value.graph));
      assert.ok(graph && typeof value.persist === "boolean");
      events.push({ graph, persist: value.persist });
    } else if (kind === "saved") {
      assert.ok(isChannelBlueprint(value));
      savedCounts.push(value.reduce((sum, step) => sum + step.inputs.length, 0));
    } else if (kind === "recipient") {
      assert.equal(typeof value, "string");
      if (typeof value === "string") recipient = value;
    }
    for (const listener of [...listeners]) listener();
  });
  await page.goto(`${base}/iframe.html?id=conversation-channel-blueprint--data-flow&viewMode=story&globals=locale:en`, {
    waitUntil: "commit",
    timeout: 90000,
  });
  const alpha = page.getByRole("button", { name: "Alpha Works on the shared channel goal.", exact: true });
  await alpha.waitFor({ state: "visible", timeout: 90000 });
  await page.evaluate(() => {
    for (const kind of ["graph", "saved", "recipient"])
      window.addEventListener(`channel-blueprint-${kind}`, (event) => {
        if (event instanceof CustomEvent) void window.recordChannelBlueprint(kind, event.detail);
      });
  });
  const beta = page.getByRole("button", { name: "Beta Works on the shared channel goal.", exact: true });
  const outlet = alpha.locator("..").getByRole("button", { name: "Drag to another agent to connect", exact: true });
  const inlet = beta.locator("..").getByRole("button", { name: "Connect to a source", exact: true });
  await page.getByRole("button", { name: "Hold saves", exact: true }).click();
  const start = await outlet.boundingBox();
  const end = await inlet.boundingBox();
  assert.ok(start && end);
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 12 });
  await page.mouse.up();
  await waitFor(() =>
    events.some(({ graph }) =>
      graph.edges.some((edge) => edge.from === "member-0" && edge.to === "member-1" && edge.kind === "flow"),
    ),
  );
  report.portDrag = true;
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByRole("button", { name: "Release saves", exact: true }).click();
  await waitFor(() => savedCounts.length === 2);
  assert.deepEqual(savedCounts, [1, 0]);
  report.undoWhileSaving = true;
  const first = events.at(-1)?.graph.nodes.find((node) => node.id === "member-0");
  assert.ok(first);
  const box = await alpha.boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 35, { steps: 10 });
  await page.mouse.up();
  await waitFor(() =>
    events.some(({ graph }) =>
      graph.nodes.some((node) => node.id === first.id && (node.x !== first.x || node.y !== first.y)),
    ),
  );
  report.nodeDrag = true;
  await beta.click();
  await waitFor(() => recipient === "beta");
  report.recipient = true;
  const keyboardPort = beta
    .locator("..")
    .getByRole("button", { name: "Drag to another agent to connect", exact: true });
  await keyboardPort.focus();
  await keyboardPort.press("Enter");
  const joiner = page.getByRole("button", { name: "Joiner Works on the shared channel goal.", exact: true });
  await joiner.focus();
  await joiner.press("Enter");
  await waitFor(() =>
    events.some(({ graph }) =>
      graph.edges.some((edge) => edge.kind === "flow" && edge.from === "member-1" && edge.to === "member-2"),
    ),
  );
  report.keyboardLink = true;
  await page.getByRole("button", { name: "Receive another window's saved flow", exact: true }).click();
  await waitFor(() =>
    events.some(
      ({ persist, graph }) =>
        !persist && graph.edges.filter((edge) => edge.kind === "flow" && edge.to === "member-2").length === 2,
    ),
  );
  report.sharedUpdate = true;
  assert.deepEqual(errors, []);
  report.passed = true;
} finally {
  await browser.close();
  await mkdir(out, { recursive: true });
  await writeFile(resolve(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.stdout.write(`${JSON.stringify(report)}\n`);

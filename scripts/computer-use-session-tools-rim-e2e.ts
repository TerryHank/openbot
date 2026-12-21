import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { type ComputerUseHighlightTarget, chooseTargets } from "../src/main/computer-use-target-window";
import { type ComputerUseAgentSession, CuaDriverActionTap } from "../src/main/cua-driver-action-tap";

const OUT = resolve(import.meta.dirname, "../.openbot-build/computer-use-session-tools-rim");
const AGENT = "agent-a";
const WINDOW = { window_id: 7, pid: 4242 };
const WAIT_LIMIT_MS = 5_000;
const WINDOWS = {
  windows: [
    {
      ...WINDOW,
      app_name: "Notepad",
      title: "notes.txt",
      bounds: { x: 100, y: 100, width: 800, height: 600 },
      z_index: 1,
      is_on_screen: true,
      on_current_space: true,
    },
  ],
};

type EndReply = "ok" | "refused" | "held";

interface CallArgs {
  window_id?: number;
  pid?: number;
  x?: number;
  y?: number;
  tab_id?: string;
  selector?: string;
}

interface Step {
  scenario: string;
  label: string;
  atSeconds: number;
  sessions: number;
  rimWindows: number[];
  expectedRim: boolean;
  pass: boolean;
}

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

async function until(read: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (Date.now() < deadline) {
    if (read()) return;
    await pause(5);
  }
  throw new Error(`Timed out: ${label}`);
}

function answer(name: string, endReply: EndReply): string {
  if (name === "end_session" && endReply === "refused")
    return JSON.stringify({ ok: false, error: "end_session did not end the session" });
  const structured = name === "end_session" ? { active: false } : name === "list_sessions" ? { sessions: [] } : {};
  return JSON.stringify({
    ok: true,
    result: { content: [{ type: "text", text: "ok" }], structuredContent: structured },
  });
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "rim-session-tools-"));
  const upstreamPath = join(dir, "up.sock");
  let endReply: EndReply = "ok";
  const heldEnds: Array<() => void> = [];
  const upstream = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at = buffer.indexOf("\n");
      while (at >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        at = buffer.indexOf("\n");
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        const reply = `${answer(parsed.name, endReply)}\n`;
        if (parsed.name === "end_session" && endReply === "held") heldEnds.push(() => socket.write(reply));
        else socket.write(reply);
      }
    });
  });
  await new Promise<void>((done) => upstream.listen(upstreamPath, done));

  let clock = 1_000_000;
  const tap = new CuaDriverActionTap(() => clock);
  const announced: Array<readonly ComputerUseAgentSession[]> = [];
  tap.onSessionsChanged((sessions) => announced.push(sessions));
  await Effect.runPromise(
    tap.listen({
      upstream: upstreamPath,
      tap: join(dir, "tap.sock"),
      agentAddress: (id) => join(dir, `agent-${id}.sock`),
    }),
  );
  const address = tap.addressFor(AGENT);
  if (!address) throw new Error("The tap gave no agent address.");

  const openClient = async () => {
    const socket: Socket = connect(address);
    await new Promise<void>((done) => socket.once("connect", done));
    const state = { answers: 0 };
    socket.on("data", (chunk) => {
      state.answers += chunk.toString("utf8").split("\n").filter(Boolean).length;
    });
    const send = (name: string, args: CallArgs) =>
      socket.write(`${JSON.stringify({ method: "call", name, args, session_id: "s-agent" })}\n`);
    const call = async (name: string, args: CallArgs) => {
      const before = state.answers;
      send(name, args);
      await until(() => state.answers > before, `answer for ${name}`);
    };
    return { socket, state, send, call };
  };
  const first = await openClient();
  const other = await openClient();

  const steps: Step[] = [];
  let previous = new Map<string, ComputerUseHighlightTarget>();
  let scenario = "";
  let startedAt = clock;
  let thread = 0;
  const begin = (name: string) => {
    if (thread > 0) tap.turnEnded(AGENT, `thread-${thread}`);
    thread += 1;
    tap.turnStarted(AGENT, `thread-${thread}`);
    previous = new Map();
    scenario = name;
    clock += 120_000;
    startedAt = clock;
  };
  const expectRim = (label: string, expectedRim: boolean) => {
    const sessions = tap.sessions();
    const chosen = chooseTargets({ windows: WINDOWS, sessions, ownPid: 1, previous, now: clock });
    previous = new Map(chosen.map((entry) => [entry.agentId, entry.target]));
    const rimWindows = chosen.map((entry) => entry.target.windowId);
    const pass = expectedRim ? rimWindows.includes(WINDOW.window_id) : rimWindows.length === 0;
    steps.push({
      scenario,
      label,
      atSeconds: (clock - startedAt) / 1000,
      sessions: sessions.length,
      rimWindows,
      expectedRim,
      pass,
    });
  };
  const click = () => first.call("click", { ...WINDOW, x: 20, y: 20 });

  begin("no calls after a click");
  await click();
  expectRim("after the click", true);
  clock += 30_000;
  expectRim("30 s later", true);
  clock += 31_000;
  expectRim("61 s after the click", false);

  begin("list_sessions does not keep the rim");
  await click();
  clock += 45_000;
  await first.call("list_sessions", {});
  expectRim("45 s after the click, after list_sessions", true);
  clock += 16_000;
  expectRim("61 s after the click", false);

  begin("a successful end_session takes the rim down");
  await click();
  expectRim("after the click", true);
  clock += 10_000;
  const announcedBefore = announced.length;
  await first.call("end_session", {});
  expectRim("after end_session", false);
  const trayCleared = announced.slice(announcedBefore).some((sessions) => sessions.length === 0);
  steps.push({
    scenario,
    label: "the tray is told that the session ended",
    atSeconds: (clock - startedAt) / 1000,
    sessions: tap.sessions().length,
    rimWindows: [],
    expectedRim: false,
    pass: trayCleared,
  });
  clock += 1_000;
  await click();
  expectRim("the next click shows the rim again", true);

  begin("a refused end_session keeps the rim");
  endReply = "refused";
  await click();
  clock += 10_000;
  await first.call("end_session", {});
  expectRim("after the refused end_session", true);
  endReply = "ok";

  begin("browser calls still keep the rim");
  await click();
  expectRim("after the click", true);
  clock += 45_000;
  await first.call("browser_click", { tab_id: "tab-1", selector: "#save" });
  clock += 16_000;
  expectRim("61 s after the click, 16 s after browser_click", true);

  begin("a call after end_session keeps the rim");
  endReply = "held";
  await click();
  clock += 10_000;
  first.send("end_session", {});
  await until(() => heldEnds.length === 1, "the held end_session");
  clock += 1_000;
  await other.call("click", { ...WINDOW, x: 40, y: 40 });
  const before = first.state.answers;
  heldEnds.shift()?.();
  await until(() => first.state.answers > before, "the late end_session answer");
  expectRim("after the late end_session answer", true);

  begin("a call in the same millisecond as end_session keeps the rim");
  await click();
  clock += 10_000;
  first.send("end_session", {});
  await until(() => heldEnds.length === 1, "the held end_session");
  await other.call("click", { ...WINDOW, x: 60, y: 60 });
  const answersBeforeEnd = first.state.answers;
  heldEnds.shift()?.();
  await until(() => first.state.answers > answersBeforeEnd, "the end_session answer");
  expectRim("after the end_session answer", true);
  endReply = "ok";

  const failed = steps.filter((step) => !step.pass);
  mkdirSync(OUT, { recursive: true });
  const report = { passed: failed.length === 0, steps };
  writeFileSync(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  const lines = steps.map(
    (step) => `${step.pass ? "PASS" : "FAIL"} ${step.scenario}: ${step.label} (rim ${JSON.stringify(step.rimWindows)})`,
  );
  process.stdout.write(`${lines.join("\n")}\nReport: ${join(OUT, "report.json")}\n`);

  first.socket.destroy();
  other.socket.destroy();
  await Effect.runPromise(tap.close());
  upstream.close();
  await rm(dir, { recursive: true, force: true });
  process.exit(failed.length === 0 ? 0 : 1);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exit(1);
});

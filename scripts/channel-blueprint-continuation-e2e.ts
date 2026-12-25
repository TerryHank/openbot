import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type AgentSummary,
  type ChannelBlueprintStep,
  parseChannelCommand,
  parseChannelThreadCommand,
} from "@openbot/contracts/ipc";
import { CHANNEL_ROUTES } from "@openbot/contracts/team-protocol/channels-v1";
import { teamSideRouteCodec } from "@openbot/contracts/team-protocol/side-routes";
import { Effect } from "effect";
import { ChannelImages } from "../src/backend/channel-images";
import { ChannelService } from "../src/backend/channel-service";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { MailboxStore } from "../src/backend/mailbox-store";
import { OpenBotDatabase } from "../src/backend/openbot-database";

if (process.argv[2] !== "--child") {
  const directory = await mkdtemp(join(tmpdir(), "openbot-blueprint-continuation-"));
  let code = 1;
  try {
    const child = spawn(process.execPath, [import.meta.filename, "--child", directory], { stdio: "inherit" });
    code = await new Promise<number>((done, fail) => {
      child.once("error", fail);
      child.once("exit", (result) => done(result ?? 1));
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  process.exit(code);
}
const directoryArgument = process.argv[3];
assert.ok(
  directoryArgument &&
    resolve(dirname(directoryArgument)) === resolve(tmpdir()) &&
    basename(directoryArgument).startsWith("openbot-blueprint-continuation-"),
);
const directory = directoryArgument;
const out = resolve(import.meta.dirname, "../.openbot-build/channel-blueprint-continuation-e2e");
const person = { id: "blueprint-continuation-owner", name: "Owner" };
const plan: ChannelBlueprintStep[] = [
  { agentId: "alpha", inputs: [] },
  { agentId: "beta", inputs: [] },
  { agentId: "joiner", inputs: ["alpha", "beta"] },
];
const agents: AgentSummary[] = plan.map(({ agentId }) => ({
  id: agentId,
  name: agentId,
  title: "",
  description: "Works on the channel goal.",
  notifications: false,
  provider: "codex",
  model: "fixture-model",
  reasoningEffort: "low",
  threadId: null,
  workspacePath: directory,
  preview: "",
  updatedAt: null,
  avatarSeed: agentId,
  avatarHue: null,
  avatarUrl: null,
}));
let database = new OpenBotDatabase(directory);
const errors: string[] = [];
let routingAnswer: (() => string) | undefined;
function open() {
  const mailbox = new MailboxStore(directory, join(directory, "shared"), database);
  const service = new ChannelService(database, mailbox, new ChannelImages(join(directory, "images")), {
    agents: () => agents,
    generate: () =>
      Effect.sync(() => {
        report.routingCalls++;
        assert.ok(routingAnswer, "An unexpected routing request ran.");
        return routingAnswer();
      }),
    schedule: () => undefined,
    interrupt: () => Effect.void,
    busy: () => false,
    steersWhenBusy: () => true,
    changed: () => undefined,
    error: (error) => errors.push(error instanceof Error ? error.message : String(error)),
  });
  return { mailbox, service };
}
let { mailbox, service } = open();
const report = {
  passed: false,
  runningCorrection: false,
  unavailablePeer: false,
  pausedResume: false,
  graphResume: false,
  inheritedThreads: false,
  restart: false,
  routingCalls: 0,
  realModelCalls: 0,
  routedStop: false,
  routedNewWork: false,
  routedCorrection: false,
  routingFallback: false,
  pendingRestart: false,
  unknownRoutingMember: false,
  legacyPlanHidden: false,
};
const command = (input: Parameters<typeof parseChannelCommand>[0], unusableAgentIds = new Set<string>()) =>
  runCauseEffect(service.command(parseChannelCommand(input), { ...person, unusableAgentIds }));
async function create(blueprint: ChannelBlueprintStep[] | undefined) {
  const channelId = randomUUID();
  await command({
    type: "save",
    operationId: randomUUID(),
    channelId,
    blueprint,
    draft: {
      name: "Continuation fixture",
      title: "",
      instructions: "",
      members: agents.map(({ id }) => ({ agentId: id })),
      leadAgentId: "alpha",
    },
  });
  return channelId;
}
function send(channelId: string, text: string, recipientAgentId: string | null, blocked = new Set<string>()) {
  return command(
    {
      type: "send",
      channelId,
      operationId: randomUUID(),
      text,
      recipientAgentId,
      replyToMessageId: null,
      attachmentDraftIds: [],
    },
    blocked,
  );
}
async function assignment(channelId: string, agentId: string) {
  const deadline = performance.now() + 5000;
  for (;;) {
    const found = service.store
      .assignments(channelId)
      .find((row) => row.agentId === agentId && row.state !== "completed");
    if (found) return found;
    assert.ok(performance.now() < deadline, "The fixture assignment did not start.");
    await new Promise<void>((done) => setImmediate(done));
  }
}
try {
  await Effect.runPromise(database.initialize());
  await Effect.runPromise(mailbox.initialize());
  for (const blocked of [false, true]) {
    const channelId = await create(plan);
    await send(channelId, "Check this item.", "alpha");
    const task = service.store.tasks(channelId)[0];
    assert.ok(task);
    const run = await assignment(channelId, "alpha");
    service.store.update(service.store.get(channelId), {
      tasks: [{ ...task, state: "running" }],
      assignments: [{ ...run, state: "running", turnId: randomUUID() }],
    });
    await send(channelId, "Use the revised measurements.", null, new Set(blocked ? ["beta"] : []));
    const tasks = service.store.tasks(channelId);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]?.id, task.id);
    assert.ok(tasks[0] && tasks[0].revision > task.revision);
    if (blocked) report.unavailablePeer = true;
    else report.runningCorrection = true;
    service.store.update(service.store.get(channelId), {
      tasks: service.store.tasks(channelId).map((task) => ({ ...task, state: "completed" })),
      assignments: service.store.assignments(channelId).map((row) => ({ ...row, state: "completed" })),
    });
    await runCauseEffect(service.wake(channelId));
  }
  const pausedId = await create(plan);
  await send(pausedId, "Check the paused item.", "alpha");
  const paused = service.store.tasks(pausedId)[0];
  assert.ok(paused);
  const run = await assignment(pausedId, "alpha");
  service.store.update(service.store.get(pausedId), {
    tasks: [{ ...paused, state: "paused" }],
    assignments: [{ ...run, state: "completed" }],
  });
  await send(pausedId, "continue", null);
  assert.equal(service.store.tasks(pausedId).length, 1);
  assert.equal(service.store.tasks(pausedId)[0]?.id, paused.id);
  report.pausedResume = true;
  service.store.update(service.store.get(pausedId), {
    tasks: service.store.tasks(pausedId).map((task) => ({ ...task, state: "completed" })),
    assignments: service.store.assignments(pausedId).map((row) => ({ ...row, state: "completed" })),
  });
  const graphId = await create(plan);
  await send(graphId, "Run both measurements and then combine them.", null);
  const graphTasks = service.store.tasks(graphId);
  assert.equal(graphTasks.length, 3);
  service.store.update(service.store.get(graphId), {
    tasks: graphTasks.map((task) => ({ ...task, state: "paused" })),
    assignments: service.store.assignments(graphId).map((row) => ({ ...row, state: "completed" })),
  });
  await send(graphId, "continue", null);
  const resumedGraph = service.store.tasks(graphId);
  assert.deepEqual(resumedGraph.map((task) => task.id).sort(), graphTasks.map((task) => task.id).sort());
  for (const before of graphTasks) {
    assert.deepEqual(resumedGraph.find((task) => task.id === before.id)?.dependencies, before.dependencies);
  }
  assert.equal(resumedGraph.find((task) => task.ownerAgentId === "joiner")?.dependencies.length, 2);
  assert.ok(!service.store.assignments(graphId).some((row) => row.agentId === "joiner" && row.state !== "completed"));
  report.graphResume = true;
  assert.equal(report.routingCalls, 0);
  async function routed(done: () => boolean) {
    const deadline = performance.now() + 5000;
    while (!done()) {
      assert.ok(performance.now() < deadline, "The routed blueprint request did not settle.");
      await new Promise<void>((wake) => setImmediate(wake));
    }
  }
  const routedId = await create(plan);
  await send(routedId, "Run the two measurements and combine them.", null);
  const routedTasks = service.store.tasks(routedId);
  assert.equal(routedTasks.length, 3);
  routingAnswer = () => JSON.stringify({ taskIds: routedTasks.map((task) => task.id), message: "stop" });
  await send(routedId, "Please pause the measurements for now.", null);
  await routed(() => service.store.tasks(routedId).some((task) => task.state === "cancelled"));
  assert.equal(report.routingCalls, 1);
  const stoppedGraph = service.store.tasks(routedId).filter((task) => task.blueprint);
  assert.deepEqual(stoppedGraph.map((task) => task.id).sort(), routedTasks.map((task) => task.id).sort());
  for (const before of routedTasks) {
    assert.deepEqual(stoppedGraph.find((task) => task.id === before.id)?.dependencies, before.dependencies);
  }
  report.routedStop = true;
  const previousIds = new Set(service.store.tasks(routedId).map((task) => task.id));
  routingAnswer = () => JSON.stringify({ agentIds: ["alpha"] });
  await send(routedId, "Start a separate calculation.", null);
  await routed(
    () => service.store.tasks(routedId).filter((task) => !previousIds.has(task.id) && task.blueprint).length === 3,
  );
  assert.equal(report.routingCalls, 2);
  const fresh = service.store.tasks(routedId).filter((task) => !previousIds.has(task.id));
  assert.equal(fresh.length, 3);
  assert.equal(fresh.find((task) => task.ownerAgentId === "joiner")?.dependencies.length, 2);
  assert.ok(fresh.every((task) => task.pendingBlueprint === undefined));
  assert.deepEqual(service.store.get(routedId).blueprint, plan);
  report.routedNewWork = true;
  const transientId = await create(undefined);
  await command({
    type: "send",
    operationId: randomUUID(),
    channelId: transientId,
    text: "Compare two sources.",
    recipientAgentId: null,
    replyToMessageId: null,
    attachmentDraftIds: [],
    blueprint: plan,
  });
  const transientTasks = service.store.tasks(transientId);
  const receiver = transientTasks.find((task) => task.ownerAgentId === "joiner");
  assert.ok(receiver);
  assert.equal(service.store.get(transientId).blueprint, undefined);
  routingAnswer = () => JSON.stringify({ taskIds: [receiver.id], message: "correction" });
  await send(transientId, "Put the combined result within ten words.", null);
  await routed(() => service.store.task(transientId, receiver.id)?.revision !== receiver.revision);
  assert.equal(report.routingCalls, 3);
  assert.deepEqual(service.store.task(transientId, receiver.id)?.dependencies, receiver.dependencies);
  assert.equal(service.store.tasks(transientId).filter((task) => task.blueprint).length, 3);
  report.routedCorrection = true;
  const fallbackId = await create(plan);
  await send(fallbackId, "Compare two sources for the fallback fixture.", null);
  const fallbackBefore = new Set(service.store.tasks(fallbackId).map((task) => task.id));
  routingAnswer = () => "not a JSON routing answer";
  await send(fallbackId, "A separate request with an unreadable routing answer.", null);
  await routed(() =>
    service.store.tasks(fallbackId).some((task) => !fallbackBefore.has(task.id) && task.ownerAgentId !== null),
  );
  const fallback = service.store.tasks(fallbackId).filter((task) => !fallbackBefore.has(task.id));
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0]?.ownerAgentId, "alpha");
  assert.equal(fallback[0]?.pendingBlueprint, undefined);
  assert.ok(!fallback[0]?.blueprint);
  assert.equal(report.routingCalls, 4);
  report.routingFallback = true;
  const unknownBefore = new Set(service.store.tasks(fallbackId).map((task) => task.id));
  routingAnswer = () => JSON.stringify({ agentIds: ["missing-member"] });
  await send(fallbackId, "Another separate request with an unknown routing member.", null);
  await routed(() =>
    service.store.tasks(fallbackId).some((task) => !unknownBefore.has(task.id) && task.ownerAgentId !== null),
  );
  const unknown = service.store.tasks(fallbackId).filter((task) => !unknownBefore.has(task.id));
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]?.ownerAgentId, "alpha");
  assert.ok(!unknown[0]?.blueprint);
  assert.equal(report.routingCalls, 5);
  report.unknownRoutingMember = true;
  routingAnswer = undefined;
  const inherited: { parent: string; threads: string[] }[] = [];
  for (const initial of [undefined, plan]) {
    const parent = await create(initial);
    const threads = [randomUUID(), randomUUID()];
    for (const threadId of threads) {
      await runCauseEffect(
        service.threadCommand(
          parseChannelThreadCommand({
            type: "create",
            operationId: randomUUID(),
            threadId,
            channelId: parent,
            title: "Branch fixture",
          }),
          person,
        ),
      );
    }
    const revised = [
      { agentId: "alpha", inputs: [] },
      { agentId: "beta", inputs: ["alpha"] },
      { agentId: "joiner", inputs: ["beta"] },
    ];
    await assert.rejects(
      command({ type: "set-blueprint", operationId: randomUUID(), channelId: threads[0], blueprint: revised }),
    );
    assert.deepEqual(service.store.get(parent).blueprint, initial);
    await command({ type: "set-blueprint", operationId: randomUUID(), channelId: parent, blueprint: revised });
    for (const threadId of threads) {
      assert.deepEqual(service.store.get(threadId).blueprint, revised);
      await send(threadId, "Run the revised branch flow.", null);
      const tasks = service.store.tasks(threadId);
      assert.equal(tasks.length, 3);
      assert.deepEqual(tasks.find((task) => task.ownerAgentId === "beta")?.dependencies, [
        tasks.find((task) => task.ownerAgentId === "alpha")?.id,
      ]);
      assert.deepEqual(tasks.find((task) => task.ownerAgentId === "joiner")?.dependencies, [
        tasks.find((task) => task.ownerAgentId === "beta")?.id,
      ]);
      assert.equal(service.store.messages(threadId).length, 1);
    }
    assert.equal(service.store.messages(parent).length, 0);
    inherited.push({ parent, threads });
  }
  report.inheritedThreads = true;
  const pendingChannel = await create(plan);
  await runCauseEffect(service.stop());
  const pendingId = randomUUID();
  const requestId = randomUUID();
  const pending = {
    ...receiver,
    id: pendingId,
    channelId: pendingChannel,
    rootTaskId: pendingId,
    ownerAgentId: null,
    requestMessageId: requestId,
    instruction: "Run a queued report after the database reload.",
    sourceMessageIds: [requestId],
    dependencies: [],
    blueprint: false,
    pendingBlueprint: plan,
    state: "queued" as const,
  };
  service.store.update(service.store.get(pendingChannel), {
    tasks: [pending],
    messages: [
      {
        id: requestId,
        channelId: pendingChannel,
        taskId: pendingId,
        author: { kind: "member", id: person.id, name: person.name },
        sequence: 0,
        superseded: false,
        message: {
          id: requestId,
          author: "user",
          text: pending.instruction,
          status: "completed",
          createdAt: "2026-12-25T00:00:00Z",
        },
      },
    ],
  });
  const codec = teamSideRouteCodec(CHANNEL_ROUTES.read);
  assert.ok(codec);
  const pendingPage = service.store.page(pendingChannel);
  for (const enabled of [false, true]) {
    const body = JSON.stringify(codec.response(CHANNEL_ROUTES.read, 200, pendingPage, { channelBlueprint: enabled }));
    assert.ok(!body.includes('"pendingBlueprint"'));
    if (!enabled) assert.ok(!body.includes('"blueprint"'));
  }
  report.legacyPlanHidden = true;
  database.close();
  database = new OpenBotDatabase(directory);
  ({ mailbox, service } = open());
  await Effect.runPromise(database.initialize());
  await Effect.runPromise(mailbox.initialize());
  for (const { parent, threads } of inherited) {
    for (const thread of threads) {
      assert.deepEqual(service.store.get(thread).blueprint, service.store.get(parent).blueprint);
      assert.equal(service.store.tasks(thread).length, 3);
      assert.equal(service.store.messages(thread).length, 1);
    }
    assert.equal(service.store.messages(parent).length, 0);
  }
  report.restart = true;
  assert.deepEqual(service.store.task(pendingChannel, pending.id)?.pendingBlueprint, plan);
  routingAnswer = () => JSON.stringify({ agentIds: ["alpha"] });
  await runCauseEffect(service.wake(pendingChannel));
  await routed(
    () =>
      service.store.tasks(pendingChannel).filter((task) => task.requestMessageId === pending.requestMessageId)
        .length === 3,
  );
  const restored = service.store
    .tasks(pendingChannel)
    .filter((task) => task.requestMessageId === pending.requestMessageId);
  assert.equal(restored.length, 3);
  assert.ok(restored.every((task) => task.blueprint && task.pendingBlueprint === undefined));
  assert.equal(restored.find((task) => task.ownerAgentId === "joiner")?.dependencies.length, 2);
  assert.equal(report.routingCalls, 6);
  report.pendingRestart = true;
  assert.deepEqual(errors, []);
  report.passed = true;
} finally {
  await runCauseEffect(service.stop());
  database.close();
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.stdout.write(`${JSON.stringify(report)}\n`);

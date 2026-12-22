import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type AgentSummary, CHANNEL_BLUEPRINT_CAPABILITY, parseChannelCommand } from "@openbot/contracts/ipc";
import { CHANNEL_ROUTES } from "@openbot/contracts/team-protocol/channels-v1";
import { teamSideRouteCodec } from "@openbot/contracts/team-protocol/side-routes";
import { Effect } from "effect";
import { ChannelImages } from "../src/backend/channel-images";
import { ChannelService } from "../src/backend/channel-service";
import type { ChannelAssignment } from "../src/backend/channel-store";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { MailboxStore } from "../src/backend/mailbox-store";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { blueprint, type OrgGraph } from "../src/renderer/src/features/organization/organization-graph";

if (process.argv[2] !== "--child") {
  const directory = await mkdtemp(join(tmpdir(), "openbot-peer-blueprint-e2e-"));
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
const directory = process.argv[3] ?? "";
assert.ok(
  directory &&
    resolve(dirname(directory)) === resolve(tmpdir()) &&
    basename(directory).startsWith("openbot-peer-blueprint-e2e-"),
);
const out = resolve(import.meta.dirname, "../.openbot-build/channel-peer-blueprint-e2e");
const person = { id: "peer-e2e-member", name: "Owner" };
const agents: AgentSummary[] = ["alpha", "beta", "joiner", "isolated"].map((id) => ({
  id,
  name: id,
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
  avatarSeed: id,
  avatarHue: null,
  avatarUrl: null,
}));
let database = new OpenBotDatabase(directory);
let mailbox = new MailboxStore(directory, join(directory, "shared"), database);
let service = makeService();
const errors: string[] = [];
const report = {
  passed: false,
  disconnected: false,
  persisted: false,
  legacy: false,
  parallel: 0,
  joinedInputs: false,
  restart: false,
  directed: false,
  invalid: false,
  roster: false,
  errors,
};
function makeService(): ChannelService {
  return new ChannelService(database, mailbox, new ChannelImages(join(directory, "channel-images")), {
    agents: () => agents,
    generate: () => Effect.die(new Error("No routing model is required for a saved blueprint.")),
    schedule: () => undefined,
    interrupt: () => Effect.void,
    busy: () => false,
    changed: () => undefined,
    error: (error) => {
      errors.push(error instanceof Error ? error.message : String(error));
    },
  });
}
function graph(ids: string[], edges: { from: string; to: string; kind: "flow" }[]): OrgGraph {
  return { nodes: ids.map((agentId, index) => ({ id: agentId, agentId, x: 200 * index, y: 0 })), edges };
}
async function until<T>(sample: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = sample();
    if (value !== undefined) return value;
    assert.ok(Date.now() < deadline, `Timed out waiting for ${what}.`);
    await new Promise<void>((done) => setImmediate(done));
  }
}
const active = (row: ChannelAssignment) => ["starting", "running", "queued"].includes(row.state);
try {
  await Effect.runPromise(database.initialize());
  await Effect.runPromise(mailbox.initialize());
  const channelId = randomUUID();
  const plan = blueprint(
    graph(
      ["alpha", "beta", "joiner"],
      [
        { from: "alpha", to: "joiner", kind: "flow" },
        { from: "beta", to: "joiner", kind: "flow" },
      ],
    ),
  );
  const draft = {
    name: "Peer fixture",
    title: "",
    instructions: "Compare two measurements.",
    members: agents.slice(0, 3).map((agent) => ({ agentId: agent.id })),
    leadAgentId: null,
  };
  await runCauseEffect(
    service.command(
      parseChannelCommand({ type: "save", channelId, operationId: randomUUID(), draft, blueprint: plan }),
      person,
    ),
  );
  assert.deepEqual(service.store.get(channelId).blueprint, plan);
  report.persisted = true;

  const independent = blueprint(graph(["alpha", "beta"], []));
  assert.deepEqual(independent, [
    { agentId: "alpha", inputs: [] },
    { agentId: "beta", inputs: [] },
  ]);
  const detached = blueprint(graph(["alpha", "beta", "isolated"], [{ from: "alpha", to: "beta", kind: "flow" }]));
  assert.deepEqual(
    detached.find((step) => step.agentId === "isolated"),
    { agentId: "isolated", inputs: [] },
  );
  report.disconnected = true;

  const codec = teamSideRouteCodec(CHANNEL_ROUTES.command);
  assert.ok(codec);
  const update = { type: "set-blueprint", channelId, operationId: randomUUID(), blueprint: plan };
  const wire = codec.request(CHANNEL_ROUTES.command, update, { channelBlueprint: true });
  assert.equal(parseChannelCommand(wire).type, "set-blueprint");
  assert.throws(() => codec.request(CHANNEL_ROUTES.command, update));
  const channel = service.store.get(channelId);
  assert.ok(!JSON.stringify(codec.response(CHANNEL_ROUTES.command, 200, channel)).includes('"blueprint"'));
  assert.ok(
    JSON.stringify(codec.response(CHANNEL_ROUTES.command, 200, channel, { channelBlueprint: true })).includes(
      '"blueprint"',
    ),
  );
  report.legacy = true;

  for (const invalid of [
    [],
    [{ agentId: "alpha", inputs: ["alpha"] }],
    [
      { agentId: "alpha", inputs: ["beta"] },
      { agentId: "beta", inputs: ["alpha"] },
    ],
    [{ agentId: "alpha", inputs: ["missing"] }],
  ]) {
    assert.throws(() => parseChannelCommand({ ...update, blueprint: invalid }));
  }
  await assert.rejects(
    runCauseEffect(
      service.command(parseChannelCommand({ ...update, blueprint: [{ agentId: "outside", inputs: [] }] }), person),
    ),
  );
  report.invalid = true;

  const send = parseChannelCommand({
    type: "send",
    channelId,
    operationId: randomUUID(),
    text: "Compare the two measurements.",
    recipientAgentId: null,
    replyToMessageId: null,
    attachmentDraftIds: [],
  });
  await runCauseEffect(service.command(send, person));
  await runCauseEffect(service.command(send, person));
  const tasks = service.store.tasks(channelId);
  assert.equal(tasks.length, 3);
  const taskOf = (id: string) => {
    const task = tasks.find((task) => task.ownerAgentId === id);
    assert.ok(task);
    return task;
  };
  const assignment = (id: string) =>
    service.store.assignments(channelId).find((row) => row.agentId === id && active(row));
  const receiverTask = taskOf("joiner");
  assert.deepEqual(new Set(receiverTask.dependencies), new Set([taskOf("alpha").id, taskOf("beta").id]));
  await until(() => assignment("alpha"), "alpha");
  await until(() => assignment("beta"), "beta");
  assert.equal(assignment("joiner"), undefined);
  report.parallel = service.store.assignments(channelId).filter(active).length;
  assert.equal(report.parallel, 2);
  for (const id of ["beta", "alpha"]) {
    const task = taskOf(id);
    const run = assignment(id);
    assert.ok(run);
    const messageId = randomUUID();
    service.store.update(service.store.get(channelId), {
      tasks: [{ ...task, state: "completed" }],
      assignments: [{ ...run, state: "completed" }],
      messages: [
        {
          id: messageId,
          channelId,
          taskId: task.id,
          author: { kind: "agent", id, name: id },
          sequence: 0,
          superseded: false,
          message: {
            id: messageId,
            author: "assistant",
            text: `MEASUREMENT_${id.toUpperCase()}_COMPLETE`,
            createdAt: new Date().toISOString(),
            status: "completed",
          },
        },
      ],
    });
    await runCauseEffect(service.wake(channelId));
    if (id === "beta") {
      assert.equal(assignment("joiner"), undefined);
      const message = service.store.message(channelId, messageId);
      assert.ok(message);
      service.store.saveSummary(channelId, {
        version: 1,
        throughSequence: message.sequence,
        text: "The first result was recorded.",
      });
    }
  }
  const receiver = await until(() => assignment("joiner"), "joiner");
  assert.ok(receiver.deliveryId);
  const delivery = mailbox.getDelivery(receiver.deliveryId);
  assert.ok(delivery);
  const packet = await runCauseEffect(service.prepare(delivery));
  assert.ok(packet);
  for (const id of ["ALPHA", "BETA"]) assert.equal(packet.text.split(`MEASUREMENT_${id}_COMPLETE`).length, 2);
  report.joinedInputs = true;

  const directId = randomUUID();
  await runCauseEffect(
    service.command(
      parseChannelCommand({ type: "save", channelId: directId, operationId: randomUUID(), draft, blueprint: plan }),
      person,
    ),
  );
  await runCauseEffect(
    service.command(
      parseChannelCommand({
        ...send,
        channelId: directId,
        operationId: randomUUID(),
        text: "Only alpha: check this item.",
        recipientAgentId: "alpha",
      }),
      person,
    ),
  );
  assert.deepEqual(
    service.store.tasks(directId).map((task) => task.ownerAgentId),
    ["alpha"],
  );
  const beforeUnknownMention = new Set(service.store.tasks(directId).map((task) => task.id));
  await runCauseEffect(
    service.command(
      parseChannelCommand({
        ...send,
        channelId: directId,
        operationId: randomUUID(),
        text: "@unknown-member Check this item.",
        recipientAgentId: null,
      }),
      person,
    ),
  );
  assert.ok(
    service.store
      .tasks(directId)
      .filter((task) => !beforeUnknownMention.has(task.id))
      .every((task) => !task.blueprint),
  );
  report.directed = true;

  const revised = service.store.get(directId);
  await runCauseEffect(
    service.command(
      parseChannelCommand({
        type: "save",
        channelId: directId,
        operationId: randomUUID(),
        update: true,
        draft: { ...draft, name: revised.name, members: [{ agentId: "alpha" }, { agentId: "joiner" }] },
      }),
      person,
    ),
  );
  assert.deepEqual(service.store.get(directId).blueprint, [
    { agentId: "alpha", inputs: [] },
    { agentId: "joiner", inputs: ["alpha"] },
  ]);
  report.roster = true;
  service.removeDeletedMembers(new Set(["alpha"]));
  assert.deepEqual(service.store.get(channelId).blueprint, [{ agentId: "alpha", inputs: [] }]);
  assert.deepEqual(service.store.get(directId).blueprint, [{ agentId: "alpha", inputs: [] }]);
  const saved = service.store.get(channelId).blueprint;
  await runCauseEffect(service.stop());
  database.close();
  database = new OpenBotDatabase(directory);
  mailbox = new MailboxStore(directory, join(directory, "shared"), database);
  service = makeService();
  await Effect.runPromise(database.initialize());
  assert.deepEqual(service.store.get(channelId).blueprint, saved);
  report.restart = true;
  assert.deepEqual(errors, []);
  report.passed = true;
} finally {
  await runCauseEffect(service.stop());
  database.close();
  await mkdir(out, { recursive: true });
  await writeFile(
    join(out, "report.json"),
    `${JSON.stringify({ ...report, capability: CHANNEL_BLUEPRINT_CAPABILITY }, null, 2)}\n`,
  );
}
process.stdout.write(`${JSON.stringify(report)}\n`);

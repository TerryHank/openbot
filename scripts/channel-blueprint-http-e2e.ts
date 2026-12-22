import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type AgentSummary,
  CHANNEL_BLUEPRINT_CAPABILITY,
  CHANNEL_CHATS_CAPABILITY,
  type ChannelCommand,
  decodeChannel,
  decodeChannelPage,
} from "@openbot/contracts/ipc";
import { CHANNEL_ROUTES } from "@openbot/contracts/team-protocol/channels-v1";
import { teamSideRouteCodec } from "@openbot/contracts/team-protocol/side-routes";
import { Effect } from "effect";
import { ChannelImages } from "../src/backend/channel-images";
import { ChannelService } from "../src/backend/channel-service";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { MailboxStore } from "../src/backend/mailbox-store";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { HttpError } from "../src/main/team-api/http-error";
import { routeChannels } from "../src/main/team-api/route-channels";

if (process.argv[2] !== "--child") {
  const directory = await mkdtemp(join(tmpdir(), "openbot-blueprint-http-e2e-"));
  let code = 1;
  try {
    const child = spawn(
      process.execPath,
      [
        "--preload",
        resolve(import.meta.dirname, "team-api-routes-e2e-electron.mjs"),
        import.meta.filename,
        "--child",
        directory,
      ],
      { stdio: "inherit" },
    );
    code = await new Promise<number>((done, fail) => {
      child.once("error", fail);
      child.once("exit", (result) => done(result ?? 1));
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  process.exit(code);
}
const directory = process.argv[3];
assert.ok(
  directory &&
    resolve(dirname(directory)) === resolve(tmpdir()) &&
    basename(directory).startsWith("openbot-blueprint-http-e2e-"),
);
const out = resolve(import.meta.dirname, "../.openbot-build/channel-blueprint-http-e2e");
const agents: AgentSummary[] = ["alpha", "beta", "joiner"].map((id) => ({
  id,
  name: id,
  title: "",
  description: "",
  notifications: false,
  provider: "codex",
  model: "fixture",
  reasoningEffort: "low",
  threadId: null,
  workspacePath: directory,
  preview: "",
  updatedAt: null,
  avatarSeed: id,
  avatarHue: null,
  avatarUrl: null,
}));
const database = new OpenBotDatabase(directory);
const mailbox = new MailboxStore(directory, join(directory, "shared"), database);
const service = new ChannelService(database, mailbox, new ChannelImages(join(directory, "images")), {
  agents: () => agents,
  generate: () => Effect.die(new Error("No model runs in this fixture.")),
  schedule: () => undefined,
  interrupt: () => Effect.void,
  busy: () => false,
  changed: () => undefined,
  error: (error) => {
    throw error;
  },
});
function unused(): never {
  throw new Error("An unrelated channel setting ran.");
}
const report = {
  passed: false,
  requests: 0,
  stored: false,
  legacy: false,
  denied: false,
  invalid: false,
  sharedSend: false,
};
const server = createServer((request, response) => {
  report.requests++;
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const enabled = request.headers["x-e2e-enabled"] !== "0";
  const blocked = request.headers["x-e2e-blocked"] === "1";
  void routeChannels(
    {
      request,
      response,
      method: request.method ?? "GET",
      url,
      protocol: 10,
      capabilities: new Set([CHANNEL_CHATS_CAPABILITY, ...(enabled ? [CHANNEL_BLUEPRINT_CAPABILITY] : [])]),
      member: {
        id: "member-http-e2e",
        username: "member",
        name: "Member",
        email: null,
        role: "member",
        disabled: false,
        createdAt: "2026-01-01T00:00:00Z",
      },
      token: "fixture",
      sessionId: "fixture",
      sessionExpiresAt: "2099-01-01T00:00:00Z",
      fromChrome: false,
      agentLevel: (id) => (blocked && id === "beta" ? "none" : "chat"),
      sentMessage: () => undefined,
      json: (status, body) => {
        const value =
          teamSideRouteCodec(url.pathname)?.response(url.pathname, status, body, { channelBlueprint: enabled }) ?? body;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
        return "handled";
      },
      empty: (status) => {
        response.writeHead(status);
        response.end();
        return "handled";
      },
    },
    service,
    {
      listChannelMemories: unused,
      createChannelMemory: unused,
      updateChannelMemory: unused,
      deleteChannelMemory: unused,
      clearChannelMemories: unused,
      listChannelRoutines: unused,
      createChannelRoutine: unused,
      updateChannelRoutine: unused,
      deleteChannelRoutine: unused,
      testChannelRoutine: unused,
      listChannelRoutineRuns: unused,
    },
  ).catch((error) => {
    response.writeHead(error instanceof HttpError ? error.status : 409, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Request failed." }));
  });
});
try {
  await Effect.runPromise(database.initialize());
  await Effect.runPromise(mailbox.initialize());
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  async function call(path: string, value: unknown, enabled = true, blocked = false, method = "POST") {
    return fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "OpenBot-Protocol-Version": "10",
        "OpenBot-Capabilities": enabled ? CHANNEL_BLUEPRINT_CAPABILITY : "",
        "x-e2e-enabled": enabled ? "1" : "0",
        "x-e2e-blocked": blocked ? "1" : "0",
      },
      ...(method === "POST" ? { body: JSON.stringify(value) } : {}),
    });
  }
  const channelId = randomUUID();
  const draft = {
    name: "Shared flow",
    title: "",
    instructions: "",
    members: agents.map(({ id }) => ({ agentId: id })),
    leadAgentId: null,
  };
  const plan = [
    { agentId: "alpha", inputs: [] },
    { agentId: "beta", inputs: [] },
    { agentId: "joiner", inputs: ["alpha", "beta"] },
  ];
  const save: ChannelCommand = { type: "save", operationId: randomUUID(), channelId, draft, blueprint: plan };
  const saved = await call(CHANNEL_ROUTES.command, save);
  assert.equal(saved.status, 200);
  assert.deepEqual(decodeChannel(await saved.json()).blueprint, plan);
  report.stored = true;
  const change = { type: "set-blueprint", operationId: randomUUID(), channelId, blueprint: plan };
  assert.equal((await call(CHANNEL_ROUTES.command, change)).status, 200);
  const legacy = await call(CHANNEL_ROUTES.read, { channelId }, false);
  assert.equal(legacy.status, 200);
  assert.ok(!JSON.stringify(await legacy.json()).includes('"blueprint"'));
  assert.equal((await call(CHANNEL_ROUTES.command, change, false)).status, 400);
  report.legacy = true;
  const blockedSave = await call(
    CHANNEL_ROUTES.command,
    { ...save, update: true, operationId: randomUUID() },
    true,
    true,
  );
  assert.equal(blockedSave.status, 403);
  const before = service.store.get(channelId).revision;
  assert.equal((await call(CHANNEL_ROUTES.command, { ...change, operationId: randomUUID() }, true, true)).status, 403);
  assert.equal(service.store.get(channelId).revision, before);
  report.denied = true;
  const bad = [
    { agentId: "alpha", inputs: ["beta"] },
    { agentId: "beta", inputs: ["alpha"] },
  ];
  assert.equal(
    (await call(CHANNEL_ROUTES.command, { ...change, operationId: randomUUID(), blueprint: bad })).status,
    400,
  );
  report.invalid = true;
  const renamed = await call(CHANNEL_ROUTES.command, {
    ...save,
    operationId: randomUUID(),
    blueprint: undefined,
    update: true,
    draft: { ...draft, name: "Renamed flow" },
  });
  assert.equal(renamed.status, 200);
  assert.deepEqual(decodeChannel(await renamed.json()).blueprint, plan);
  const sent = await call(CHANNEL_ROUTES.command, {
    type: "send",
    operationId: randomUUID(),
    channelId,
    text: "Run the saved flow without a canvas.",
    recipientAgentId: null,
    replyToMessageId: null,
    attachmentDraftIds: [],
  });
  assert.equal(sent.status, 200);
  const read = await call(CHANNEL_ROUTES.read, { channelId });
  assert.equal(read.status, 200);
  const page = decodeChannelPage(await read.json());
  assert.deepEqual(page.channel.blueprint, plan);
  assert.equal(page.tasks.length, 3);
  assert.equal(page.tasks.find((task) => task.ownerAgentId === "joiner")?.dependencies.length, 2);
  assert.ok(page.tasks.every((task) => task.blueprint));
  const listing = await call(CHANNEL_ROUTES.list, undefined, true, false, "GET");
  assert.equal(listing.status, 200);
  assert.ok(JSON.stringify(await listing.json()).includes('"blueprint"'));
  const stale = await call(CHANNEL_ROUTES.command, {
    type: "send",
    operationId: randomUUID(),
    channelId,
    text: "Use a one-request parallel snapshot.",
    recipientAgentId: null,
    replyToMessageId: null,
    attachmentDraftIds: [],
    blueprint: agents.map(({ id }) => ({ agentId: id, inputs: [] })),
  });
  assert.equal(stale.status, 200);
  assert.deepEqual(service.store.get(channelId).blueprint, plan);
  report.sharedSend = true;
  report.passed = true;
} finally {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await runCauseEffect(service.stop());
  database.close();
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.stdout.write(`${JSON.stringify(report)}\n`);

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  AGENT_PROVIDERS,
  type AgentAccessLevel,
  type ConversationMessage,
  DEFAULT_AGENT_DEFAULTS,
} from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { TEAM_API_ROUTES } from "@openbot/contracts/team-api-routes";
import { TEAM_PROTOCOL_V1_WEBSOCKET } from "@openbot/contracts/team-protocol";
import { CHAT_COLORS_CAPABILITY } from "@openbot/contracts/team-protocol/chat-colors-v1";
import {
  findGeneralChatAgent,
  GENERAL_CHAT_CAPABILITY,
  GENERAL_CHAT_ROUTE,
  isGeneralChatAgentId,
} from "@openbot/contracts/team-protocol/general-chat-v1";
import { LIBRARY_FOLDERS_EVENTS_CAPABILITY } from "@openbot/contracts/team-protocol/library-folders-events-v1";
import { TEAM_OPEN_PROVIDERS_CAPABILITY } from "@openbot/contracts/team-protocol/v8";
import { openGeneralChat as requestGeneralChat, type TeamApiRequest } from "@openbot/team-client/team-api-requests";
import { Effect } from "effect";
import packageJson from "../package.json" with { type: "json" };
import { generalChatAgentId } from "../src/backend/agent/general-chat";
import type { AgentBrowserHost } from "../src/backend/agent/turn-lifecycle";
import { AgentService } from "../src/backend/agent-service";
import { AgentStore } from "../src/backend/agent-store";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { MailboxStore } from "../src/backend/mailbox-store";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { AgentAccessStore } from "../src/main/agent-access-store";
import type { TeamApiBrowser } from "../src/main/team-api/dependencies";
import { TeamApiServer } from "../src/main/team-api-server";
import { type AuthenticatedMember, TeamStore } from "../src/main/team-store";

if (process.argv[2] !== "--child") {
  const directory = await mkdtemp(join(tmpdir(), "openbot-general-core-e2e-"));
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
      {
        stdio: "inherit",
        env: {
          ...process.env,
          HOME: join(directory, "home"),
          USERPROFILE: join(directory, "home"),
          APPDATA: join(directory, "appdata"),
          LOCALAPPDATA: join(directory, "localappdata"),
        },
      },
    );
    code = await new Promise<number>((done, fail) => {
      child.once("error", fail);
      child.once("exit", (value) => done(value ?? 1));
    });
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  process.exit(code);
}
const root = process.argv[3];
assert.ok(
  root && resolve(dirname(root)) === resolve(tmpdir()) && basename(root).startsWith("openbot-general-core-e2e-"),
);
const out = resolve(import.meta.dirname, "../.openbot-build/general-chat-core-e2e");
const userData = join(root, "data");
const home = join(root, "home");
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: join(root, "appdata"),
  LOCALAPPDATA: join(root, "localappdata"),
});
function unused(): never {
  throw new Error("An unrelated browser operation ran.");
}
const agentBrowser: AgentBrowserHost = {
  listTabs: () => [],
  toolCanUseTab: () => false,
  beginTakeover: unused,
  endTakeover: () => undefined,
  userControlTabFor: () => null,
  awaitUserControlRelease: unused,
  resolveUploadTarget: unused,
  handleDynamicTool: unused,
  onChanged: () => () => undefined,
  onControlChanged: () => () => undefined,
  onDocumentChanged: () => () => undefined,
  clearControls: () => undefined,
  endControl: () => undefined,
  close: () => Effect.void,
  clearAgentSession: () => Effect.void,
  shareTab: () => undefined,
  unshareThread: () => undefined,
  agentTab: () => null,
};
const browser: TeamApiBrowser = {
  listTabs: () => [],
  getControlState: unused,
  open: unused,
  activate: unused,
  navigate: unused,
  reload: unused,
  stop: unused,
  answerPermission: unused,
  takeUserControl: unused,
  releaseUserControl: unused,
  startTeach: unused,
  stopTeach: unused,
  releaseUserControlHeldBy: () => undefined,
  releaseUserControlRefused: () => undefined,
  close: unused,
  capturePreview: unused,
  clearSiteData: unused,
  setVisible: unused,
  getDisplayState: () => ({ tabs: [], activeTabId: null }),
  loadUrl: unused,
  isPrivate: () => false,
  startView: unused,
  dispatchViewInput: unused,
  copyViewSelection: unused,
  answerViewDialog: unused,
  answerViewFileChooser: unused,
  importSignIn: unused,
  answerHttpSignIn: unused,
  changeElementNotes: unused,
  takeElementNotes: unused,
};
let modelStarts = 0;
let database = new OpenBotDatabase(userData);
let store = new AgentStore(
  userData,
  home,
  database,
  () => DEFAULT_AGENT_DEFAULTS,
  join(home, "OpenBot"),
  () => 1,
);
let service = makeService(store);
let server: TeamApiServer | undefined;
const report = {
  passed: false,
  repaired: false,
  concurrent: false,
  quota: false,
  private: false,
  access: false,
  restarted: false,
  modelStarts: 0,
  requests: 0,
  invalidIdRejected: false,
  liveEvents: false,
  liveEventOrders: 0,
  liveConversationEvents: false,
};
let failure: unknown;
function makeService(agentStore: AgentStore): AgentService {
  return new AgentService({
    store: agentStore,
    mailbox: new MailboxStore(userData, agentStore.sharedRoot, agentStore.database),
    browser: agentBrowser,
    offProviders: [...AGENT_PROVIDERS],
    clientFactory: () => {
      modelStarts++;
      throw new Error("Opening General chat started a model.");
    },
  });
}

try {
  await runCauseEffect(store.initialize());
  const ordinary = await runCauseEffect(store.getOrCreate(randomUUID(), "Existing", "Existing"));
  const foreign = await runCauseEffect(service.openGeneralChat("first-member"));
  assert.equal(findGeneralChatAgent(store.list(), true), undefined);
  const id = generalChatAgentId();
  const existing = await runCauseEffect(store.getOrCreate(id, "Kept name", "Kept title"));
  assert.equal(existing.threadId, null);
  await runCauseEffect(
    store.updateAgent({
      agentId: id,
      name: "Kept name",
      description: "Kept description",
      provider: "pi",
      model: "fixture/model",
      reasoningEffort: "low",
    }),
  );
  const before = store.get(id);
  const opened = await runCauseEffect(service.openGeneralChat());
  assert.equal(
    findGeneralChatAgent([foreign, ...store.list().filter((agent) => agent.id !== foreign.id)], true)?.id,
    id,
  );
  assert.ok(opened.threadId);
  assert.deepEqual(opened, store.get(id));
  assert.equal(opened.name, before?.name);
  const projectionPath = new URL("../packages/ui/src/features/agents/agent-profile.ts", import.meta.url).href;
  const projection = await import(projectionPath);
  assert.equal(projection.toAgentProfile(opened).name, "Kept name");
  assert.equal(opened.description, before?.description);
  assert.equal(opened.model, before?.model);
  assert.equal(opened.provider, before?.provider);
  assert.equal(opened.reasoningEffort, before?.reasoningEffort);
  assert.equal(opened.workspacePath, before?.workspacePath);
  report.repaired = true;
  const parallelActor = "parallel-fixture";
  const concurrent = await Promise.all(
    Array.from({ length: 8 }, () => runCauseEffect(service.openGeneralChat(parallelActor))),
  );
  const parallelId = generalChatAgentId(parallelActor);
  assert.ok(concurrent.every((agent) => agent.id === parallelId && agent.threadId === concurrent[0]?.threadId));
  assert.ok(concurrent[0]?.threadId);
  assert.deepEqual(store.get(id), opened);
  assert.equal(store.list().filter((agent) => agent.id === parallelId).length, 1);
  report.concurrent = true;
  const quota = await runCauseEffect(store.getOrCreate(randomUUID(), "Over limit", "Over limit")).then(
    () => false,
    () => true,
  );
  assert.ok(quota);
  assert.equal(store.agentCount(), 1);
  report.quota = true;

  const invalidHost = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ agentId: ordinary.id }));
  });
  await new Promise<void>((done) => invalidHost.listen(0, "127.0.0.1", done));
  try {
    const address = invalidHost.address();
    assert.ok(address && typeof address !== "string");
    await assert.rejects(
      runCauseEffect(
        requestGeneralChat(async (method, path, decode, body) => {
          report.requests++;
          const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
            method,
            body: JSON.stringify(body),
          });
          return decode(await response.json());
        }),
      ),
    );
    report.invalidIdRejected = true;
  } finally {
    invalidHost.closeAllConnections();
    await new Promise<void>((done) => invalidHost.close(() => done()));
  }

  const team = new TeamStore(join(root, "team.json"));
  await runCauseEffect(team.initialize());
  const password = "General-e2e-password-456!";
  await runCauseEffect(team.configure("General fixture", "owner", password));
  const owner = await runCauseEffect(team.login("owner", password));
  const invite = await runCauseEffect(team.createInvite("member"));
  const member = await runCauseEffect(team.acceptInvite(invite.token, "alice", password));
  const secondInvite = await runCauseEffect(team.createInvite("member"));
  const second = await runCauseEffect(team.acceptInvite(secondInvite.token, "bob", password));
  const accessPath = join(root, "access.json");
  const access = new AgentAccessStore(accessPath);
  await runCauseEffect(access.load());
  server = new TeamApiServer({
    appVersion: packageJson.version,
    store: team,
    agents: service,
    mailbox: { resolveAttachment: () => Effect.succeed(null) },
    browser,
    agentAccess: access,
  });
  const port = await runCauseEffect(server.start());
  async function verifyLiveEvents(auth: AuthenticatedMember, targetId: string, otherId: string) {
    async function openEvents(supports: boolean) {
      const packets: string[] = [];
      const waiters = new Set<() => void>();
      const eventTypes = new Map<string, number>();
      let colors = 0;
      let markers = 0;
      const socket = new WebSocket(`ws://127.0.0.1:${port}${TEAM_API_ROUTES.events}`, [
        TEAM_PROTOCOL_V1_WEBSOCKET,
        `openbot-token.${auth.sessionToken}`,
      ]);
      socket.addEventListener("message", (message) => {
        const text = String(message.data);
        packets.push(text);
        const value = JSON.parse(text);
        if (isDynamicRecord(value) && typeof value.type === "string")
          eventTypes.set(value.type, (eventTypes.get(value.type) ?? 0) + 1);
        if (isDynamicRecord(value) && value.type === "chat-colors-changed") colors++;
        if (isDynamicRecord(value) && value.type === "library-folders-changed") markers++;
        for (const wake of waiters) wake();
      });
      await new Promise<void>((resolveOpen, reject) => {
        socket.addEventListener("open", () => resolveOpen(), { once: true });
        socket.addEventListener("error", () => reject(new Error("The General chat event socket did not open.")), {
          once: true,
        });
      });
      function waitFor(ready: () => boolean, label: string): Promise<void> {
        if (ready()) return Promise.resolve();
        return new Promise((done, reject) => {
          const wake = () => {
            if (!ready()) return;
            clearTimeout(timer);
            waiters.delete(wake);
            done();
          };
          const timer = setTimeout(() => {
            waiters.delete(wake);
            reject(
              new Error(
                `The General chat event did not arrive: ${label}; supports=${supports}; socket=${socket.readyState}; types=${JSON.stringify([...eventTypes])}`,
              ),
            );
          }, 10_000);
          waiters.add(wake);
        });
      }
      socket.send(
        JSON.stringify({
          type: "agent-event-scope",
          includeConversations: true,
          capabilities: [
            TEAM_OPEN_PROVIDERS_CAPABILITY,
            CHAT_COLORS_CAPABILITY,
            LIBRARY_FOLDERS_EVENTS_CAPABILITY,
            ...(supports ? [GENERAL_CHAT_CAPABILITY] : []),
          ],
        }),
      );
      await waitFor(() => colors > 0, "scope acknowledgment");
      return {
        supports,
        packets,
        markers: () => markers,
        waitFor,
        close: () =>
          new Promise<void>((done) => {
            if (socket.readyState === WebSocket.CLOSED) return done();
            socket.addEventListener("close", () => done(), { once: true });
            socket.close();
          }),
      };
    }
    for (const order of [
      [true, false],
      [false, true],
    ]) {
      const clients: Awaited<ReturnType<typeof openEvents>>[] = [];
      try {
        for (const supports of order) clients.push(await openEvents(supports));
        const modern = clients.find((client) => client.supports);
        const older = clients.find((client) => !client.supports);
        assert.ok(modern && older);
        const start = modern.packets.length;
        const title = `General event order ${order.join("-")}`;
        await runCauseEffect(service.updateAgent({ agentId: targetId, title }));
        await modern.waitFor(
          () => modern.packets.slice(start).some((packet) => packet.includes(targetId) && packet.includes(title)),
          "changed General chat title",
        );
        const general = store.get(targetId);
        assert.ok(general?.threadId);
        const conversationText = `General private reply ${order.join("-")}`;
        const conversationStart = modern.packets.length;
        const message = {
          id: `general-live-${report.liveEventOrders}`,
          author: "assistant",
          source: "assistant",
          text: conversationText,
          status: "completed",
          createdAt: "2026-12-25T00:00:00.000Z",
        } satisfies ConversationMessage;
        database.persistConversationChanges({
          agentId: targetId,
          threadId: general.threadId,
          activeTurnId: null,
          changedMessages: [message],
          eventType: "thread.history-imported",
        });
        service.emit("event", {
          type: "conversation",
          snapshot: database.readConversation(targetId, general.threadId),
        });
        await modern.waitFor(
          () => modern.packets.slice(conversationStart).some((packet) => packet.includes(conversationText)),
          "General conversation text",
        );
        const markers = clients.map((client) => client.markers());
        service.notifyLibraryFoldersChanged();
        await Promise.all(
          clients.map((client, index) =>
            client.waitFor(() => client.markers() > (markers[index] ?? 0), "ordered marker"),
          ),
        );
        assert.ok(
          older.packets.every((packet) => !packet.includes(conversationText)),
          "An older client must not receive General conversation text",
        );
        assert.ok(
          older.packets.every((packet) => !packet.includes(targetId)),
          "An older client must not receive General chat through live events",
        );
        for (const client of clients)
          assert.ok(
            client.packets.every((packet) => !packet.includes(otherId)),
            "Live events must preserve member privacy",
          );
        report.liveEventOrders++;
      } finally {
        await Promise.all(clients.map((client) => client.close()));
      }
    }
    report.liveEvents = true;
    report.liveConversationEvents = true;
  }
  async function call(auth: AuthenticatedMember, path: string, method = "POST", supports = true) {
    report.requests++;
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${auth.sessionToken}`,
        "OpenBot-Protocol-Version": "10",
        "OpenBot-App-Version": packageJson.version,
        "OpenBot-Capabilities": supports ? GENERAL_CHAT_CAPABILITY : "",
        "content-type": "application/json",
      },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
  }
  function client(auth: AuthenticatedMember): TeamApiRequest {
    return async (method, path, decode) => {
      const response = await call(auth, path, method);
      assert.equal(response.status, 200);
      return decode(await response.json());
    };
  }
  const ownerBody = { agentId: await runCauseEffect(requestGeneralChat(client(owner))) };
  assert.equal(ownerBody.agentId, generalChatAgentId(owner.member.id));
  const memberBody = { agentId: await runCauseEffect(requestGeneralChat(client(member))) };
  assert.equal(memberBody.agentId, generalChatAgentId(member.member.id));
  assert.notEqual(ownerBody.agentId, memberBody.agentId);
  for (const auth of [owner, member]) {
    const response = await call(auth, "/v1/agents", "GET");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(Array.isArray(body));
    const ids = body.map((agent) => agent.id);
    const mine = generalChatAgentId(auth.member.id);
    const other = auth === owner ? memberBody.agentId : ownerBody.agentId;
    assert.ok(ids.includes(mine));
    assert.ok(!ids.includes(other));
    assert.ok(!ids.includes(id));
    assert.deepEqual(
      ids.filter((value) => isGeneralChatAgentId(value)),
      [mine],
    );
    assert.equal(server.agentLevel(auth.member, other), "none");
    assert.equal(server.agentLevel(auth.member, id), "none");
  }
  const legacy = await call(member, "/v1/agents", "GET", false);
  assert.ok(!JSON.stringify(await legacy.json()).includes(memberBody.agentId));
  assert.equal((await call(second, GENERAL_CHAT_ROUTE, "POST", false)).status, 404);
  assert.equal(store.get(generalChatAgentId(second.member.id)), undefined);
  await verifyLiveEvents(member, memberBody.agentId, ownerBody.agentId);
  report.private = true;
  const identity = team.getIdentity();
  assert.ok(identity);
  const serverId = identity.serverId;
  async function setAccess(level: AgentAccessLevel, target = memberBody.agentId) {
    const ids = new Set(store.list().map((agent) => agent.id));
    ids.add(target);
    await Effect.runPromise(
      access.set(
        serverId,
        { revision: access.get(serverId).revision, everyone: { [target]: level }, roles: [] },
        ids,
        ids,
        null,
      ),
    );
  }
  for (const level of ["view", "chat", "manage", "none"] as const) {
    await setAccess(level);
    assert.equal(server.agentLevel(member.member, memberBody.agentId), level);
    assert.equal((await call(member, GENERAL_CHAT_ROUTE)).status, level === "none" ? 404 : 200);
  }
  await setAccess("none", generalChatAgentId(second.member.id));
  assert.equal((await call(second, GENERAL_CHAT_ROUTE)).status, 404);
  assert.equal(store.get(generalChatAgentId(second.member.id)), undefined);
  const savedAccess = await readFile(accessPath);
  await writeFile(accessPath, "not-json");
  assert.equal(await runCauseEffect(access.load()), false);
  assert.equal(server.agentLevel(member.member, memberBody.agentId), "none");
  assert.equal((await call(member, GENERAL_CHAT_ROUTE)).status, 404);
  assert.equal((await call(owner, GENERAL_CHAT_ROUTE)).status, 200);
  await writeFile(accessPath, savedAccess);
  await runCauseEffect(access.load());
  report.access = true;
  await runCauseEffect(server.stop());
  server = undefined;
  const savedAgents = store.list();
  await runCauseEffect(service.stop());
  database.close();
  database = new OpenBotDatabase(userData);
  store = new AgentStore(
    userData,
    home,
    database,
    () => DEFAULT_AGENT_DEFAULTS,
    join(home, "OpenBot"),
    () => 1,
  );
  service = makeService(store);
  await runCauseEffect(store.initialize());
  assert.deepEqual(store.list(), savedAgents);
  assert.deepEqual(await runCauseEffect(service.openGeneralChat()), store.get(id));
  assert.ok(store.get(ordinary.id));
  assert.equal(modelStarts, 0);
  report.restarted = true;
  report.modelStarts = modelStarts;
  report.passed = true;
} catch (error) {
  failure = error;
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
} finally {
  if (server) await runCauseEffect(server.stop());
  await runCauseEffect(service.stop());
  database.close();
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
if (failure) throw failure;
process.stdout.write(`${JSON.stringify(report)}\n`);

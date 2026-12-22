import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { customAgentIdOfModel, dshCustomAgentId } from "@openbot/contracts/agent-providers";
import {
  type CustomProviderModel,
  customProviderOfModel,
  isAgentModel,
  savedCustomModelId,
} from "@openbot/contracts/ipc";
import type { AgentClient } from "../src/backend/agent-client";
import { runCauseEffect } from "../src/backend/effect-boundary";
import type { CustomProviderConfig } from "../src/backend/opencode-config";
import { getArray, getString } from "../src/backend/protocol";
import { requireProviderDriver, savedCustomAgents } from "../src/backend/provider-drivers";
import { runTurn, startThread, stopClients } from "./provider-fakes/host";

const out = resolve(import.meta.dirname, "../.openbot-build/custom-provider-dsh-e2e");
const cli = process.env.DSH_CLI;
assert.ok(cli, "Set DSH_CLI to the DSH JavaScript entry point.");
const node = process.env.DSH_NODE_BIN ?? process.execPath;
const root = await mkdtemp(join(tmpdir(), "openbot-dsh-e2e-"));
const clients: AgentClient[] = [];
const requests: { model: string | null; authenticated: boolean; header: boolean; output: unknown; effort: unknown }[] =
  [];
const diagnostics: string[] = [];
const key = "sk-dsh-e2e-synthetic-key";
const header = "dsh-e2e-synthetic-header";
const report: { passed: boolean; requests: typeof requests; models: string[]; replies: string[]; isolated: boolean } = {
  passed: false,
  requests,
  models: [],
  replies: [],
  isolated: false,
};
const server = createServer((request, response) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(request.url, "/v1/chat/completions");
    const endpoint = body.model === "vendor/model-two" ? 1 : 0;
    requests.push({
      model: getString(body, "model"),
      authenticated: request.headers.authorization === `Bearer ${key}-${endpoint}`,
      header: request.headers["x-dsh-e2e"] === `${header}-${endpoint}`,
      output: body.max_tokens ?? body.max_completion_tokens,
      effort: body.reasoning_effort ?? null,
    });
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const choice of [
      { index: 0, delta: { role: "assistant", content: "DSH endpoint replied." }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "stop" },
    ])
      response.write(
        `data: ${JSON.stringify({ id: "dsh-e2e", object: "chat.completion.chunk", created: 0, model: body.model, choices: [choice] })}\n\n`,
      );
    response.end("data: [DONE]\n\n");
  })().catch(() => {
    response.writeHead(500);
    response.end();
  });
});

try {
  for (const name of Object.keys(process.env)) {
    if (/^(DSH_|OPENBOT_|PI_)|(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN)$|^(HTTPS?_PROXY|ALL_PROXY)$/iu.test(name))
      delete process.env[name];
  }
  Object.assign(process.env, {
    DSH_CLI: cli,
    DSH_NODE_BIN: node,
    HOME: root,
    USERPROFILE: root,
    APPDATA: join(root, "appdata"),
    LOCALAPPDATA: join(root, "localappdata"),
    NO_PROXY: "127.0.0.1,localhost,::1",
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const reasoner: CustomProviderModel = {
    id: "gpt-5.1-codex-mini",
    name: "Reasoner",
    contextWindow: 32768,
    maxOutput: 256,
    reasoningEfforts: ["low", "high"],
    inputs: [],
  };
  const providers: CustomProviderConfig[] = ["endpoint_one", `e${"x".repeat(63)}`].map((id, index) => ({
    id,
    name: `DSH ${index}`,
    harness: "acp",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: `${key}-${index}`,
    headers: [{ name: "x-dsh-e2e", value: `${header}-${index}` }],
    models: [
      {
        id: index ? "vendor/model-two" : "model-one",
        name: `Model ${index}`,
        contextWindow: 32768,
        maxOutput: 256,
        inputs: [],
        reasoningEfforts: ["none"],
      },
      ...(index === 0 ? [reasoner] : []),
    ],
  }));
  const context = {
    apiKey: () => null,
    customProviders: () => providers,
    customAgents: () => [],
    mcpServers: () => [],
    providerStateDirectory: join(root, "state"),
  };
  const configs = savedCustomAgents(context);
  assert.equal(configs.length, 2);
  const previous = { id: "dsh_endpoint_one" };
  assert.equal(customProviderOfModel("dsh_endpoint_one/model-one", [previous, ...providers]), previous);
  assert.notEqual(
    configs[0]?.env.find((entry) => entry.name === "DSH_HOME")?.value,
    configs[1]?.env.find((entry) => entry.name === "DSH_HOME")?.value,
  );
  const other = savedCustomAgents({ ...context, providerStateDirectory: join(root, "other-state") });
  assert.notDeepEqual(
    configs.map((entry) => entry.env),
    other.map((entry) => entry.env),
  );
  report.isolated = true;
  const client = requireProviderDriver("acp").createClient(
    { executable: "", version: "", source: "system" },
    30000,
    context,
  );
  clients.push(client);
  client.on("diagnostic", (message) => diagnostics.push(message));
  client.start();
  const listed = await runCauseEffect(client.request("model/list", {}, (value) => value));
  report.models = getArray(listed, "data").flatMap((entry) => getString(entry, "model") ?? []);
  for (const provider of providers) {
    const model = provider.models[0];
    assert.ok(model);
    const id = savedCustomModelId(provider.id, "acp", model.id);
    assert.ok(isAgentModel(id));
    assert.ok(report.models.includes(id));
    assert.equal(customAgentIdOfModel(id), dshCustomAgentId(provider.id));
    assert.equal(customProviderOfModel(id, providers), provider);
    const thread = await startThread(client, { cwd: workspace, model: id });
    const turn = await runTurn(client, thread, {
      model: id,
      text: "Reply with a short message. Do not call tools.",
      timeoutMs: 30000,
    });
    assert.equal(turn.error, null);
    assert.match(turn.reply, /DSH endpoint replied/u);
    report.replies.push(turn.reply);
    if (provider === providers[0]) {
      const switched = savedCustomModelId(provider.id, "acp", "gpt-5.1-codex-mini");
      const next = await runTurn(client, thread, {
        model: switched,
        effort: "low",
        text: "Reply briefly. Do not call tools.",
        timeoutMs: 30000,
      });
      assert.equal(next.error, null);
      assert.match(next.reply, /DSH endpoint replied/u);
      report.replies.push(next.reply);
    }
  }
  assert.deepEqual(
    requests.map((entry) => entry.model),
    ["model-one", "gpt-5.1-codex-mini", "vendor/model-two"],
  );
  assert.equal(requests[1]?.effort, "low");
  assert.ok(requests.every((entry) => entry.authenticated && entry.header && entry.output === 256));
  assert.ok(!diagnostics.some((message) => message.includes(key) || message.includes(header)));
  for (const config of configs) {
    const home = config.env.find((entry) => entry.name === "DSH_HOME")?.value;
    assert.ok(home);
    assert.ok(home.startsWith(root));
    const patchName = (await readdir(home)).find((name) => name.endsWith(".yml"));
    assert.ok(patchName);
    const contents = await readFile(join(home, patchName), "utf8");
    assert.ok(!contents.includes(key) && !contents.includes(header));
  }
  report.passed = true;
} finally {
  await stopClients(clients);
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(out, "diagnostics.txt"), diagnostics.join("\n"));
  await rm(root, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify(report)}\n`);

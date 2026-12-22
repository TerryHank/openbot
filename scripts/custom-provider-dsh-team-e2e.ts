import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SaveCustomProviderInput } from "@openbot/contracts/ipc";
import {
  CUSTOM_PROVIDER_DSH_CAPABILITY,
  CUSTOM_PROVIDER_DSH_CODECS,
  CUSTOM_PROVIDER_DSH_ROUTES,
} from "@openbot/contracts/team-protocol/custom-provider-dsh-v1";
import {
  CUSTOM_PROVIDER_MODEL_SETTINGS_CAPABILITY,
  CUSTOM_PROVIDER_MODEL_SETTINGS_CODECS,
  CUSTOM_PROVIDER_MODEL_SETTINGS_ROUTES,
} from "@openbot/contracts/team-protocol/custom-provider-model-settings-v1";
import {
  deleteCustomProvider,
  listCustomProviders,
  saveCustomProvider,
  updateCustomProvider,
} from "@openbot/team-client/team-admin-requests";
import type { TeamApiRequest } from "@openbot/team-client/team-api-requests";
import { Effect } from "effect";
import { createCustomProviderChanges } from "../src/main/custom-provider-changes";
import { CustomProviderStore } from "../src/main/custom-provider-store";
import type { TeamApiAdmin } from "../src/main/team-api/dependencies";
import { HttpError } from "../src/main/team-api/http-error";
import { routeProviders } from "../src/main/team-api/route-providers";
import { xorCipher } from "./provider-fakes/host";

const out = resolve(import.meta.dirname, "../.openbot-build/custom-provider-dsh-team-e2e");
const root = await mkdtemp(join(tmpdir(), "openbot-dsh-team-e2e-"));
const path = join(root, "providers.json");
const store = new CustomProviderStore({ path, cipher: xorCipher });
const changes = createCustomProviderChanges({
  customProviders: store,
  service: {
    saveCustomProvider: (_id, _harness, save) => save(),
    updateCustomProvider: (_id, _harness, _removed, update) => update(),
    removeCustomProvider: (_id, remove) => remove(),
    reloadCustomProviderConfig: () => Effect.succeed("not-running"),
    startHarnessForMovedAgents: () => Effect.void,
  },
  providerRuntimes: { startCustomProviderHarness: () => Effect.void },
});
function unused(): never {
  throw new Error("An unrelated provider operation ran.");
}
const admin: TeamApiAdmin = {
  providers: {
    service: {
      startProviderCodeLogin: unused,
      submitProviderCodeLogin: unused,
      cancelProviderCodeLogin: unused,
      changeProviderCredential: unused,
      clearProviderCredential: unused,
      signInCodexWithApiKey: unused,
      getStatus: unused,
      setProviderOn: unused,
    },
    credentials: { status: unused, set: unused, clear: unused },
    runtimes: {
      getStatus: unused,
      download: unused,
      cancel: unused,
      checkForUpdates: unused,
      startKeyProviderCli: unused,
    },
    customProviders: changes,
    pasteSignIn: false,
  },
};
const report = { passed: false, newPeer: false, oldPeer: false, persisted: false, requests: 0 };
const server = createServer((request, response) => {
  void (async () => {
    report.requests++;
    const legacy = request.headers["x-e2e-legacy"] === "1";
    const member = request.headers["x-e2e-member"] === "1";
    await routeProviders(
      {
        request,
        response,
        method: request.method ?? "GET",
        url: new URL(request.url ?? "/", "http://127.0.0.1"),
        protocol: 10,
        capabilities: new Set(
          legacy
            ? [CUSTOM_PROVIDER_MODEL_SETTINGS_CAPABILITY]
            : [CUSTOM_PROVIDER_DSH_CAPABILITY, CUSTOM_PROVIDER_MODEL_SETTINGS_CAPABILITY],
        ),
        member: {
          id: "e2e-owner",
          username: "owner",
          email: null,
          name: null,
          role: member ? "member" : "owner",
          disabled: false,
          createdAt: "2026-01-01T00:00:00Z",
        },
        token: "e2e-token",
        sessionId: "e2e-session",
        sessionExpiresAt: "2099-01-01T00:00:00Z",
        fromChrome: false,
        sentMessage: () => undefined,
        agentLevel: () => "manage",
        json: (status, body) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(body));
          return "handled";
        },
        empty: (status) => {
          response.writeHead(status);
          response.end();
          return "handled";
        },
      },
      admin,
    );
  })().catch((error) => {
    response.writeHead(error instanceof HttpError ? error.status : 500, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Request failed." }));
  });
});

try {
  await Effect.runPromise(store.load());
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const request: TeamApiRequest = async (method, route, decode, body) => {
    const codec = CUSTOM_PROVIDER_DSH_CODECS.get(route);
    assert.ok(codec);
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(codec.request(body ?? {})),
    });
    assert.equal(response.status, 200);
    return decode(codec.response(response.status, await response.json()));
  };
  const input: SaveCustomProviderInput = {
    id: "endpoint_one",
    name: "DSH endpoint",
    baseUrl: "http://127.0.0.1:1/v1",
    apiKey: "sk-dsh-team-e2e",
    headers: [{ name: "x-fixture", value: "fixture-header" }],
    harness: "acp",
    models: [
      {
        id: "vendor/model",
        name: "Example",
        contextWindow: 32768,
        maxOutput: 256,
        reasoningEfforts: ["low", "high"],
        inputs: ["image"],
      },
    ],
  };
  const saved = await Effect.runPromise(saveCustomProvider(request, input, CUSTOM_PROVIDER_DSH_ROUTES));
  assert.equal(saved.providers[0]?.harness, "acp");
  assert.deepEqual(saved.providers[0]?.models, input.models);
  assert.deepEqual(await Effect.runPromise(listCustomProviders(request, CUSTOM_PROVIDER_DSH_ROUTES)), saved.providers);
  const updated = await Effect.runPromise(
    updateCustomProvider(
      request,
      { ...input, name: "Updated", apiKey: undefined, headers: undefined },
      CUSTOM_PROVIDER_DSH_ROUTES,
    ),
  );
  assert.equal(updated.providers[0]?.name, "Updated");
  assert.equal(store.configs()[0]?.apiKey, input.apiKey);
  assert.deepEqual(store.configs()[0]?.headers, input.headers);
  report.newPeer = true;
  const old = await fetch(`${base}${CUSTOM_PROVIDER_MODEL_SETTINGS_ROUTES.customList}`, {
    method: "POST",
    headers: { "x-e2e-legacy": "1" },
    body: "{}",
  });
  assert.equal(old.status, 200);
  assert.deepEqual(
    CUSTOM_PROVIDER_MODEL_SETTINGS_CODECS.get(CUSTOM_PROVIDER_MODEL_SETTINGS_ROUTES.customList)?.response(
      200,
      await old.json(),
    ),
    [],
  );
  const unsupported = await fetch(`${base}${CUSTOM_PROVIDER_DSH_ROUTES.customList}`, {
    method: "POST",
    headers: { "x-e2e-legacy": "1" },
    body: "{}",
  });
  assert.equal(unsupported.status, 400);
  const denied = await fetch(`${base}${CUSTOM_PROVIDER_DSH_ROUTES.customList}`, {
    method: "POST",
    headers: { "x-e2e-member": "1" },
    body: "{}",
  });
  assert.equal(denied.status, 403);
  report.oldPeer = true;
  const reloaded = new CustomProviderStore({ path, cipher: xorCipher });
  await Effect.runPromise(reloaded.load());
  assert.deepEqual(reloaded.configs(), store.configs());
  const file = await readFile(path, "utf8");
  assert.ok(input.apiKey);
  assert.ok(!file.includes(input.apiKey) && !file.includes("fixture-header"));
  report.persisted = true;
  assert.deepEqual(
    (await Effect.runPromise(deleteCustomProvider(request, { id: input.id }, CUSTOM_PROVIDER_DSH_ROUTES))).providers,
    [],
  );
  report.passed = true;
} finally {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await rm(root, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify(report)}\n`);

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { SaveCustomProviderInput } from "@openbot/contracts/ipc";
import {
  CUSTOM_PROVIDER_ALL_MODELS_CAPABILITY,
  CUSTOM_PROVIDER_ALL_MODELS_CODECS,
  CUSTOM_PROVIDER_ALL_MODELS_ROUTES,
} from "@openbot/contracts/team-protocol/custom-provider-all-models-v1";
import {
  CUSTOM_PROVIDER_DSH_CAPABILITY,
  CUSTOM_PROVIDER_DSH_CODECS,
  CUSTOM_PROVIDER_DSH_ROUTES,
} from "@openbot/contracts/team-protocol/custom-provider-dsh-v1";
import {
  CUSTOM_PROVIDER_EDIT_CAPABILITY,
  CUSTOM_PROVIDER_EDIT_ROUTES,
} from "@openbot/contracts/team-protocol/custom-provider-edit-v1";
import {
  CUSTOM_PROVIDER_HARNESS_CHOICE_CAPABILITY,
  CUSTOM_PROVIDER_HARNESS_CHOICE_ROUTES,
} from "@openbot/contracts/team-protocol/custom-provider-harness-choice-v1";
import {
  CUSTOM_PROVIDER_MODEL_SETTINGS_CAPABILITY,
  CUSTOM_PROVIDER_MODEL_SETTINGS_CODECS,
  CUSTOM_PROVIDER_MODEL_SETTINGS_ROUTES,
} from "@openbot/contracts/team-protocol/custom-provider-model-settings-v1";
import { PROVIDERS_ADMIN_CAPABILITY, PROVIDERS_ADMIN_ROUTES } from "@openbot/contracts/team-protocol/providers-v1";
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
      measureDownload: unused,
      removeDownload: unused,
      startKeyProviderCli: unused,
    },
    customProviders: changes,
    pasteSignIn: false,
  },
};
const report = {
  limits: false,
  mutations: false,
  metadata: false,
  legacyContracts: false,
  passed: false,
  newPeer: false,
  oldPeer: false,
  persisted: false,
  requests: 0,
};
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
        capabilities: new Set([
          CUSTOM_PROVIDER_MODEL_SETTINGS_CAPABILITY,
          CUSTOM_PROVIDER_ALL_MODELS_CAPABILITY,
          CUSTOM_PROVIDER_HARNESS_CHOICE_CAPABILITY,
          CUSTOM_PROVIDER_EDIT_CAPABILITY,
          PROVIDERS_ADMIN_CAPABILITY,
          ...(!legacy ? [CUSTOM_PROVIDER_DSH_CAPABILITY] : []),
        ]),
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
    response.end(JSON.stringify({ error: error instanceof HttpError ? error.message : "Request failed." }));
  });
});

try {
  await Effect.runPromise(store.load());
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const request: TeamApiRequest = async (method, route, decode, body) => {
    const codec =
      CUSTOM_PROVIDER_DSH_CODECS.get(route) ??
      CUSTOM_PROVIDER_MODEL_SETTINGS_CODECS.get(route) ??
      CUSTOM_PROVIDER_ALL_MODELS_CODECS.get(route);
    assert.ok(codec);
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(codec.request(body ?? {})),
    });
    assert.equal(response.status, 200);
    return decode(codec.response(response.status, await response.json()));
  };
  const rawPost = async (route: string, payload: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(payload),
    });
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
  const firstInput = input.models[0];
  assert.ok(firstInput);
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
  const inputLimit = Array.from({ length: 64 }, (_, index) => ({
    id: `vendor/input-${index}`,
    name: `Input ${index}`,
    contextWindow: 32768,
    maxOutput: 256,
  }));
  const firstLimited = inputLimit[0];
  assert.ok(firstLimited);
  const accepted = await Effect.runPromise(
    saveCustomProvider(request, { ...input, models: inputLimit }, CUSTOM_PROVIDER_DSH_ROUTES),
  );
  assert.equal(accepted.providers[0]?.models.length, 64);
  const beforeRejected = store.configs();
  const rejected = await rawPost(CUSTOM_PROVIDER_DSH_ROUTES.customSave, {
    ...input,
    id: "endpoint_over_limit",
    models: [...inputLimit, { id: "vendor/input-64", name: "Input 64" }],
  });
  assert.equal(rejected.status, 400);
  const rejectedUpdate = await rawPost(CUSTOM_PROVIDER_DSH_ROUTES.customUpdate, {
    ...input,
    models: [...inputLimit, { id: "vendor/input-64", name: "Input 64" }],
  });
  assert.equal(rejectedUpdate.status, 400);
  assert.deepEqual(store.configs(), beforeRejected);
  const many = Array.from({ length: 1025 }, (_, index) => ({
    id: `vendor/many-${index}`,
    name: `Many ${index}`,
    contextWindow: 32768,
    maxOutput: 256,
  }));
  const firstMany = many[0];
  const lastMany = many[1024];
  assert.ok(firstMany && lastMany);
  await Effect.runPromise(
    store.save({
      ...input,
      id: "endpoint_many",
      models: many,
    }),
  );
  const assertMany = (providers: typeof saved.providers) => {
    const endpoint = providers.find((provider) => provider.id === "endpoint_many");
    assert.ok(endpoint);
    assert.equal(endpoint.models.length, 1024);
    assert.equal(endpoint.models[1023]?.id, "vendor/many-1023");
  };
  assertMany(await Effect.runPromise(listCustomProviders(request, CUSTOM_PROVIDER_DSH_ROUTES)));
  const another = { ...input, id: "endpoint_another" };
  assertMany((await Effect.runPromise(saveCustomProvider(request, another, CUSTOM_PROVIDER_DSH_ROUTES))).providers);
  assertMany(
    (
      await Effect.runPromise(
        updateCustomProvider(
          request,
          {
            ...another,
            name: "Renamed",
            apiKey: undefined,
            headers: undefined,
          },
          CUSTOM_PROVIDER_DSH_ROUTES,
          "keep",
        ),
      )
    ).providers,
  );
  assertMany(
    (await Effect.runPromise(deleteCustomProvider(request, { id: another.id }, CUSTOM_PROVIDER_DSH_ROUTES))).providers,
  );
  report.limits = true;
  report.mutations = true;
  await Effect.runPromise(
    updateCustomProvider(
      request,
      {
        ...input,
        models: [{ id: firstLimited.id, name: "Kept settings" }],
        apiKey: undefined,
        headers: undefined,
      },
      CUSTOM_PROVIDER_DSH_ROUTES,
      "keep",
    ),
  );
  const kept = store.configs().find((provider) => provider.id === input.id);
  assert.deepEqual(kept?.models, [{ ...firstLimited, name: "Kept settings" }]);
  assert.equal(kept?.apiKey, input.apiKey);
  assert.deepEqual(kept?.headers, input.headers);
  await Effect.runPromise(
    updateCustomProvider(
      request,
      {
        ...input,
        models: input.models,
        apiKey: undefined,
        headers: undefined,
      },
      CUSTOM_PROVIDER_DSH_ROUTES,
    ),
  );
  await Effect.runPromise(
    updateCustomProvider(
      request,
      {
        ...input,
        models: [{ id: firstInput.id, name: "All fields kept" }],
        apiKey: undefined,
        headers: undefined,
      },
      CUSTOM_PROVIDER_DSH_ROUTES,
      "keep",
    ),
  );
  assert.deepEqual(store.configs().find((provider) => provider.id === input.id)?.models, [
    { ...firstInput, name: "All fields kept" },
  ]);
  await Effect.runPromise(
    updateCustomProvider(
      request,
      {
        ...input,
        name: "Cleared metadata",
        models: [{ id: firstInput.id, name: "Cleared", inputs: [], reasoningEfforts: [] }],
        apiKey: "",
        headers: [],
      },
      CUSTOM_PROVIDER_DSH_ROUTES,
    ),
  );
  const cleared = store.configs().find((provider) => provider.id === input.id);
  assert.deepEqual(cleared?.models, [{ id: firstInput.id, name: "Cleared", inputs: [], reasoningEfforts: [] }]);
  assert.equal(cleared?.apiKey, input.apiKey);
  assert.deepEqual(cleared?.headers, []);
  report.metadata = true;
  await Effect.runPromise(
    saveCustomProvider(
      request,
      {
        ...input,
        id: "endpoint_pi",
        harness: "pi",
      },
      CUSTOM_PROVIDER_MODEL_SETTINGS_ROUTES,
    ),
  );
  for (const routes of [CUSTOM_PROVIDER_MODEL_SETTINGS_ROUTES, CUSTOM_PROVIDER_ALL_MODELS_ROUTES]) {
    const providers = await Effect.runPromise(listCustomProviders(request, routes));
    assert.equal(providers.length, 1);
    assert.equal(providers[0]?.harness, "pi");
    assert.deepEqual(providers[0]?.models, input.models);
  }
  for (const routes of [
    CUSTOM_PROVIDER_MODEL_SETTINGS_ROUTES,
    CUSTOM_PROVIDER_ALL_MODELS_ROUTES,
    CUSTOM_PROVIDER_HARNESS_CHOICE_ROUTES,
  ]) {
    const before = store.configs();
    const invalidSave = await rawPost(routes.customSave, {
      ...input,
      id: "endpoint_invalid_acp",
    });
    assert.equal(invalidSave.status, 400);
    assert.deepEqual(await invalidSave.json(), { error: "A valid JSON object is required." });
    const invalidUpdate = await rawPost(routes.customUpdate, {
      ...input,
      id: "endpoint_pi",
    });
    assert.equal(invalidUpdate.status, 400);
    assert.deepEqual(await invalidUpdate.json(), { error: "A valid JSON object is required." });
    assert.deepEqual(store.configs(), before);
  }
  const ignoredSave = await rawPost(PROVIDERS_ADMIN_ROUTES.customSave, {
    ...input,
    id: "endpoint_ignored",
  });
  assert.equal(ignoredSave.status, 200);
  assert.equal(store.configs().find((provider) => provider.id === "endpoint_ignored")?.harness, "opencode");
  const ignoredUpdate = await rawPost(CUSTOM_PROVIDER_EDIT_ROUTES.customUpdate, {
    ...input,
    id: "endpoint_ignored",
    name: "Legacy edit ignores extra harness",
  });
  assert.equal(ignoredUpdate.status, 200);
  assert.equal(store.configs().find((provider) => provider.id === "endpoint_ignored")?.harness, "opencode");
  await Effect.runPromise(
    store.save({
      ...input,
      id: "endpoint_pi_many",
      harness: "pi",
      models: many,
    }),
  );
  const assertLegacyMany = (providers: typeof saved.providers) => {
    assert.ok(providers.every((provider) => provider.harness !== "acp"));
    assert.equal(providers.find((provider) => provider.id === "endpoint_pi_many")?.models.length, 1024);
  };
  assertLegacyMany(await Effect.runPromise(listCustomProviders(request, CUSTOM_PROVIDER_ALL_MODELS_ROUTES)));
  const oldSettings = await Effect.runPromise(listCustomProviders(request, CUSTOM_PROVIDER_MODEL_SETTINGS_ROUTES));
  assert.equal(oldSettings.find((provider) => provider.id === "endpoint_pi_many")?.models.length, 64);
  const legacyInput = { ...input, id: "endpoint_pi_mutation", harness: "pi" as const };
  assertLegacyMany(
    (await Effect.runPromise(saveCustomProvider(request, legacyInput, CUSTOM_PROVIDER_ALL_MODELS_ROUTES))).providers,
  );
  assertLegacyMany(
    (
      await Effect.runPromise(
        updateCustomProvider(
          request,
          {
            ...legacyInput,
            name: "Legacy renamed",
            apiKey: undefined,
            headers: undefined,
          },
          CUSTOM_PROVIDER_ALL_MODELS_ROUTES,
          "keep",
        ),
      )
    ).providers,
  );
  assertLegacyMany(
    (
      await Effect.runPromise(
        deleteCustomProvider(
          request,
          {
            id: legacyInput.id,
          },
          CUSTOM_PROVIDER_ALL_MODELS_ROUTES,
        ),
      )
    ).providers,
  );
  report.legacyContracts = true;
  await Effect.runPromise(
    updateCustomProvider(
      request,
      {
        ...input,
        id: "endpoint_many",
        models: [firstMany],
        apiKey: undefined,
        headers: undefined,
      },
      CUSTOM_PROVIDER_DSH_ROUTES,
      "keep",
    ),
  );
  const after = store.configs().find((provider) => provider.id === "endpoint_many");
  assert.deepEqual(after?.models, [firstMany, lastMany]);
  const finalReload = new CustomProviderStore({ path, cipher: xorCipher });
  await Effect.runPromise(finalReload.load());
  assert.deepEqual(finalReload.configs(), store.configs());
  assert.ok(!(await readFile(path, "utf8")).includes(input.apiKey));
  report.passed = true;
} finally {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await mkdir(out, { recursive: true });
  await writeFile(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await rm(root, { recursive: true, force: true });
}
process.stdout.write(`${JSON.stringify(report)}\n`);

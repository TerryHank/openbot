import { createHash } from "node:crypto";
import { join } from "node:path";
import { dshCustomAgentId } from "@openbot/contracts/agent-providers";
import { Effect } from "effect";
import { writeFileAtomically } from "./atomic-json-file";
import type { CustomAgentConfig } from "./custom-acp-agents-client";
import type { CustomProviderConfig } from "./opencode-config";
import { ProviderClientOperationError } from "./provider-client-effects";

export function dshAgents(
  providers: readonly CustomProviderConfig[],
  existing: readonly CustomAgentConfig[],
  stateDirectory: string | undefined,
): CustomAgentConfig[] {
  const cli = process.env.DSH_CLI?.trim();
  if (!cli || !stateDirectory) return [];
  const node = process.env.DSH_NODE_BIN?.trim() || "node";
  return providers.flatMap((provider): CustomAgentConfig[] => {
    if (provider.harness !== "acp" || !provider.models.length) return [];
    const id = dshCustomAgentId(provider.id);
    if (existing.some((agent) => agent.id === id)) return [];
    const home = join(stateDirectory, "dsh", createHash("sha256").update(provider.id).digest("hex").slice(0, 24));
    const skillHome = join(home, "agents");
    const models = provider.models.map((model) => ({
      id: model.id,
      name: model.name,
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.maxOutput ? { maxTokens: model.maxOutput } : {}),
      input: model.inputs?.includes("image") ? ["text", "image"] : ["text"],
      ...(model.reasoningEfforts
        ? {
            reasoningEfforts: model.reasoningEfforts.some((effort) => effort !== "none")
              ? Object.fromEntries(model.reasoningEfforts.map((effort) => [effort === "none" ? "off" : effort, effort]))
              : false,
          }
        : {}),
    }));
    const firstModel = models[0];
    if (!firstModel) return [];
    const headers = provider.headers.map(
      ({ name }, index) => `${JSON.stringify(name)}: !!js ${JSON.stringify(`process.env.OPENBOT_DSH_HEADER_${index}`)}`,
    );
    const profile = JSON.stringify({
      api: "openai-completions",
      baseURL: provider.baseUrl,
      models,
      ...(provider.apiKey ? { apiKeyEnv: "OPENBOT_DSH_ENDPOINT_KEY" } : {}),
    });
    const profileWithHeaders = `${profile.slice(0, -1)},"headers":{${headers.join(",")}}}`;
    const modelPolicies = provider.models.flatMap((model) => {
      if (!model.contextWindow || !model.maxOutput) return [];
      const available = model.contextWindow - model.maxOutput;
      if (available < 2) return [];
      const headroomTokens = Math.max(1, Math.min(65536, Math.floor(available / 8)));
      return [
        {
          provider: "obendpoint",
          model: model.id,
          headroomTokens,
          maxTokens: Math.min(headroomTokens, model.maxOutput),
        },
      ];
    });
    const compaction = modelPolicies.length
      ? `${JSON.stringify({ id: "compaction-basic", config: { modelPolicies } })},`
      : "";
    const patch = `[${JSON.stringify({ id: "skill-filesystem", config: { agentsHome: skillHome } })},
      ${compaction}
      {"id":"llm-pi-ai","config":{"providers":{"obendpoint":${profileWithHeaders}}}},
      ${JSON.stringify({ id: "agent-default-model", config: { provider: "obendpoint", model: firstModel.id } })}]`;
    const path = join(home, `${createHash("sha256").update(patch).digest("hex").slice(0, 24)}.yml`);
    const prepare = Effect.fn("DshEndpoint.prepare")(() =>
      writeFileAtomically(path, patch, { createDirectory: true }).pipe(
        Effect.mapError((failure) => new ProviderClientOperationError({ cause: failure.cause })),
      ),
    );
    return [
      {
        id,
        name: provider.name,
        command: node,
        args: [cli, "--profile", "acp", "--patch", path],
        env: [
          { name: "DSH_HOME", value: home },
          { name: "DSH_AGENTS_HOME", value: skillHome },
          ...provider.headers.map(({ value }, index) => ({ name: `OPENBOT_DSH_HEADER_${index}`, value })),
          ...(provider.apiKey ? [{ name: "OPENBOT_DSH_ENDPOINT_KEY", value: provider.apiKey }] : []),
        ],
        usagePrompt: null,
        dshModels: provider.models,
        prepare: prepare(),
      },
    ];
  });
}

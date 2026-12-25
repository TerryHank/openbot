import {
  adminRoute,
  boolean,
  count,
  empty,
  fields,
  identifier,
  list,
  nullable,
  type OptionalRouteCodec,
  oneOf,
  string,
} from "./admin-wire";

export const CUSTOM_PROVIDER_DSH_CAPABILITY = "custom-provider-dsh-v1";

export const CUSTOM_PROVIDER_DSH_ROUTES = {
  customList: "/v1/admin/providers/custom-dsh/list",
  customSave: "/v1/admin/providers/custom-dsh/save",
  customDelete: "/v1/admin/providers/custom-dsh/delete",
  customUpdate: "/v1/admin/providers/custom-dsh/update",
} as const;

const harness = oneOf("opencode", "pi", "acp");
const model = fields(
  { id: identifier, name: string(160) },
  {
    contextWindow: nullable(count),
    maxOutput: nullable(count),
    reasoningEfforts: nullable(list(string(32), 16)),
    inputs: nullable(list(string(32), 16)),
  },
);
const customSummary = fields({
  id: identifier,
  name: string(80),
  baseUrl: string(2048),
  hasApiKey: boolean,
  models: list(model, 1_024),
  harness,
  headerNames: list(string(128), 32),
});
const customResult = fields({
  providers: list(customSummary, 256),
  restart: oneOf("restarted", "skipped-busy", "not-running"),
});

export const CUSTOM_PROVIDER_DSH_CODECS: ReadonlyMap<string, OptionalRouteCodec> = new Map([
  [CUSTOM_PROVIDER_DSH_ROUTES.customList, adminRoute(empty, list(customSummary, 256))],
  [
    CUSTOM_PROVIDER_DSH_ROUTES.customSave,
    adminRoute(
      fields({
        id: identifier,
        name: string(80),
        baseUrl: string(2048),
        apiKey: nullable(string(4096)),
        models: list(model, 64),
        headers: list(fields({ name: string(128), value: string(4096) }), 32),
        harness,
      }),
      customResult,
    ),
  ],
  [
    CUSTOM_PROVIDER_DSH_ROUTES.customUpdate,
    adminRoute(
      fields(
        { id: identifier, name: string(80), baseUrl: string(2048), models: list(model, 64) },
        {
          apiKey: string(4096),
          headers: list(fields({ name: string(128), value: nullable(string(4096)) }), 32),
          harness,
        },
      ),
      customResult,
    ),
  ],
  [CUSTOM_PROVIDER_DSH_ROUTES.customDelete, adminRoute(fields({ id: identifier }), customResult)],
]);

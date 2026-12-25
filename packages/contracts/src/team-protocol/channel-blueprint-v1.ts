import { isIdentifier } from "../ipc-bounded-values";
import { isChannelBlueprint } from "../ipc-chat-channels";
import { isDynamicRecord } from "../runtime-values";
import { CHANNEL_ROUTES } from "./channels-v1";
import { teamRoutePathname } from "./route-pathname";
import type { TeamProtocolV2Json } from "./webrtc-framing";

function plan(value: unknown): TeamProtocolV2Json {
  if (!isChannelBlueprint(value)) throw new Error("Invalid channel blueprint.");
  return value.map((step) => ({ agentId: step.agentId, inputs: [...step.inputs] }));
}

export function channelBlueprintRequest(path: string, value: unknown): TeamProtocolV2Json | null {
  if (teamRoutePathname(path) !== CHANNEL_ROUTES.command || !isDynamicRecord(value) || value.type !== "set-blueprint")
    return null;
  if (!isIdentifier(value.operationId) || !isIdentifier(value.channelId))
    throw new Error("Invalid channel blueprint command.");
  return {
    type: value.type,
    operationId: value.operationId,
    channelId: value.channelId,
    blueprint: plan(value.blueprint),
  };
}

export function withChannelCommandBlueprint(
  path: string,
  base: TeamProtocolV2Json,
  source: unknown,
): TeamProtocolV2Json {
  if (
    teamRoutePathname(path) !== CHANNEL_ROUTES.command ||
    !isDynamicRecord(base) ||
    !isDynamicRecord(source) ||
    source.blueprint === undefined
  )
    return base;
  if (source.type !== "save" && source.type !== "send") return base;
  if (source.type === "send" && source.recipientAgentId !== null)
    throw new Error("An addressed send cannot contain a channel blueprint.");
  return { ...base, blueprint: plan(source.blueprint) };
}

function channel(base: TeamProtocolV2Json, source: unknown): TeamProtocolV2Json {
  if (!isDynamicRecord(base) || !isDynamicRecord(source) || source.blueprint === undefined) return base;
  return { ...base, blueprint: plan(source.blueprint) };
}

export function withChannelBlueprint(path: string, base: TeamProtocolV2Json, source: unknown): TeamProtocolV2Json {
  const route = teamRoutePathname(path);
  if (route === CHANNEL_ROUTES.command) return channel(base, source);
  if (route === CHANNEL_ROUTES.list && Array.isArray(base) && Array.isArray(source))
    return base.map((item, index) => channel(item, source[index]));
  if (route !== CHANNEL_ROUTES.read || !isDynamicRecord(base) || !isDynamicRecord(source)) return base;
  const tasks = new Map(
    Array.isArray(source.tasks) ? source.tasks.filter(isDynamicRecord).map((task) => [task.id, task]) : [],
  );
  return {
    ...base,
    channel: channel(base.channel ?? null, source.channel),
    ...(Array.isArray(base.tasks)
      ? {
          tasks: base.tasks.map((task) =>
            isDynamicRecord(task) && tasks.get(task.id)?.blueprint === true ? { ...task, blueprint: true } : task,
          ),
        }
      : {}),
  };
}

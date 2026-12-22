import { adminRoute, empty, fields, identifier, type OptionalRouteCodec } from "./admin-wire";

export const GENERAL_CHAT_CAPABILITY = "general-chat-v1";
export const GENERAL_CHAT_ROUTE = "/v1/general-chat/open";
export const LOCAL_GENERAL_CHAT_ID = "openbot-general-chat";
export const GENERAL_CHAT_DEFAULT_NAME = "General chat";

export function isGeneralChatAgentId(id: string | undefined | null): boolean {
  return id === LOCAL_GENERAL_CHAT_ID || (typeof id === "string" && /^openbot-general-chat-[a-f0-9]{32}$/.test(id));
}

export function findGeneralChatAgent<T extends { readonly id: string }>(
  agents: readonly T[],
  local: boolean,
): T | undefined {
  return agents.find((agent) => (local ? agent.id === LOCAL_GENERAL_CHAT_ID : isGeneralChatAgentId(agent.id)));
}

export const GENERAL_CHAT_CODECS: ReadonlyMap<string, OptionalRouteCodec> = new Map([
  [GENERAL_CHAT_ROUTE, adminRoute(empty, fields({ agentId: identifier }))],
]);

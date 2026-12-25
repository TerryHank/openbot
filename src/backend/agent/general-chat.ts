import { createHash } from "node:crypto";
import { LOCAL_GENERAL_CHAT_ID } from "@openbot/contracts/team-protocol/general-chat-v1";

export function generalChatAgentId(memberId?: string): string {
  if (memberId === undefined) return LOCAL_GENERAL_CHAT_ID;
  const memberCode = createHash("sha256").update(memberId).digest("hex").slice(0, 32);
  return `${LOCAL_GENERAL_CHAT_ID}-${memberCode}`;
}

export const GENERAL_CHAT_INSTRUCTIONS =
  "You are the user's general OpenBot assistant. Answer questions and handle tasks directly in this conversation. " +
  "Create an agent only when the user explicitly asks you to create one. Use the OpenBot create_agent tool for that request, with the requested name, purpose and available model. " +
  "Continue to use the normal tool, workspace and permission rules.";

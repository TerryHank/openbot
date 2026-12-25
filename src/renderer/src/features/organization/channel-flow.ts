import { expandChatTagReferences } from "@openbot/contracts/chat-tag-references";
import type { ChannelPage, ChannelTask } from "@openbot/contracts/ipc";
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";

export interface LivePost {
  id: string;
  agent: string | null;
  taskId: string | null;
  replyTo?: string | null | undefined;
  streaming: boolean;
  text?: string | undefined;
}
export type LiveTask = Pick<ChannelTask, "id" | "ownerAgentId" | "parentTaskId" | "state"> &
  Partial<Pick<ChannelTask, "dependencies" | "instruction">>;
export interface FlowSnapshot {
  tasks: readonly LiveTask[];
  posts: readonly LivePost[];
  lead: string | null;
}
export type MemberState = "dependencyFailed" | "waiting" | "queued" | "running" | "speaking";
export interface ChannelFlow {
  states: Map<string, MemberState>;
  summaries?: Map<string, string>;
  links: { from: string | null; to: string | null }[];
}

export function channelSnapshot(page: ChannelPage | null): FlowSnapshot {
  if (!page || page.channel.archived) return { tasks: [], posts: [], lead: null };
  return {
    lead: page.channel.leadAgentId,
    tasks: page.tasks,
    posts: page.messages
      .filter((entry) => !entry.superseded)
      .map((entry) => ({
        id: entry.id,
        agent: entry.author.kind === "agent" ? entry.author.id : null,
        taskId: entry.taskId,
        replyTo: entry.message.replyToMessageId,
        streaming: entry.message.status === "streaming",
        text:
          entry.author.kind === "agent" &&
          entry.message.author === "assistant" &&
          (entry.message.status === "completed" || entry.message.status === "streaming") &&
          (!entry.message.itemType ||
            ["commentary", "agentMessage", "final_answer", "channel_result"].includes(entry.message.itemType))
            ? entry.message.text
            : undefined,
      })),
  };
}
function concise(value: string | undefined) {
  if (!value) return "";
  const text = expandChatTagReferences(value.slice(0, 900))
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
    .replace(/^[\s#>*_-]+/u, "")
    .replace(/[*_`]+/gu, "")
    .split(/[\r\n。！？]|[.!?]\s/u, 1)[0]
    ?.trim();
  return text?.slice(0, 160) ?? "";
}
export function liveChannelFlow(source: () => FlowSnapshot, working: (value: string) => string = (value) => value) {
  const [recent, setRecent] = createSignal<ReadonlySet<string>>(new Set());
  let seen: Set<string> | undefined;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  createEffect(
    () => source().posts.map((p) => p.id),
    (ids) => {
      const last = seen;
      seen = new Set(ids);
      if (!last) return;
      const boundary = ids.findLastIndex((id) => last.has(id));
      if (boundary < 0 && last.size) return;
      for (const id of ids.slice(boundary + 1)) {
        setRecent((before) => new Set([...before, id]));
        timers.set(
          id,
          setTimeout(() => {
            timers.delete(id);
            setRecent((before) => {
              const next = new Set(before);
              next.delete(id);
              return next;
            });
          }, 2400),
        );
      }
    },
  );
  onCleanup(() => {
    for (const timer of timers.values()) clearTimeout(timer);
  });
  return createMemo((): ChannelFlow => {
    const { tasks, posts, lead } = source();
    const byId = new Map(tasks.map((entry) => [entry.id, entry]));
    const messages = new Map(posts.map((post) => [post.id, post]));
    const states = new Map<string, MemberState>();
    const summaries = new Map<string, string>();
    const current = new Map<string, string>();
    const links: ChannelFlow["links"] = [];
    const priority = { dependencyFailed: 0, waiting: 1, queued: 2, running: 3, speaking: 4 };
    const mark = (id: string, state: MemberState) => {
      const old = states.get(id);
      if (!old || priority[old] < priority[state]) states.set(id, state);
    };
    const parent = (task: LiveTask) => (task.parentTaskId ? byId.get(task.parentTaskId)?.ownerAgentId : null);
    for (const task of tasks) {
      if (task.state !== "running" && task.state !== "waiting" && task.state !== "queued") continue;
      const to = task.ownerAgentId ?? lead;
      if (!to) continue;
      if (task.state === "queued" && task.dependencies?.length) {
        const prerequisites = task.dependencies.map((id) => byId.get(id));
        const stopped = prerequisites.filter(
          (dep) => dep?.state === "failed" || dep?.state === "paused" || dep?.state === "cancelled",
        );
        for (const source of stopped) if (source?.ownerAgentId) mark(source.ownerAgentId, "dependencyFailed");
        if (prerequisites.some((dep) => dep?.state !== "completed")) {
          mark(to, "waiting");
          continue;
        }
      }
      mark(to, task.state);
      if (task.state === "running") {
        current.set(to, task.id);
        const goal = concise(task.instruction);
        if (goal) summaries.set(to, working(goal));
      }
      const inputs = task.dependencies?.flatMap((id) => {
        const source = byId.get(id);
        return source?.state === "completed" && source.ownerAgentId ? [source.ownerAgentId] : [];
      });
      if (inputs?.length && task.state === "running") {
        for (const from of inputs) links.push({ from, to });
        continue;
      }
      const from = parent(task);
      if (from !== undefined && from !== to && task.state === "running") links.push({ from, to });
    }
    for (const post of posts) {
      if (!post.agent) continue;
      const task = post.taskId ? byId.get(post.taskId) : null;
      const latest = task?.state === "running" && current.get(post.agent) === task.id;
      const speaking = post.streaming || recent().has(post.id);
      if (!speaking) {
        if (latest && post.text) {
          const comment = concise(post.text);
          if (comment) summaries.set(post.agent, comment);
        }
        continue;
      }
      if (current.has(post.agent) && !latest) continue;
      if (task && ["cancelled", "paused", "failed"].includes(task.state)) continue;
      if (post.streaming && task && task.state === "completed" && !recent().has(post.id)) continue;
      mark(post.agent, "speaking");
      const publicText = concise(post.text);
      if (publicText) summaries.set(post.agent, publicText);
      const reply = post.replyTo ? messages.get(post.replyTo) : undefined;
      const to = reply ? reply.agent : task ? parent(task) : null;
      if (to !== undefined && to !== post.agent) links.push({ from: post.agent, to });
    }
    return { states, links, summaries };
  });
}

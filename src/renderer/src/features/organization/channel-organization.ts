import { expandChatTagReferences } from "@openbot/contracts/chat-tag-references";
import type { ChannelBlueprintStep } from "@openbot/contracts/ipc";

import type { JSX } from "@solidjs/web";
import type { ChannelFlow } from "./channel-flow";
import { type OrgEdge, type OrgGraph, type OrgNode, readGraph } from "./organization-graph";

export interface ChannelAgent {
  id: string;
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  model?: string | undefined;
}

export interface ChannelTeam {
  name: string;
  goal: string;
  addMembers?: () => JSX.Element;
  edit?: ((id: string) => JSX.Element) | undefined;
  onGraph?: (graph: OrgGraph, persist?: boolean) => void;
  blueprint?: readonly ChannelBlueprintStep[] | undefined;
  saving?: boolean | undefined;
  currentGraph?: OrgGraph | undefined;
  recipient: string | undefined;
  onAddress: (agentId: string) => void;
  avatar?: (id: string) => JSX.Element;
  activity: ChannelFlow;
  readOnly: boolean;
}

export function teamGoal(text: string) {
  return expandChatTagReferences(text).trim();
}

function position(nodes: OrgNode[], top: number, columns: number, center: number) {
  for (const [i, node] of nodes.entries()) {
    const row = Math.floor(i / columns);
    const width = Math.min(columns, nodes.length - row * columns);
    node.x = center - 96 + ((i % columns) - (width - 1) / 2) * 242;
    node.y = top + row * 148;
  }
}

export function swarmLayout(items: OrgNode[]): OrgGraph {
  const nodes = items.map((node): OrgNode => ({ id: node.id, agentId: node.agentId, x: 0, y: 0 }));
  const workers = nodes;
  const columns = Math.max(1, Math.ceil(Math.sqrt(workers.length)));
  const center = Math.max(630, columns * 121);
  const edges: OrgEdge[] = [];
  position(workers, 230, columns, center);
  for (const [i, worker] of workers.entries()) {
    const column = i % columns;
    const prior = workers[i - 1];
    if (prior && column > 0) edges.push({ from: prior.id, to: worker.id, kind: "peer" });
    if (i < columns) continue;
    const rowStart = (Math.floor(i / columns) - 1) * columns;
    const partial = workers.length - Math.floor(i / columns) * columns;
    const shift = (columns - Math.min(columns, partial)) / 2;
    for (let j = 0; j < columns; j++) {
      const above = workers[rowStart + j];
      if (!above) continue;
      const delta = Math.abs(column + shift - j);
      if (delta <= 0.5 || (delta === 1 && (Math.floor(i / columns) % 2 === 1 ? column : j) === Math.floor(columns / 2)))
        edges.push({ from: above.id, to: worker.id, kind: "peer" });
    }
  }
  return { layout: "swarm", nodes, edges };
}

export function channelGraph(members: readonly ChannelAgent[]): OrgGraph {
  return swarmLayout(members.map((agent, index) => ({ id: `member-${index}`, agentId: agent.id, x: 0, y: 0 })));
}

export function syncMembers(graph: OrgGraph, members: readonly ChannelAgent[]): OrgGraph {
  const ids = new Set(members.map((m) => m.id));
  const kept = graph.nodes.filter((n) => ids.has(n.agentId));
  const bound = new Set(kept.map((n) => n.agentId));
  const added = members.filter((m) => !bound.has(m.id));
  if (!added.length && kept.length === graph.nodes.length && kept.every((node, i) => node === graph.nodes[i]))
    return graph;
  const active = new Set(kept.map((n) => n.id));
  const edges = graph.edges.filter((e) => active.has(e.from) && active.has(e.to));
  const nodes = [...kept];
  let serial = 0;
  for (const agent of added) {
    while (active.has(`member-${serial}`)) serial++;
    const id = `member-${serial++}`;
    const point = { x: 0, y: 0 };
    let nearest: OrgNode | undefined;
    if (graph.layout !== "swarm") {
      const center = nodes[0] ?? { x: 534, y: 230 };
      let best = Infinity;
      for (let y = 230; y <= 5800; y += 148)
        for (let x = 50; x <= 5750; x += 242) {
          const distance = Math.abs(x - center.x) + Math.abs(y - center.y);
          if (distance >= best || nodes.some((n) => Math.abs(n.x - x) < 210 && Math.abs(n.y - y) < 104)) continue;
          best = distance;
          Object.assign(point, { x, y });
        }
      nearest = [...nodes].sort(
        (a, b) => Math.hypot(a.x - point.x, a.y - point.y) - Math.hypot(b.x - point.x, b.y - point.y),
      )[0];
    }
    nodes.push({ id, agentId: agent.id, ...point });
    if (nearest) edges.push({ kind: "peer", from: nearest.id, to: id });
  }
  return graph.layout === "swarm" ? swarmLayout(nodes) : { layout: "custom", nodes, edges };
}

export function readChannelGraph(key: string) {
  try {
    return readGraph(localStorage.getItem(key));
  } catch {
    return undefined;
  }
}

export function channelPlanGraph(
  scope: string,
  serverId: string | undefined,
  channelId: string,
  agents: readonly ChannelAgent[],
  editing?: OrgGraph,
) {
  const key = JSON.stringify([scope, serverId, channelId]);
  const saved = editing ?? readChannelGraph(`openbot-organization-v2:${key}`);
  return saved ? syncMembers(saved, agents) : channelGraph(agents);
}

export function channelGraphWithPlan(graph: OrgGraph, plan: readonly ChannelBlueprintStep[]): OrgGraph {
  const nodes = new Map(graph.nodes.map((node) => [node.agentId, node]));
  const edges: OrgEdge[] = [];
  for (const step of plan) {
    const target = nodes.get(step.agentId);
    if (!target) continue;
    for (const input of step.inputs) {
      const source = nodes.get(input);
      if (source) edges.push({ from: source.id, to: target.id, kind: "flow" });
    }
  }
  const linked = new Set(edges.map((edge) => [edge.from, edge.to].sort().join(":")));
  const peers = graph.edges.filter(
    (edge) => edge.kind === "peer" && !linked.has([edge.from, edge.to].sort().join(":")),
  );
  return { ...graph, edges: [...peers, ...edges] };
}

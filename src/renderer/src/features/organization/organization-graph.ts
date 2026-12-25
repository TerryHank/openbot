import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import { type ChannelBlueprintStep, isChannelBlueprint } from "@openbot/contracts/ipc";
import { z } from "zod";
export const relations = ["peer", "flow"] as const;
export type Relation = (typeof relations)[number];
export interface OrgNode {
  id: string;
  agentId: string;
  x: number;
  y: number;
}
export interface OrgEdge {
  returned?: boolean;
  from: string;
  to: string;
  kind: Relation;
}
export interface OrgGraph {
  layout?: "swarm" | "custom" | undefined;
  nodes: OrgNode[];
  edges: OrgEdge[];
}
const maxNodes = INPUT_LIMITS.hostAgents;
export const nodeWidth = 192;
export const nodeHeight = 76;
export const worldWidth = 6000;
export const worldHeight = 6000;
export const clampX = (x: number) => Math.min(worldWidth - nodeWidth, Math.max(0, Math.round(x)));
export const clampY = (y: number) => Math.min(worldHeight - nodeHeight, Math.max(0, Math.round(y)));

export function blueprint(graph: OrgGraph): ChannelBlueprintStep[] {
  const agents = new Map(graph.nodes.map((n) => [n.id, n.agentId]));
  const inputs = new Map<string, string[]>(graph.nodes.map((node) => [node.agentId, []]));
  for (const { from, to, kind } of graph.edges) {
    const source = agents.get(from);
    const target = agents.get(to);
    if (!source || !target || source === target) return [];
    if (!inputs.has(source)) inputs.set(source, []);
    if (!inputs.has(target)) inputs.set(target, []);
    if (kind === "flow") inputs.get(target)?.push(source);
  }
  return [...inputs].map(([agentId, ids]) => ({ agentId, inputs: ids }));
}

export function connect(graph: OrgGraph, edge: OrgEdge) {
  if (edge.from === edge.to) return "invalid";
  const other = graph.edges.filter(
    (e) => !((e.from === edge.from && e.to === edge.to) || (e.from === edge.to && e.to === edge.from)),
  );
  if (
    graph.edges.some(
      (e) =>
        e.kind === edge.kind &&
        ((e.from === edge.from && e.to === edge.to) || (e.kind === "peer" && e.to === edge.from && e.from === edge.to)),
    )
  )
    return "duplicate";
  const next = { ...graph, edges: [...other, edge] };
  if (!isChannelBlueprint(blueprint(next))) return "cycle";
  return next;
}
const graphSchema = z.object({
  layout: z.enum(["swarm", "custom"]).optional(),
  nodes: z
    .array(
      z.object({
        id: z
          .string()
          .min(1)
          .max(100)
          .regex(/^[a-zA-Z0-9-]+$/),
        agentId: z.string().min(1).max(200).optional(),
        x: z.number(),
        y: z.number(),
      }),
    )
    .max(maxNodes),
  edges: z
    .array(z.object({ from: z.string(), to: z.string(), kind: z.enum(["peer", "flow", "reports", "review"]) }))
    .max(maxNodes * maxNodes),
});
export function readGraph(value: string | null): OrgGraph | undefined {
  if (!value) return;
  try {
    const saved = graphSchema.parse(JSON.parse(value));
    const nodes = saved.nodes.flatMap((n) =>
      n.agentId ? [{ id: n.id, agentId: n.agentId, x: clampX(n.x), y: clampY(n.y) }] : [],
    );
    const ids = new Set(nodes.map((n) => n.id));
    if (ids.size !== nodes.length || new Set(nodes.map((n) => n.agentId)).size !== nodes.length) return;
    const seen = new Set<string>();
    const edges = saved.edges.flatMap(({ from, to, kind }): OrgEdge[] => {
      const key = [from, to].sort().join(":");
      if (!ids.has(from) || !ids.has(to) || from === to || seen.has(key)) return [];
      seen.add(key);
      return [{ from, to, kind: kind === "flow" ? "flow" : "peer" }];
    });
    const graph = { layout: saved.layout, nodes, edges };
    if (!edges.length || isChannelBlueprint(blueprint(graph))) return graph;
  } catch {
    return;
  }
}

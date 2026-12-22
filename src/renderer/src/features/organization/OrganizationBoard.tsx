import { ArrowLeftRight, Bot, Button, Minus, Plus, Scan } from "@openbot/ui";
import { type Camera, glideCamera } from "@openbot/ui/features/workflows/workflow-camera";
import { useText } from "@openbot/ui/text";

import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { ChannelFlow } from "./channel-flow";
import type { ChannelTeam } from "./channel-organization";
import {
  clampX,
  clampY,
  nodeHeight,
  nodeWidth,
  type OrgEdge,
  type OrgGraph,
  type OrgNode,
  type Relation,
  worldHeight,
  worldWidth,
} from "./organization-graph";

const stateLabels = {
  dependencyFailed: "workflow.org.dependencyFailed",
  speaking: "workflow.org.speaking",
  waiting: "workflow.org.waiting",
  queued: "workflow.org.queued",
  running: "workflow.org.running",
} as const;

type Point = { x: number; y: number };
const midX = nodeWidth / 2;
const midY = nodeHeight / 2;

function linkPath(source: OrgNode, target: OrgNode, kind: Relation) {
  const x = source.x + midX,
    y = source.y + nodeHeight,
    tx = target.x + midX,
    ty = target.y;
  if (kind === "peer") {
    if (Math.abs(ty - source.y) >= nodeHeight) {
      const direction = ty > source.y ? 1 : -1;
      const startY = source.y + midY + direction * midY;
      const endY = ty + midY - direction * midY;
      const offset = Math.sign(tx - x) * 42;
      return `M${x + offset} ${startY} L${tx - offset} ${endY}`;
    }
    const dir = tx > x ? 1 : -1;
    const start = x + dir * midX,
      end = tx - dir * midX;
    return `M${start} ${y - midY} C${start + dir * 34} ${y - midY} ${end - dir * 34} ${ty + midY} ${end} ${ty + midY}`;
  }
  const center = (y + ty) / 2;
  const bend = Math.min(Math.abs(tx - x) / 2, Math.max(0, (ty - y) / 3), 14);
  const dx = Math.sign(tx - x) * bend;
  if (ty < y + 12) return `M${x} ${y} C${x} ${y + 80} ${tx} ${ty - 80} ${tx} ${ty - 4}`;
  return `M${x} ${y} V${center - bend} q0 ${bend} ${dx} ${bend} H${tx - dx} q${dx} 0 ${dx} ${bend} V${ty - 4}`;
}

export function OrganizationBoard(props: {
  graph: OrgGraph;
  channel: ChannelTeam;
  selection: string;
  recipient?: string | undefined;
  onAddress?: ((id: string) => void) | undefined;
  edge: OrgEdge | undefined;
  kind: Relation;
  locked: boolean;
  flow?: ChannelFlow | undefined;
  label: (node: OrgNode) => string;
  nodeStatus?: (node: OrgNode) => string;
  goalLabel?: string;
  subtitle: (node: OrgNode) => string;
  onSelect: (id: string) => void;
  onEdge: (edge: OrgEdge) => void;
  onLink: (edge: OrgEdge) => void;
  onMove: (id: string, point: Point) => void;
  fitRequest: number;
}) {
  const { t } = useText();
  const avatar = untrack(() => props.channel.avatar);
  let viewport!: HTMLDivElement;
  const [camera, setCamera] = createSignal<Camera>({ x: 0, y: 0, scale: 1 });
  const [moving, setMoving] = createSignal<(Point & { id: string }) | null>(null);
  const [wire, setWire] = createSignal<{ start: Point; end: Point; target?: string | undefined } | null>(null);
  const [armed, setArmed] = createSignal<{ id: string; reverse: boolean }>();
  let release: (() => void) | undefined;
  let gesture:
    | {
        pointer: number;
        origin: Point;
        camera: Camera;
        node?: OrgNode | undefined;
        link?: boolean | undefined;
        reverse: boolean;
      }
    | undefined;
  let endFlight: (() => void) | undefined;
  const nodes = createMemo(() =>
    props.graph.nodes.map((n) => {
      const next = moving();
      return next?.id === n.id ? { ...n, x: next.x, y: next.y } : n;
    }),
  );
  const goalBox = createMemo(() => {
    if (!props.channel.goal || !props.graph.nodes.length) return undefined;
    const items = props.graph.nodes;
    const left = Math.min(...items.map((n) => n.x));
    const right = Math.max(...items.map((n) => n.x + nodeWidth));
    const width = Math.max(300, Math.min(610, right - left));
    return { x: (left + right - width) / 2, width, goal: Math.min(...items.map((n) => n.y)) - 114 };
  });
  const paths = createMemo(() => {
    const index = new Map(nodes().map((node) => [node.id, node]));
    return props.graph.edges.flatMap((edge) => {
      const a = index.get(edge.from),
        b = index.get(edge.to);
      return a && b ? [{ edge, path: linkPath(a, b, edge.kind) }] : [];
    });
  });
  const view = () => ({ width: viewport.clientWidth, height: viewport.clientHeight });
  const movement = createMemo(() => {
    const links = props.flow?.links ?? [];
    const points = nodes();
    const member = (id: string | null) => points.find((n) => n.agentId === id);
    const flows = new Map<string, string>();
    for (const link of links) {
      const from = member(link.from);
      const to = member(link.to);
      if (!from || !to) {
        const target = from ?? to;
        const box = goalBox();
        if (!target || !box) continue;
        const x = target.x + midX;
        const start = Math.max(box.x + 14, Math.min(x, box.x + box.width - 14));
        const route = `M${start} ${box.goal + 58} L${x} ${target.y - 7}`;
        flows.set(`${from ? "-" : "+"}${route}`, route);
        continue;
      }
      if (from === to) continue;
      const match = paths().find(
        ({ edge }) => (edge.from === from.id && edge.to === to.id) || (edge.to === from.id && edge.from === to.id),
      );
      const reversed = match?.edge.to === from.id;
      const path = match?.path ?? linkPath(from, to, Math.abs(from.y - to.y) < nodeHeight ? "peer" : "flow");
      flows.set((reversed ? "-" : "+") + path, path);
    }
    return [...flows].map(([key, path]) => ({ path, reversed: key.startsWith("-") }));
  });
  function place(next: Camera, animate = false) {
    endFlight?.();
    if (animate) endFlight = glideCamera(camera(), next, "step", view(), (value) => setCamera(value));
    else setCamera(next);
  }
  function fitView(animate = false) {
    if (!viewport) return;
    const items = untrack(() => props.graph.nodes);
    const objectiveBounds = untrack(goalBox);
    const left = items.length ? Math.min(objectiveBounds?.x ?? Infinity, ...items.map((n) => n.x)) : 0;
    const top = objectiveBounds?.goal ?? (items.length ? Math.min(...items.map((n) => n.y)) : 0);
    const width = items.length
      ? Math.max(
          objectiveBounds ? objectiveBounds.x + objectiveBounds.width : 0,
          ...items.map((n) => n.x + nodeWidth),
        ) -
        left +
        (objectiveBounds ? 8 : 36)
      : worldWidth;
    const height = items.length
      ? Math.max(...items.map((n) => n.y)) + nodeHeight - top + (objectiveBounds ? 12 : 40)
      : worldHeight;
    const screen = view();
    const scale = Math.max(
      0.23,
      Math.min(1.24, (screen.width - 32) / width, (screen.height - (objectiveBounds ? 112 : 150)) / height),
    );
    place(
      {
        scale,
        x: (screen.width - width * scale) / 2 - left * scale,
        y: (screen.height - height * scale) / 2 - top * scale - 4,
      },
      animate,
    );
  }
  function zoom(factor: number, center?: Point) {
    const current = camera();
    const scale = Math.min(2.4, Math.max(0.23, current.scale * factor));
    const at = center ?? { x: viewport.clientWidth / 2, y: viewport.clientHeight / 2 };
    place(
      {
        scale,
        x: at.x - ((at.x - current.x) * scale) / current.scale,
        y: at.y - ((at.y - current.y) * scale) / current.scale,
      },
      !center,
    );
  }
  const local = (event: MouseEvent) => {
    const box = viewport.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  function hit(point: Point, from: string) {
    const { scale, x, y } = camera();
    let nearest: string | undefined;
    let distance = 22;
    for (const other of nodes()) {
      if (other.id === from) continue;
      const left = x + other.x * scale,
        top = y + other.y * scale;
      const d = Math.hypot(
        Math.max(left - point.x, 0, point.x - left - nodeWidth * scale),
        Math.max(top - point.y, 0, point.y - top - nodeHeight * scale),
      );
      if (d < distance) {
        distance = d;
        nearest = other.id;
      }
    }
    return nearest;
  }
  function connect(id: string, to: string, reverse: boolean) {
    setArmed(undefined);
    if (id === to) return;
    props.onLink({ from: reverse ? to : id, to: reverse ? id : to, kind: props.kind });
  }
  function select(node: OrgNode) {
    const current = armed();
    if (current) {
      connect(current.id, node.id, current.reverse);
      return;
    }
    props.onSelect(node.id);
    if (node.agentId) props.onAddress?.(node.agentId);
  }
  function clear() {
    release?.();
    release = undefined;
    gesture = undefined;
    setMoving(null);
    setWire(null);
  }
  function start(event: PointerEvent, node?: OrgNode, link = false, reverse = false) {
    if (event.button !== 0 || gesture) return;
    event.stopPropagation();
    if (props.locked && node) return;
    event.preventDefault();
    endFlight?.();
    const origin = local(event);
    gesture = { pointer: event.pointerId, origin, camera: camera(), node, link, reverse };
    if (link) setWire({ start: origin, end: origin });
    if (!node) {
      setArmed(undefined);
      props.onSelect("");
    }
    const cancel = () => {
      clear();
      setArmed(undefined);
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", finish, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("blur", cancel);
    release = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", finish, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("blur", cancel);
    };
  }
  function move(event: PointerEvent) {
    if (!gesture || gesture.pointer !== event.pointerId) return;
    const { origin, camera: base, node, link } = gesture;
    const end = local(event);
    const x = end.x - origin.x,
      y = end.y - origin.y;
    if (link && node) setWire({ start: origin, end, target: hit(end, node.id) });
    else if (Math.hypot(x, y) >= 4) {
      if (node) setMoving({ id: node.id, x: clampX(node.x + x / base.scale), y: clampY(node.y + y / base.scale) });
      else place({ ...base, x: base.x + x, y: base.y + y });
    }
  }
  function finish(event: PointerEvent) {
    if (!gesture || gesture.pointer !== event.pointerId) return;
    const { origin, camera: base, node, link, reverse } = gesture;
    const end = local(event);
    const moved = Math.hypot(end.x - origin.x, end.y - origin.y) >= 4;
    clear();
    if (!node || props.locked) return;
    if (link) {
      const target = hit(end, node.id);
      const current = armed();
      if (target) connect(node.id, target, reverse);
      else if (!moved && current) connect(current.id, node.id, current.reverse);
      else setArmed(moved ? undefined : { id: node.id, reverse });
    } else if (!moved) select(node);
    else {
      setArmed(undefined);
      props.onMove(node.id, {
        x: clampX(node.x + (end.x - origin.x) / base.scale),
        y: clampY(node.y + (end.y - origin.y) / base.scale),
      });
    }
  }
  createEffect(
    () => [props.fitRequest, Boolean(props.channel.goal)] as const,
    () => {
      if (viewport) fitView();
    },
  );
  onSettled(() => {
    const handle = (event: WheelEvent) => {
      event.preventDefault();
      if (!gesture) zoom(Math.exp(-event.deltaY * 0.0016), local(event));
    };
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clear();
        setArmed(undefined);
      }
    };
    window.addEventListener("keydown", cancelOnEscape);
    const resize = new ResizeObserver(() => {
      if (!gesture) fitView();
    });
    resize.observe(viewport);
    viewport.addEventListener("wheel", handle, { passive: false });
    fitView();
    return () => {
      release?.();
      window.removeEventListener("keydown", cancelOnEscape);
      resize.disconnect();
      viewport.removeEventListener("wheel", handle);
      endFlight?.();
    };
  });
  const marker = (kind: Relation) => `url(#org-arrow-${kind})`;
  const zoomLabel = () => `${Math.round(camera().scale * 100)}%`;
  return (
    <div class="org-board" data-fit={props.fitRequest} ref={viewport}>
      <div
        class="org-grid"
        onPointerDown={(e) => start(e)}
        style={{
          "background-size": `${24 * camera().scale}px ${24 * camera().scale}px`,
          "background-position": `${camera().x}px ${camera().y}px`,
        }}
      />
      <div
        class="org-world"
        style={{ transform: `translate(${camera().x}px,${camera().y}px) scale(${camera().scale})` }}
      >
        <svg class="org-lines" width={worldWidth} height={worldHeight} aria-hidden="true">
          <defs>
            <For each={["flow"]}>
              {(kind) => (
                <marker
                  id={`org-arrow-${kind}`}
                  markerWidth="8"
                  markerHeight="8"
                  refX="7"
                  refY="4"
                  orient="auto-start-reverse"
                  markerUnits="userSpaceOnUse"
                >
                  <path d="M0 0 L8 4 L0 8 Z" class="org-marker" data-kind={kind} />
                </marker>
              )}
            </For>
          </defs>
          <For each={paths()}>
            {({ edge, path }) => (
              <g
                class="org-edge"
                data-kind={edge.kind}
                data-selected={String(props.edge === edge)}
                data-hot={String(props.selection === edge.from || props.selection === edge.to)}
              >
                <path
                  d={path}
                  class="org-line"
                  marker-start={edge.returned ? marker(edge.kind) : undefined}
                  marker-end={edge.kind === "peer" || edge.returned ? undefined : marker(edge.kind)}
                />
                <path
                  d={path}
                  class="org-hit"
                  onPointerDown={(event) => {
                    if (props.locked) return;
                    event.stopPropagation();
                    props.onEdge(edge);
                  }}
                />
              </g>
            )}
          </For>
          <For each={movement()}>
            {(line) => <path class="org-flow" d={line.path} data-reverse={String(line.reversed)} />}
          </For>
        </svg>
        <Show when={goalBox()}>
          {(box) => (
            <>
              <div
                class="org-objective"
                style={{ left: `${box().x}px`, top: `${box().goal}px`, width: `${box().width}px` }}
                title={props.channel.goal}
              >
                <strong>{props.goalLabel ?? t("workflow.org.goalSource")}</strong>
                <span>{props.channel.goal || t("workflow.org.goalEmpty")}</span>
              </div>
            </>
          )}
        </Show>
        <For each={nodes()} keyed={(node) => node.id}>
          {(item) => {
            const n = () => item();
            const phase = () => props.flow?.states.get(n().agentId ?? "");
            const description = () => {
              if (props.nodeStatus) return props.nodeStatus(n());
              const status = phase();
              if (status === "speaking" || status === "running")
                return props.flow?.summaries?.get(n().agentId) || props.subtitle(n());
              return status ? t(stateLabels[status]) : props.subtitle(n());
            };
            return (
              <div
                class="org-node"
                data-org-node={n().id}
                title={
                  (props.nodeStatus || phase()) && description()
                    ? [props.label(n()), description()].join("\n")
                    : props.label(n())
                }
                data-selected={String(props.selection === n().id)}
                data-active={String(Boolean(phase()))}
                data-state={phase()}
                data-target={String(wire()?.target === n().id)}
                data-armed={String(armed()?.id === n().id)}
                data-recipient={String(!!n().agentId && props.recipient === n().agentId)}
                style={{ left: `${n().x}px`, top: `${n().y}px`, width: `${nodeWidth}px`, height: `${nodeHeight}px` }}
              >
                <Button
                  class="org-card"
                  variant="ghost"
                  onPointerDown={(event) => start(event, n())}
                  onClick={(event) => {
                    if (props.locked || event.detail === 0) select(n());
                  }}
                >
                  <span class="org-avatar">
                    <Show when={avatar && n().agentId} keyed fallback={<Bot />}>
                      {(id) => avatar?.(id)}
                    </Show>
                  </span>
                  <span class="org-identity">
                    <strong>{props.label(n())}</strong>
                    <small>{description()}</small>
                  </span>
                </Button>
                <Show when={!props.locked}>
                  <Button
                    class="org-inlet"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("workflow.org.inlet")}
                    title={t("workflow.org.inlet")}
                    disabled={props.locked}
                    onPointerDown={(event) => start(event, n(), true, true)}
                    onClick={(event) => {
                      if (event.detail === 0 && !props.locked) setArmed({ id: n().id, reverse: true });
                    }}
                  >
                    <Plus />
                  </Button>
                  <Button
                    class="org-port"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("workflow.org.connect")}
                    title={t("workflow.org.connect")}
                    disabled={props.locked}
                    onPointerDown={(event) => start(event, n(), true)}
                    onClick={(event) => {
                      if (event.detail === 0 && !props.locked) setArmed({ id: n().id, reverse: false });
                    }}
                  >
                    <Plus />
                  </Button>
                </Show>
              </div>
            );
          }}
        </For>
      </div>
      <Show when={wire()}>
        {(line) => (
          <svg class="org-wire" aria-hidden="true">
            <path
              class="org-line"
              data-kind={props.kind}
              d={`M${line().start.x} ${line().start.y} C${line().start.x} ${(line().start.y + line().end.y) / 2} ${line().end.x} ${(line().start.y + line().end.y) / 2} ${line().end.x} ${line().end.y}`}
            />
          </svg>
        )}
      </Show>
      <Show when={armed() || wire()}>
        <span class="org-link-help">{t("workflow.org.linkHelp")}</span>
      </Show>
      <div class="org-zoom">
        <Button variant="ghost" size="icon-sm" aria-label={t("workflow.org.zoomOut")} onClick={() => zoom(0.8)}>
          <Minus />
        </Button>
        <Button variant="ghost" size="sm" onClick={() => zoom(1 / camera().scale)}>
          {zoomLabel()}
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label={t("workflow.org.zoomIn")} onClick={() => zoom(1.25)}>
          <Plus />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label={t("workflow.org.fit")} onClick={() => fitView(true)}>
          <Scan />
        </Button>
      </div>
      <div class="org-help">
        <ArrowLeftRight />
        {t("workflow.org.drag")}
      </div>
    </div>
  );
}

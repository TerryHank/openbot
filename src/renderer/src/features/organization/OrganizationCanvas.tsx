import type { AppTextKey } from "@openbot/i18n";
import { Button, Network, Redo2, Trash2, Undo2, X } from "@openbot/ui";
import { PageHeader } from "@openbot/ui/features/window/PageHeader";
import { useText } from "@openbot/ui/text";
import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import {
  type ChannelAgent,
  type ChannelTeam,
  channelGraph,
  channelGraphWithPlan,
  readChannelGraph,
  swarmLayout,
  syncMembers,
} from "./channel-organization";
import { OrganizationBoard } from "./OrganizationBoard";
import {
  blueprint,
  connect,
  type OrgEdge,
  type OrgGraph,
  type OrgNode,
  type Relation,
  relations,
} from "./organization-graph";
import "./organization.css";

export function OrganizationCanvas(props: { serverId: string; agents: readonly ChannelAgent[]; channel: ChannelTeam }) {
  const { t } = useText();
  const key = untrack(() => `openbot-organization-v2:${props.serverId}`);
  const addMembers = untrack(() => props.channel.addMembers);
  const prior = untrack(() => readChannelGraph(`openbot-organization-v1:${props.serverId}`));
  const [graph, setGraph] = createSignal<OrgGraph>(
    untrack(() => {
      const loaded = props.channel.currentGraph ?? readChannelGraph(key);
      const graph = loaded ? syncMembers(loaded, props.agents) : channelGraph(props.agents);
      return props.channel.blueprint ? channelGraphWithPlan(graph, props.channel.blueprint) : graph;
    }),
  );
  const [history, setHistory] = createSignal<OrgGraph[]>([]);
  const [future, setFuture] = createSignal<OrgGraph[]>([]);
  const [selected, setSelected] = createSignal("");
  const [edge, setEdge] = createSignal<OrgEdge>();
  const [kind, setKind] = createSignal<Relation>("flow");
  const [notice, setNotice] = createSignal<AppTextKey>();
  const [fitSequence, setFit] = createSignal(0);
  const plan = createMemo(() => blueprint(graph()));
  const member = (item: OrgNode) => props.agents.find((a) => a.id === item.agentId);
  const profile = createMemo(() => {
    const item = graph().nodes.find((n) => n.id === selected());
    return item && member(item);
  });
  const label = (item: OrgNode) => member(item)?.name ?? t("workflow.org.unavailable");
  const subtitle = (item: OrgNode) =>
    member(item)?.title?.trim() || member(item)?.model || member(item)?.description || "";
  function pick(id: string) {
    setSelected(id);
    setEdge(undefined);
    setNotice(undefined);
  }
  function update(next: OrgGraph, persist = true) {
    setGraph(next);
    props.channel.onGraph?.(next, persist);
    pick(next.nodes.some((n) => n.id === selected()) ? selected() : "");
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      setNotice("workflow.org.saveFailed");
    }
  }
  createEffect(
    () => props.agents.map((a) => a.id).join("\u0000"),
    () => {
      untrack(() => {
        const before = graph();
        const next = syncMembers(before, props.agents);
        if (next === before) return;
        setHistory([]);
        setFuture([]);
        update(next);
        setFit((n) => n + 1);
      });
    },
  );
  let hostPlan = untrack(() => JSON.stringify(props.channel.blueprint ?? null));
  createEffect(
    () => `${props.channel.saving ? "pending" : "ready"}:${JSON.stringify(props.channel.blueprint ?? null)}`,
    () =>
      untrack(() => {
        if (props.channel.saving || !props.channel.blueprint) return;
        const next = JSON.stringify(props.channel.blueprint);
        if (next === hostPlan) return;
        hostPlan = next;
        update(channelGraphWithPlan(syncMembers(graph(), props.agents), props.channel.blueprint), false);
      }),
  );
  function commit(next: OrgGraph, layout = false) {
    if (props.channel.readOnly) return;
    setHistory((h) => [...h.slice(-39), graph()]);
    setFuture([]);
    update(layout ? next : { ...next, layout: "custom" });
    if (layout) setFit((n) => n + 1);
  }
  function travel(back: boolean) {
    const source = back ? history() : future();
    const next = source.at(-1);
    if (!next || props.channel.readOnly) return;
    (back ? setHistory : setFuture)(source.slice(0, -1));
    (back ? setFuture : setHistory)((h) => [...h, graph()]);
    update(next);
    setFit((n) => n + 1);
  }
  function link(value: OrgEdge) {
    const next = connect(graph(), value);
    if (typeof next === "string")
      setNotice(
        next === "cycle"
          ? "workflow.org.cycle"
          : next === "duplicate"
            ? "workflow.org.duplicate"
            : "workflow.org.invalid",
      );
    else commit(next);
  }
  return (
    <main class="org-page org-docked">
      <PageHeader title={t("workflow.org.swarm")} class="org-header">
        <span class="org-size">{graph().nodes.length}</span>
        <Show when={!props.channel.readOnly}>{addMembers?.()}</Show>
      </PageHeader>
      <div class="org-content">
        <section class="org-space" aria-label={t("workflow.org.title")}>
          <div class="org-toolbar">
            <Button
              variant="ghost"
              size="icon-sm"
              title={t("workflow.org.resetSwarm")}
              aria-label={t("workflow.org.resetSwarm")}
              disabled={props.channel.readOnly}
              onClick={() => commit(swarmLayout(graph().nodes), true)}
            >
              <Network />
            </Button>
            <Show when={prior}>
              {(previous) => (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={props.channel.readOnly}
                  onClick={() => commit(syncMembers(previous(), props.agents), true)}
                >
                  {t("workflow.org.prior")}
                </Button>
              )}
            </Show>
            <For each={relations}>
              {(value) => (
                <Button
                  size="sm"
                  variant="ghost"
                  data-kind={value}
                  aria-pressed={kind() === value ? "true" : "false"}
                  title={t(value === "peer" ? "workflow.org.peerHint" : "workflow.org.flowHint")}
                  onClick={() => setKind(value)}
                >
                  <i />
                  {t(value === "peer" ? "workflow.org.peer" : "workflow.org.flow")}
                </Button>
              )}
            </For>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("workflow.org.undo")}
              disabled={props.channel.readOnly || !history().length}
              onClick={() => travel(true)}
            >
              <Undo2 />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("workflow.org.redo")}
              disabled={props.channel.readOnly || !future().length}
              onClick={() => travel(false)}
            >
              <Redo2 />
            </Button>
          </div>
          <OrganizationBoard
            graph={graph()}
            channel={props.channel}
            selection={selected()}
            edge={edge()}
            kind={kind()}
            locked={props.channel.readOnly}
            flow={props.channel.activity}
            recipient={props.channel.recipient}
            onAddress={props.channel.onAddress}
            label={label}
            subtitle={subtitle}
            onSelect={pick}
            onEdge={(value) => {
              pick("");
              setEdge(value);
            }}
            onLink={link}
            onMove={(id, point) =>
              commit({ ...graph(), nodes: graph().nodes.map((n) => (n.id === id ? { ...n, ...point } : n)) })
            }
            fitRequest={fitSequence()}
          />
        </section>
        <Show when={profile() || edge() || notice() || !plan().length}>
          <aside
            class="org-panel"
            data-profile={profile() && props.channel.edit && !props.channel.readOnly ? "true" : "false"}
          >
            <Show when={profile()?.id} keyed>
              {(id) => (
                <>
                  <Button
                    class="org-close-profile"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t("workflow.org.closeInfo")}
                    onClick={() => pick("")}
                  >
                    <X />
                  </Button>
                  <Show
                    when={props.channel.edit && !props.channel.readOnly}
                    fallback={
                      <div class="org-profile">
                        <strong>{profile()?.name}</strong>
                        <p>{profile()?.description}</p>
                        <small>{profile()?.model}</small>
                      </div>
                    }
                  >
                    {props.channel.edit?.(id)}
                  </Show>
                </>
              )}
            </Show>
            <Show when={edge() || notice() || !plan().length}>
              <section class="org-section">
                <Show when={edge()}>
                  {(value) => (
                    <div class="org-relation">
                      <span>{t(value().kind === "peer" ? "workflow.org.peer" : "workflow.org.flow")}</span>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={props.channel.readOnly}
                        onClick={() => commit({ ...graph(), edges: graph().edges.filter((e) => e !== value()) })}
                      >
                        <Trash2 />
                        {t("workflow.org.disconnect")}
                      </Button>
                    </div>
                  )}
                </Show>
                <Show when={notice() ?? (!plan().length ? "workflow.org.noFlow" : undefined)}>
                  {(message) => <span role="alert">{t(message())}</span>}
                </Show>
              </section>
            </Show>
          </aside>
        </Show>
      </div>
    </main>
  );
}

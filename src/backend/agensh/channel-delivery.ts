import type { ChannelMessage } from "@openbot/contracts/ipc";

interface UEM {
  event_id: string;
  source: string;
  kind: string;
  summary: string;
  observed_at: string;
}

function defaultRenderUEM(uem: UEM): string {
  return [
    "[event]",
    `event_id=${uem.event_id}`,
    `source=${uem.source}`,
    `kind=${uem.kind}`,
    `observed_at=${uem.observed_at}`,
    `summary: ${uem.summary}`,
  ].join("\n");
}

function defaultRenderBatch(uems: UEM[]): string {
  if (uems.length === 1 && uems[0]) return defaultRenderUEM(uems[0]);
  const blocks = uems.map((u, i) =>
    [
      `--- event ${i + 1}/${uems.length} ---`,
      `event_id=${u.event_id}`,
      `source=${u.source}`,
      `kind=${u.kind}`,
      `observed_at=${u.observed_at}`,
      `summary: ${u.summary}`,
    ].join("\n"),
  );
  return [`[event-batch] ${uems.length} events`, "", blocks.join("\n\n")].join("\n");
}

function renderDelivery(uems: UEM[], deliveryId?: string): string {
  const text = defaultRenderBatch(uems);
  return deliveryId ? `[delivery]\ndelivery_id=${deliveryId}\n\n${text}` : text;
}

export function channelDelivery(
  taskId: string,
  batch: readonly ChannelMessage[],
  shown: ReadonlySet<string>,
  budget: number,
  render: (messages: ChannelMessage[]) => string,
) {
  const pending = shown.size ? batch.filter((row) => !shown.has(row.id)) : batch;
  if (!pending.length) return "";
  const messages = pending.slice(-32);
  const events: UEM[] = [];
  let remaining = budget;
  for (const message of [...messages].reverse()) {
    const summary = render([message]);
    const event = {
      event_id: message.id,
      source: message.taskId ?? message.channelId,
      kind: "channel_result",
      observed_at: message.message.createdAt,
      summary,
    };
    const size = defaultRenderUEM(event).length + 32;
    if (size > remaining) continue;
    events.push(event);
    remaining -= size;
  }
  return events.length ? renderDelivery(events.reverse(), taskId) : "";
}

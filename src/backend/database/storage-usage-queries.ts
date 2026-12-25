import type { DatabaseSync } from "node:sqlite";
import type { DynamicRecord } from "@openbot/contracts/runtime-values";
import { databaseRow, databaseRows, requiredNumberColumn, requiredStringColumn } from "./database-rows";

export interface StorageThread {
  threadId: string;
  agentId: string;
  title: string;
}

export interface StorageThreadSize {
  messageCount: number;
  bytes: number;
}

export interface StoragePlacement {
  attachmentId: string;
  threadId: string;
  messageId: string;
  createdAt: string;
}

const STORAGE_PLACEMENT_PAGE = 500;
const STORAGE_THREAD_SIZE_PAGE = 500;
const STORAGE_THREAD_SIZE_BATCH = 16;

export function storageThreads(db: DatabaseSync, agentId?: string, threadId?: string): StorageThread[] {
  const agentFilter = agentId === undefined ? "" : "AND agent_id = ?";
  const threadFilter = threadId === undefined ? "" : "AND thread_id = ?";
  const statement = db.prepare(
    `SELECT thread_id, agent_id, title FROM projection_threads
     WHERE thread_id NOT IN (SELECT thread_id FROM projection_channel_contexts) ${agentFilter} ${threadFilter}
     ORDER BY thread_id`,
  );
  return databaseRows(statement.all(...[agentId, threadId].filter((value) => value !== undefined))).map((row) => ({
    threadId: requiredStringColumn(row, "thread_id"),
    agentId: requiredStringColumn(row, "agent_id"),
    title: requiredStringColumn(row, "title"),
  }));
}

export interface StorageThreadSizePage {
  messageCount: number;
  bytes: number;
  nextId: string | null;
}

export function storageThreadSizePage(
  db: DatabaseSync,
  threadId: string,
  afterId: string | null,
  limit = STORAGE_THREAD_SIZE_PAGE,
): StorageThreadSize & { nextId: string | null } {
  const after = afterId === null ? "" : "AND message_id > ?";
  const row = databaseRow(
    db
      .prepare(
        `SELECT COUNT(*) AS message_count, COALESCE(SUM(bytes), 0) AS bytes, MAX(message_id) AS last_id
         FROM (
           SELECT message_id, octet_length(message_json) AS bytes FROM projection_thread_messages
           WHERE thread_id = ? ${after}
           ORDER BY message_id LIMIT ?
         )`,
      )
      .get(...[threadId, afterId, limit].filter((value) => value !== null)),
  );
  const messageCount = row ? requiredNumberColumn(row, "message_count") : 0;
  const bytes = row ? requiredNumberColumn(row, "bytes") : 0;
  const nextId = row && messageCount >= limit ? requiredStringColumn(row, "last_id") : null;
  return { messageCount, bytes, nextId };
}

export function storageThreadSizesPage(
  db: DatabaseSync,
  threads: readonly Pick<StorageThread, "threadId">[],
  limit = STORAGE_THREAD_SIZE_PAGE,
): Map<string, StorageThreadSizePage> {
  const sizes = new Map<string, StorageThreadSizePage>();
  for (const thread of threads) sizes.set(thread.threadId, { messageCount: 0, bytes: 0, nextId: null });
  for (let index = 0; index < threads.length; index += STORAGE_THREAD_SIZE_BATCH) {
    const batch = threads.slice(index, index + STORAGE_THREAD_SIZE_BATCH);
    if (!batch.length) continue;
    const subqueries = batch
      .map(
        () =>
          `SELECT thread_id, message_id, octet_length(message_json) AS bytes
         FROM projection_thread_messages
         WHERE thread_id = ?
           AND message_id <= (SELECT MAX(message_id) FROM (SELECT message_id FROM projection_thread_messages WHERE thread_id = ? ORDER BY message_id LIMIT ?))`,
      )
      .join(" UNION ALL ");
    const rows = databaseRows(
      db
        .prepare(
          `SELECT thread_id, COUNT(*) AS message_count, COALESCE(SUM(bytes), 0) AS bytes, MAX(message_id) AS last_id
           FROM (${subqueries})
           GROUP BY thread_id`,
        )
        .all(...batch.flatMap((thread) => [thread.threadId, thread.threadId, limit])),
    );
    for (const row of rows)
      sizes.set(requiredStringColumn(row, "thread_id"), {
        messageCount: requiredNumberColumn(row, "message_count"),
        bytes: requiredNumberColumn(row, "bytes"),
        nextId: requiredNumberColumn(row, "message_count") >= limit ? requiredStringColumn(row, "last_id") : null,
      });
  }
  return sizes;
}

export function storageThreadSizes(
  db: DatabaseSync,
  threads: readonly Pick<StorageThread, "threadId">[],
): Map<string, StorageThreadSize> {
  const sizes = new Map<string, StorageThreadSize>();
  if (!threads.length) return sizes;
  const firstPages = storageThreadSizesPage(db, threads);
  for (const thread of threads) {
    const first = firstPages.get(thread.threadId) ?? { messageCount: 0, bytes: 0, nextId: null };
    sizes.set(thread.threadId, { messageCount: first.messageCount, bytes: first.bytes });
    let afterId: string | null = first.nextId;
    while (afterId !== null) {
      const page = storageThreadSizePage(db, thread.threadId, afterId);
      const size = sizes.get(thread.threadId) ?? { messageCount: 0, bytes: 0 };
      sizes.set(thread.threadId, {
        messageCount: size.messageCount + page.messageCount,
        bytes: size.bytes + page.bytes,
      });
      afterId = page.nextId;
    }
  }
  return sizes;
}

export function storageThreadSize(db: DatabaseSync, threadId: string): StorageThreadSize {
  return storageThreadSizes(db, [{ threadId }]).get(threadId) ?? { messageCount: 0, bytes: 0 };
}

export function storagePlacementPage(
  db: DatabaseSync,
  afterId: string,
  threadId?: string,
  limit = STORAGE_PLACEMENT_PAGE,
): { placements: StoragePlacement[]; nextId: string | null } {
  const upperBound = threadId === undefined ? [] : [`${threadId};`];
  const rows = databaseRows(
    db
      .prepare(
        `SELECT attachment_id, owner_id, created_at FROM projection_attachments
         WHERE owner_kind = 'thread-message' AND attachment_id > ? ${threadId === undefined ? "" : "AND attachment_id < ?"}
         ORDER BY attachment_id LIMIT ?`,
      )
      .all(afterId, ...upperBound, limit),
  );
  const placements: StoragePlacement[] = [];
  for (const row of rows) {
    const placement = storagePlacement(row);
    if (placement) placements.push(placement);
  }
  const last = rows.at(-1);
  return { placements, nextId: rows.length < limit || !last ? null : requiredStringColumn(last, "attachment_id") };
}

export function storagePlacement(row: DynamicRecord): StoragePlacement | null {
  const rowId = requiredStringColumn(row, "attachment_id");
  const ownerId = requiredStringColumn(row, "owner_id");
  const separator = ownerId.indexOf(":");
  if (separator <= 0 || !rowId.startsWith(`${ownerId}:`)) return null;
  const attachmentId = rowId.slice(ownerId.length + 1);
  const messageId = ownerId.slice(separator + 1);
  if (!attachmentId || !messageId) return null;
  return {
    attachmentId,
    threadId: ownerId.slice(0, separator),
    messageId,
    createdAt: requiredStringColumn(row, "created_at"),
  };
}

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PrepareOptions, SQLInputValue } from "node:sqlite";
import { Effect, Exit, Fiber } from "effect";
import { databaseRows, requiredStringColumn } from "../src/backend/database/database-rows";
import {
  storageThreadSize,
  storageThreadSizePage,
  storageThreadSizes,
  storageThreadSizesPage,
} from "../src/backend/database/storage-usage-queries";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { StorageUsageScanner } from "../src/backend/storage-usage";

const output = resolve(".openbot-build/storage-batch");
const root = await mkdtemp(join(tmpdir(), "openbot-storage-batch-"));
const database = new OpenBotDatabase(root);
const createdAt = "2026-12-01T00:00:00.000Z";
const expected = new Map<string, { bytes: number; messageCount: number }>();
const firstPageBytes = new Map<string, number>();
const smallThreads = Array.from({ length: 20 }, (_, index) => `thread-${index}`);
const expensiveThreads = ["mid-thread", "huge-thread"];

function payload(ordinal: number, threadId: string, pad = 0): string {
  const texts = [
    `Message ${ordinal} ASCII`,
    `Message ${ordinal} 中文 UTF-8`,
    `Message ${ordinal} emoji 🚀🎉 and combining é`,
    `Message ${ordinal} long text ${"x".repeat(ordinal % 97)}`,
  ];
  return JSON.stringify({
    id: `${threadId}-${ordinal}`,
    text: texts[ordinal % texts.length],
    createdAt,
    pad: "x".repeat(pad),
  });
}

function planDetails(sql: string, params: SQLInputValue[]): string[] {
  const rows = databaseRows(database.connection.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params));
  return rows.map((row) => requiredStringColumn(row, "detail"));
}

try {
  await runCauseEffect(database.initialize());
  const db = database.connection;
  const thread = db.prepare(
    "INSERT INTO projection_threads (thread_id, agent_id, title, created_at, updated_at, last_event_sequence) VALUES (?, 'agent', ?, ?, ?, 0)",
  );
  const message = db.prepare(
    "INSERT INTO projection_thread_messages (thread_id, message_id, author, status, created_at, ordinal, message_json, last_event_sequence) VALUES (?, ?, 'user', 'complete', ?, ?, ?, 0)",
  );
  const insertThread = (id: string, messageCount: number, pad = 0) => {
    thread.run(id, id, createdAt, createdAt);
    const messageBytes: { id: string; bytes: number }[] = [];
    for (let ordinal = 0; ordinal < messageCount; ordinal++) {
      const json = payload(ordinal, id, pad);
      messageBytes.push({ id: `${id}-${ordinal}`, bytes: Buffer.byteLength(json) });
      message.run(id, `${id}-${ordinal}`, createdAt, ordinal, json);
    }
    messageBytes.sort((a, b) => (a.id < b.id ? -1 : 1));
    const bytes = messageBytes.reduce((sum, entry) => sum + entry.bytes, 0);
    const pageBytes = messageBytes.slice(0, 500).reduce((sum, entry) => sum + entry.bytes, 0);
    expected.set(id, { bytes, messageCount });
    firstPageBytes.set(id, pageBytes);
  };
  for (const id of smallThreads) insertThread(id, Number(id.slice(7)) % 4);
  insertThread("large-thread", 1250);
  for (const id of expensiveThreads) insertThread(id, id === "mid-thread" ? 2000 : 20000, 200);
  const mixedUnicode = payload(2, "large-thread");
  assert.ok(Buffer.byteLength(mixedUnicode) > mixedUnicode.length, "mixed Unicode payload counts bytes, not chars");

  const preparedSql: string[] = [];
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql: string, options?: PrepareOptions) => {
    preparedSql.push(sql);
    return originalPrepare(sql, options);
  };
  const scanner = new StorageUsageScanner({
    roots: { database: database.path, downloads: root, caches: [], logs: [], runtimes: null, data: root },
    database: () => db,
    mailbox: { listStoredFiles: () => [], deleteStoredFile: () => Effect.void },
    agents: () => [],
  });
  const host = await runCauseEffect(scanner.scan({ scope: "host" }));
  assert.equal(host.usage.conversations.length, expected.size);
  for (const conversation of host.usage.conversations) {
    assert.deepEqual(
      { bytes: conversation.bytes, messageCount: conversation.messageCount },
      expected.get(conversation.id),
    );
  }
  const single = await runCauseEffect(
    scanner.scan({ scope: "conversation", agentId: "agent", conversationId: "huge-thread" }),
  );
  assert.equal(single.usage.conversations.length, 1);
  assert.deepEqual(
    { bytes: single.usage.conversations[0]?.bytes, messageCount: single.usage.conversations[0]?.messageCount },
    expected.get("huge-thread"),
  );
  const filesOnly = await runCauseEffect(scanner.scan({ scope: "host", filesOnly: true }));
  assert.deepEqual(filesOnly.usage.conversations, []);

  const batchQueries = preparedSql.filter((sql) => sql.includes("UNION ALL"));
  assert.equal(batchQueries.length, 2, "21 threads go through two batches of at most 16");
  for (const sql of batchQueries) {
    const branches = sql.split("UNION ALL").length - 1;
    assert.ok(branches <= 16, `batch of ${branches} threads respects the 16-thread cap`);
    assert.ok(sql.includes("LIMIT ?"), "per-thread 500-row cap is passed to SQLite");
  }

  assert.deepEqual(storageThreadSize(db, "missing"), { bytes: 0, messageCount: 0 });
  assert.deepEqual(storageThreadSizes(db, []), new Map());
  assert.deepEqual(storageThreadSizesPage(db, []), new Map());
  const batchThreads = [...smallThreads, "large-thread", ...expensiveThreads].map((threadId) => ({ threadId }));
  const batch = storageThreadSizesPage(db, batchThreads);
  assert.equal(batch.get("large-thread")?.messageCount, 500);
  assert.equal(batch.get("large-thread")?.bytes, firstPageBytes.get("large-thread"));
  assert.ok(batch.get("large-thread")?.nextId !== null, "large thread continues after the first page");
  for (const id of [...smallThreads, "large-thread", ...expensiveThreads]) {
    const page = batch.get(id) ?? { messageCount: 0, bytes: 0, nextId: null };
    const full = expected.get(id) ?? { messageCount: 0, bytes: 0 };
    assert.equal(page.messageCount, Math.min(full.messageCount, 500), `${id} first page`);
    assert.equal(
      page.bytes,
      page.messageCount === full.messageCount ? full.bytes : firstPageBytes.get(id),
      `${id} first-page bytes`,
    );
    if (full.messageCount <= 500) assert.equal(page.nextId, null);
    else assert.ok(page.nextId !== null, `${id} continues after the first page`);
  }
  const firstLarge = storageThreadSizesPage(db, [{ threadId: "huge-thread" }]);
  assert.equal(firstLarge.get("huge-thread")?.messageCount, 500);
  assert.equal(firstLarge.get("huge-thread")?.bytes, firstPageBytes.get("huge-thread"));
  assert.ok(firstLarge.get("huge-thread")?.nextId !== null, "huge thread continues after the first page");
  let cursor = firstLarge.get("huge-thread")?.nextId ?? null;
  const walked = { messageCount: 0, bytes: 0 };
  while (cursor !== null) {
    const page = storageThreadSizePage(db, "huge-thread", cursor);
    walked.messageCount += page.messageCount;
    walked.bytes += page.bytes;
    cursor = page.nextId;
  }
  walked.messageCount += firstLarge.get("huge-thread")?.messageCount ?? 0;
  walked.bytes += firstLarge.get("huge-thread")?.bytes ?? 0;
  assert.deepEqual(walked, expected.get("huge-thread"));
  const batched = storageThreadSizes(db, batchThreads);
  for (const id of [...smallThreads, "large-thread", ...expensiveThreads]) {
    assert.deepEqual(batched.get(id), expected.get(id), `batch count for ${id}`);
  }
  const oneByOne = storageThreadSizePage(db, "large-thread", null, 1);
  assert.equal(oneByOne.messageCount, 1);
  let singleCursor: string | null = oneByOne.nextId;
  let singleCount = oneByOne.messageCount;
  while (singleCursor !== null) {
    const page = storageThreadSizePage(db, "large-thread", singleCursor, 1);
    singleCount += page.messageCount;
    singleCursor = page.nextId;
  }
  assert.equal(singleCount, expected.get("large-thread")?.messageCount);

  const branchSql = `SELECT thread_id, message_id, octet_length(message_json) AS bytes
         FROM projection_thread_messages
         WHERE thread_id = ?
           AND message_id <= (SELECT MAX(message_id) FROM (SELECT message_id FROM projection_thread_messages WHERE thread_id = ? ORDER BY message_id LIMIT ?))`;
  const batchSql = `SELECT thread_id, COUNT(*) AS message_count, COALESCE(SUM(bytes), 0) AS bytes, MAX(message_id) AS last_id
         FROM (${branchSql} UNION ALL ${branchSql})
         GROUP BY thread_id`;
  const spyForSqlStart = preparedSql.length;
  const recorded = storageThreadSizesPage(
    db,
    Array.from({ length: 22 }, (_, index) => ({ threadId: `direct-${index}` })),
  );
  assert.equal(recorded.size, 22);
  const directBatchQueries = preparedSql.slice(spyForSqlStart).filter((sql) => sql.includes("UNION ALL"));
  assert.equal(directBatchQueries.length, 2, "22 direct threads go through two batches of at most 16");
  for (const sql of directBatchQueries) {
    assert.ok(sql.split("UNION ALL").length - 1 <= 16, "direct batch respects the 16-thread cap");
  }
  const recordedBatchSql = preparedSql.find((sql) => sql.includes("UNION ALL"));
  assert.ok(recordedBatchSql !== undefined, "one query per batch");
  if (recordedBatchSql !== undefined) {
    assert.ok(recordedBatchSql.includes("message_id <= (SELECT MAX"), "batch query uses the bounded boundary form");
    assert.ok(recordedBatchSql.includes("LIMIT ?"), "batch query caps each thread at the page size");
  }
  const plan = planDetails(batchSql, ["a", "a", 500, "b", "b", 500]);
  assert.ok(
    plan.every((detail) => !detail.includes("SCAN projection_thread_messages") && !detail.includes("WINDOW")),
    `bounded plan: ${plan.join(" | ")}`,
  );
  assert.ok(
    plan.filter((detail) => detail.includes("projection_thread_messages")).every((detail) => detail.includes("SEARCH")),
    "every message-table access is an index search, not a scan",
  );
  const oldSql = `SELECT thread_id, COUNT(*) AS message_count, COALESCE(SUM(bytes), 0) AS bytes, MAX(message_id) AS last_id
         FROM (SELECT thread_id, message_id, octet_length(message_json) AS bytes,
                      ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY message_id) AS row_number
               FROM projection_thread_messages WHERE thread_id IN (?,?))
         WHERE row_number <= ?
         GROUP BY thread_id`;
  const oldPlan = planDetails(oldSql, ["a", "b", 500]);
  assert.ok(
    oldPlan.some((detail) => detail.includes("thread_id=?")) &&
      !oldPlan.some((detail) => detail.includes("message_id<?")),
    "the rejected ROW_NUMBER plan reads every message of every selected thread",
  );
  assert.ok(
    plan.some((detail) => detail.includes("message_id<?")),
    "the bounded plan caps each thread by message_id range",
  );

  const interrupted = Effect.runFork(
    scanner.scan({ scope: "conversation", agentId: "agent", conversationId: "huge-thread" }),
  );
  await Effect.runPromise(Fiber.interrupt(interrupted));
  const exit = await Effect.runPromise(Fiber.await(interrupted));
  assert.ok(Exit.isFailure(exit), "interrupted scan stops instead of running to completion");

  db.exec("DELETE FROM projection_thread_messages");
  const empty = await runCauseEffect(scanner.scan({ scope: "host" }));
  assert.ok(
    empty.usage.conversations.every((conversation) => conversation.bytes === 0 && conversation.messageCount === 0),
  );

  await mkdir(output, { recursive: true });
  await writeFile(
    join(output, "report.json"),
    JSON.stringify(
      {
        passed: true,
        conversations: expected.size,
        scenarios: [
          "multiple-batches",
          "utf8-bytes",
          "large-thread-pages",
          "expensive-2000-and-20000-threads",
          "empty-threads",
          "empty-input",
          "conversation",
          "files-only",
          "missing-thread",
          "deleted-messages",
          "bounded-plan-proof",
          "rejected-row-number-contrast",
          "batch-cap-and-query-count",
          "paged-continuation",
          "batched-continuation",
          "one-by-one-continuation",
          "interrupted-scan",
        ],
      },
      null,
      2,
    ),
  );
  process.stdout.write("Storage batch service checks passed.\n");
} finally {
  database.close();
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      await rm(root, { recursive: true, force: true });
      break;
    } catch {
      if (attempt === 9) process.stderr.write(`temp dir left at ${root}\n`);
      else await new Promise((resolveRetry) => setTimeout(resolveRetry, 300));
    }
  }
}

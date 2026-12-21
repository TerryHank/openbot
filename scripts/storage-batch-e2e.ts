import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Effect } from "effect";
import { storageThreadSize } from "../src/backend/database/storage-usage-queries";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { StorageUsageScanner } from "../src/backend/storage-usage";

const output = resolve(".openbot-build/storage-batch");
const root = await mkdtemp(join(tmpdir(), "openbot-storage-batch-"));
const database = new OpenBotDatabase(root);
const createdAt = "2026-12-01T00:00:00.000Z";
const expected = new Map<string, { bytes: number; messageCount: number }>();

try {
  await runCauseEffect(database.initialize());
  const db = database.connection;
  const thread = db.prepare(
    "INSERT INTO projection_threads (thread_id, agent_id, title, created_at, updated_at, last_event_sequence) VALUES (?, 'agent', ?, ?, ?, 0)",
  );
  const message = db.prepare(
    "INSERT INTO projection_thread_messages (thread_id, message_id, author, status, created_at, ordinal, message_json, last_event_sequence) VALUES (?, ?, 'user', 'complete', ?, ?, ?, 0)",
  );
  for (let index = 0; index < 20; index++) {
    const id = `thread-${index}`;
    thread.run(id, id, createdAt, createdAt);
    let bytes = 0;
    const messageCount = index % 4;
    for (let ordinal = 0; ordinal < messageCount; ordinal++) {
      const payload = JSON.stringify({ id: `${id}-${ordinal}`, text: `Message ${index} ${ordinal} 中文`, createdAt });
      bytes += Buffer.byteLength(payload);
      message.run(id, `${id}-${ordinal}`, createdAt, ordinal, payload);
    }
    expected.set(id, { bytes, messageCount });
  }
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
    scanner.scan({ scope: "conversation", agentId: "agent", conversationId: "thread-19" }),
  );
  assert.equal(single.usage.conversations.length, 1);
  assert.equal(single.usage.conversations[0]?.messageCount, expected.get("thread-19")?.messageCount);
  const filesOnly = await runCauseEffect(scanner.scan({ scope: "host", filesOnly: true }));
  assert.deepEqual(filesOnly.usage.conversations, []);
  assert.deepEqual(storageThreadSize(db, "missing"), { bytes: 0, messageCount: 0 });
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
          "empty-threads",
          "conversation",
          "files-only",
          "missing-thread",
          "deleted-messages",
        ],
      },
      null,
      2,
    ),
  );
  process.stdout.write("Storage batch service checks passed.\n");
} finally {
  database.close();
  await rm(root, { recursive: true, force: true });
}

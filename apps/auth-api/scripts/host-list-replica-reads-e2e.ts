import { readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { ACCOUNT_BOOKMARK_HEADER, ACCOUNT_HOST_BOOKMARK_HEADER } from "@openbot/contracts/account-bookmark";
import { Effect, Exit } from "effect";
import { withD1RequestSession } from "../src/server/d1-request-session";
import { HOST_D1_TABLES } from "../src/server/host-d1-tables";
import { HostListReads } from "../src/server/host-list-reads";
import { RemoteControlPlane } from "../src/server/remote-control-plane";
import type { AuthUser } from "../src/server/types";
import { sqliteD1 } from "./sqlite-d1";

const ROOT = resolve(import.meta.dirname, "../../..");
const OUT = join(ROOT, ".openbot-build", "host-list-replica-reads");
const MAIN_MIGRATIONS = join(ROOT, "apps", "auth-api", "migrations");
const HOST_MIGRATIONS = join(ROOT, "apps", "auth-api", "migrations-hosts");
const NOW = 1_800_000_000_000;

const OWNER: AuthUser = {
  id: "owner",
  email: "owner@example.test",
  name: "owner",
  avatarUrl: null,
  analyticsEnabled: null,
  chatColor: null,
};

const ticketKeys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const TICKET_BINDINGS = {
  REMOTE_TICKET_PRIVATE_JWK: JSON.stringify({
    ...(await crypto.subtle.exportKey("jwk", ticketKeys.privateKey)),
    kid: "ticket-1",
  }),
  REMOTE_TICKET_PUBLIC_JWKS: JSON.stringify({
    keys: [{ ...(await crypto.subtle.exportKey("jwk", ticketKeys.publicKey)), kid: "ticket-1" }],
  }),
  REMOTE_TICKET_KEY_ID: "ticket-1",
};

const checks: { name: string; passed: boolean; detail?: unknown }[] = [];
function check(name: string, passed: boolean, detail?: unknown) {
  checks.push({ name, passed, ...(detail === undefined ? {} : { detail }) });
}

function migrate(database: DatabaseSync, directory: string) {
  for (const name of readdirSync(directory).sort()) database.exec(readFileSync(join(directory, name), "utf8"));
}

async function run<A, E>(operation: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(operation);
  if (Exit.isSuccess(exit)) return exit.value;
  throw new Error(`Operation failed: ${JSON.stringify(exit.cause)}`);
}

function copyHostRows(from: DatabaseSync, to: DatabaseSync) {
  to.exec("PRAGMA foreign_keys = OFF");
  for (const { name } of HOST_D1_TABLES) {
    for (const row of from.prepare(`SELECT * FROM ${name}`).all()) {
      const columns = Object.keys(row);
      to.prepare(
        `INSERT OR REPLACE INTO ${name}(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ).run(...columns.map((column): SQLInputValue => row[column] ?? null));
    }
  }
  to.exec("PRAGMA foreign_keys = ON");
}

function bookmarkAt(position: number): string {
  return `${position.toString(16).padStart(8, "0")}-00000000`;
}

function positionOf(bookmark: string): number {
  return Number.parseInt(bookmark.slice(0, 8), 16);
}

interface HostD1 {
  readonly binding: D1Database;
  readonly sessions: string[];
  readonly reads: ("primary" | "replica")[];
  readonly state: { primaryAt: number; replicaAt: number };
}

function laggingHostD1(primary: DatabaseSync, replica: DatabaseSync): HostD1 {
  const primaryD1 = sqliteD1(primary);
  const replicaD1 = sqliteD1(replica);
  const sessions: string[] = [];
  const reads: ("primary" | "replica")[] = [];
  const state = { primaryAt: 1, replicaAt: 1 };
  const session = (target: "primary" | "replica"): D1DatabaseSession => {
    const source = target === "primary" ? primaryD1 : replicaD1;
    return {
      prepare: (query) => {
        reads.push(target);
        return source.prepare(query);
      },
      batch: (statements) => {
        reads.push(target);
        return source.batch(statements);
      },
      getBookmark: () => bookmarkAt(target === "primary" ? state.primaryAt : state.replicaAt),
    };
  };
  const binding: D1Database = {
    prepare: (query) => {
      reads.push("primary");
      return primaryD1.prepare(query);
    },
    batch: (statements) => {
      reads.push("primary");
      return primaryD1.batch(statements);
    },
    exec: (query) => primaryD1.exec(query),
    dump: () => primaryD1.dump(),
    withSession: (constraint) => {
      const start = String(constraint ?? "first-unconstrained");
      sessions.push(start);
      if (start === "first-primary") return session("primary");
      if (start === "first-unconstrained") return session("replica");
      return session(positionOf(start) <= state.replicaAt ? "replica" : "primary");
    },
  };
  return { binding, sessions, reads, state };
}

interface World {
  readonly main: DatabaseSync;
  readonly mainD1: D1Database;
  readonly primary: DatabaseSync;
  readonly replica: DatabaseSync;
  readonly host: HostD1;
  readonly plane: RemoteControlPlane;
  register(hostId: string, name: string): Promise<void>;
  sync(): void;
  reset(): void;
}

async function world(): Promise<World> {
  const main = new DatabaseSync(":memory:");
  main.exec("PRAGMA foreign_keys = ON");
  migrate(main, MAIN_MIGRATIONS);
  main
    .prepare("INSERT INTO users(id, identity_key, email, name, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)")
    .run(OWNER.id, `email:${OWNER.email}`, OWNER.email, OWNER.name);
  const primary = new DatabaseSync(":memory:");
  migrate(primary, HOST_MIGRATIONS);
  const replica = new DatabaseSync(":memory:");
  migrate(replica, HOST_MIGRATIONS);
  const mainD1 = sqliteD1(main);
  const host = laggingHostD1(primary, replica);
  const bindings = {
    DB: mainD1,
    REMOTE_AUTH_WEBHOOK_URL: "https://signal.test/internal/auth-events",
    REMOTE_AUTH_WEBHOOK_SECRET: "webhook-secret",
    ...TICKET_BINDINGS,
    APPS_DB: sqliteD1(new DatabaseSync(":memory:")),
    APPS_D1_MODE: "shadow",
  };
  const options = { now: () => NOW, fetch: async () => new Response(null, { status: 204 }) };
  const registrar = new RemoteControlPlane(bindings, options);
  const plane = new RemoteControlPlane(bindings, { ...options, hostTruthDatabase: host.binding });
  return {
    main,
    mainD1,
    primary,
    replica,
    host,
    plane,
    register: async (hostId, name) => {
      await run(registrar.registerHost(OWNER, { hostId, name, ownerMembershipId: `membership-${hostId}` }));
      copyHostRows(main, primary);
      host.state.primaryAt += 1;
    },
    sync: () => {
      copyHostRows(primary, replica);
      host.state.replicaAt = host.state.primaryAt;
    },
    reset: () => {
      host.sessions.length = 0;
      host.reads.length = 0;
    },
  };
}

type Listed = Effect.Success<ReturnType<RemoteControlPlane["listHostsWithTransfers"]>>;

async function workerGet(target: World, headers: Record<string, string>): Promise<Listed> {
  let listed: Listed | null = null;
  await withD1RequestSession(
    new Request("https://account.test/v2/remote/hosts", { method: "GET", headers }),
    target.mainD1,
    async () => {
      listed = await run(target.plane.listHostsWithTransfers(OWNER));
      return new Response("{}");
    },
    target.host.binding,
  );
  if (listed === null) throw new Error("The host list did not run.");
  return listed;
}

function names(listed: Listed): string[] {
  return listed.hosts.map((host) => host.name).sort();
}

function trace(target: World) {
  return { sessions: [...target.host.sessions], reads: [...target.host.reads] };
}

async function workerReadsReplicaWithoutBookmarks() {
  const target = await world();
  await target.register("host-a", "Alpha");
  target.sync();
  target.reset();
  const listed = await workerGet(target, {});
  check(
    "worker GET without bookmarks: in host write mode the server list reads a HOST_DB replica, not the primary",
    names(listed).join(",") === "Alpha" &&
      target.host.sessions.join(",") === "first-unconstrained" &&
      target.host.reads.length > 0 &&
      target.host.reads.every((read) => read === "replica"),
    { names: names(listed), ...trace(target) },
  );
}

async function workerOldClientReadsPrimary() {
  const target = await world();
  await target.register("host-a", "Alpha");
  target.sync();
  target.reset();
  const listed = await workerGet(target, { [ACCOUNT_BOOKMARK_HEADER]: bookmarkAt(1) });
  check(
    "worker GET with only the main bookmark (clients before v0.91): the server list reads the HOST_DB primary",
    names(listed).join(",") === "Alpha" &&
      target.host.sessions.join(",") === "first-primary" &&
      target.host.reads.every((read) => read === "primary"),
    { names: names(listed), ...trace(target) },
  );
}

async function workerHostBookmark() {
  const target = await world();
  await target.register("host-a", "Alpha");
  target.sync();
  await target.register("host-b", "Bravo");
  target.reset();
  const ahead = await workerGet(target, { [ACCOUNT_HOST_BOOKMARK_HEADER]: bookmarkAt(target.host.state.primaryAt) });
  check(
    "worker GET with a host bookmark newer than the replica: the client sees its own new server",
    names(ahead).join(",") === "Alpha,Bravo" && target.host.reads.every((read) => read === "primary"),
    { names: names(ahead), ...trace(target) },
  );
  target.sync();
  target.reset();
  const caught = await workerGet(target, { [ACCOUNT_HOST_BOOKMARK_HEADER]: bookmarkAt(target.host.state.primaryAt) });
  check(
    "worker GET with a host bookmark the replica has reached: the server list reads the replica",
    names(caught).join(",") === "Alpha,Bravo" &&
      target.host.reads.length > 0 &&
      target.host.reads.every((read) => read === "replica"),
    { names: names(caught), ...trace(target) },
  );
}

async function workerEmptyReplicaRechecksPrimary() {
  const target = await world();
  await target.register("host-a", "Alpha");
  target.reset();
  const listed = await workerGet(target, {});
  check(
    "worker GET without bookmarks when the replica has not got the first server yet: the list is read again from the primary",
    names(listed).join(",") === "Alpha" &&
      target.host.reads.includes("replica") &&
      target.host.reads.includes("primary"),
    { names: names(listed), ...trace(target) },
  );
}

async function accountLiveReads() {
  const target = await world();
  await target.register("host-a", "Alpha");
  target.sync();
  const reads = new HostListReads();
  const list = () =>
    reads.read(target.mainD1, null, target.host.binding, () => run(target.plane.listHostsWithTransfers(OWNER)));

  target.reset();
  const cold = await list();
  check(
    "AccountLive: the first server list after the object starts reads the HOST_DB primary",
    names(cold.value).join(",") === "Alpha" &&
      target.host.sessions.join(",") === "first-primary" &&
      target.host.reads.every((read) => read === "primary"),
    { names: names(cold.value), ...trace(target) },
  );

  target.reset();
  const warm = await list();
  check(
    "AccountLive: later server lists read a replica from the object's HOST_DB bookmark",
    names(warm.value).join(",") === "Alpha" &&
      target.host.sessions.join(",") === bookmarkAt(target.host.state.primaryAt) &&
      target.host.reads.length > 0 &&
      target.host.reads.every((read) => read === "replica"),
    { names: names(warm.value), ...trace(target) },
  );

  await target.register("host-b", "Bravo");
  reads.changed();
  target.reset();
  const changed = await list();
  check(
    "AccountLive: after a servers change the next list reads the primary and shows the new server while the replica lags",
    names(changed.value).join(",") === "Alpha,Bravo" &&
      target.host.sessions.join(",") === "first-primary" &&
      target.host.reads.every((read) => read === "primary"),
    { names: names(changed.value), ...trace(target) },
  );

  target.reset();
  const lagging = await list();
  check(
    "AccountLive: while the replica still lags, the bookmark keeps the list on the primary, so the new server stays listed",
    names(lagging.value).join(",") === "Alpha,Bravo" && target.host.reads.every((read) => read === "primary"),
    { names: names(lagging.value), ...trace(target) },
  );

  target.sync();
  target.reset();
  const synced = await list();
  check(
    "AccountLive: once the replica catches up, the list reads the replica again",
    names(synced.value).join(",") === "Alpha,Bravo" &&
      target.host.reads.length > 0 &&
      target.host.reads.every((read) => read === "replica"),
    { names: names(synced.value), ...trace(target) },
  );

  await target.register("host-c", "Charlie");
  target.reset();
  await reads.read(target.mainD1, null, target.host.binding, async () => {
    const listed = await run(target.plane.listHostsWithTransfers(OWNER));
    reads.changed();
    return listed;
  });
  target.reset();
  const during = await list();
  check(
    "AccountLive: a servers change that lands during a read keeps the next read on the primary",
    names(during.value).join(",") === "Alpha,Bravo,Charlie" &&
      target.host.sessions.join(",") === "first-primary" &&
      target.host.reads.every((read) => read === "primary"),
    { names: names(during.value), ...trace(target) },
  );
}

const scenarios: [string, () => Promise<void>][] = [
  ["worker replica", workerReadsReplicaWithoutBookmarks],
  ["worker old client", workerOldClientReadsPrimary],
  ["worker host bookmark", workerHostBookmark],
  ["worker empty replica", workerEmptyReplicaRechecksPrimary],
  ["AccountLive", accountLiveReads],
];

await mkdir(OUT, { recursive: true });
for (const [name, scenario] of scenarios) {
  try {
    await scenario();
  } catch (error) {
    check(`${name}: the scenario runs to the end`, false, { error: String(error) });
  }
}

await writeFile(join(OUT, "report.json"), `${JSON.stringify({ checks }, null, 2)}\n`);
for (const entry of checks) console.log(`${entry.passed ? "PASS" : "FAIL"} ${entry.name}`);
const failures = checks.filter((entry) => !entry.passed);
if (failures.length > 0) {
  console.error(JSON.stringify(failures, null, 2));
  process.exit(1);
}

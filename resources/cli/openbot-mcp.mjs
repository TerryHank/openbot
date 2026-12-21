#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

function profile() {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "OpenBot");
  if (process.platform === "win32")
    return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "OpenBot");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "OpenBot");
}

const root = process.env.OPENBOT_MCP_DIR || join(profile(), "mcp");
const portFile = join(root, "port");
const privateFile = { mode: 0o600, flag: "wx" };

function grantFile(token) {
  const digest = createHash("sha256").update(token).digest("hex");
  return join(root, "grants", `${digest}.json`);
}

async function grant(clientFile, name, agentIds, budgetUsd, maxConcurrent) {
  const port = Number(process.env.OPENBOT_MCP_PORT || 28418);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid port");
  for (const dir of ["clients", "grants"]) await mkdir(join(root, dir), { recursive: true, mode: 0o700 });
  try {
    await writeFile(portFile, String(port), privateFile);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const token = randomBytes(32).toString("base64url");
  await writeFile(clientFile, token, privateFile);
  try {
    await writeFile(
      grantFile(token),
      JSON.stringify({ name, agentIds, expiresAt: null, budgetUsd, maxConcurrent }),
      privateFile,
    );
  } catch (error) {
    await unlink(clientFile);
    throw error;
  }
  const client = {
    command: process.execPath,
    args: [fileURLToPath(import.meta.url), "serve", name],
    ...(process.env.OPENBOT_MCP_DIR ? { env: { OPENBOT_MCP_DIR: root } } : {}),
  };
  process.stdout.write(`Grant for ${name} stays active until revoked. Keep the token file private (${clientFile}).\n`);
  process.stdout.write("Restart OpenBot after the first grant. Use this stdio configuration on this computer.\n");
  process.stdout.write(`${JSON.stringify({ mcpServers: { [`openbot-${name}`]: client } }, null, 2)}\n`);
}

const reads = new Set(["initialize", "ping", "tools/list", "resources/list", "prompts/list"]);
const transient = new Set(["ENOENT", "ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"]);

async function forward(init, message) {
  const call = message.method === "tools/call";
  const writeKey = call && typeof message.params?.arguments?.requestId === "string";
  const read =
    reads.has(message.method) || (call && /^(list_|get_|read_|search_|wait_for_task$)/u.test(message.params?.name));
  const until = Date.now() + (writeKey ? 20000 : 4000);
  for (let attempt = 0; ; attempt++) {
    try {
      const port = Number(await readFile(portFile, "utf8"));
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid port");
      return await fetch(`http://127.0.0.1:${port}/mcp`, init);
    } catch (error) {
      if (
        (!read && !writeKey) ||
        init.signal.aborted ||
        Date.now() >= until ||
        !transient.has(error.cause?.code ?? error.code)
      )
        throw error;
      await delay(Math.min(200 * 2 ** attempt, 2000, until - Date.now()), undefined, { signal: init.signal });
    }
  }
}

async function dispatch(token, line, message) {
  const signal = AbortSignal.timeout(45000);
  const response = await forward(
    {
      method: "POST",
      signal,
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: line,
    },
    message,
  );
  if (message.id === undefined) {
    await response.body?.cancel();
    return;
  }
  if (response.ok && response.headers.get("content-type")?.startsWith("text/event-stream")) {
    const stream = Readable.fromWeb(response.body);
    const events = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const entry of events) {
        if (!entry.startsWith("data:")) continue;
        const data = entry.slice(5).trim();
        if (!data) continue;
        const event = JSON.parse(data);
        if (event.id !== undefined && event.id !== message.id) throw new Error("Unexpected response ID");
        process.stdout.write(`${JSON.stringify(event)}\n`);
        if (event.id === message.id && ("result" in event || "error" in event)) return;
      }
      throw new Error("Incomplete response");
    } finally {
      events.close();
      stream.destroy();
    }
  }
  if (!response.ok) await response.body?.cancel();
  const result = response.ok
    ? await response.json()
    : {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: `OpenBot HTTP ${response.status}` },
      };
  if (result?.id !== message.id || (!("result" in result) && !("error" in result))) throw new Error("Invalid reply");
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function serve(token) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set();
  for await (const line of lines) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}\n');
      continue;
    }
    if (!message || typeof message !== "object") continue;
    if (pending.size >= 8) await Promise.race(pending);
    const work = dispatch(token, line, message)
      .catch((error) => {
        if (message.id === undefined) return;
        const detail = error.name === "TimeoutError" ? "OpenBot response timed out" : "OpenBot connection unavailable";
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: detail } })}\n`,
        );
      })
      .finally(() => pending.delete(work));
    pending.add(work);
  }
  await Promise.all(pending);
}

async function main() {
  const [action, name, ...args] = process.argv.slice(2);
  const { positionals: agentIds, values } = parseArgs({
    args,
    options: { "budget-usd": { type: "string" }, "max-concurrent": { type: "string" } },
    allowPositionals: true,
  });
  const budgetUsd = values["budget-usd"] === undefined ? undefined : Number(values["budget-usd"]);
  const maxConcurrent = values["max-concurrent"] === undefined ? undefined : Number(values["max-concurrent"]);
  if (
    (budgetUsd !== undefined && (!Number.isFinite(budgetUsd) || budgetUsd <= 0)) ||
    (maxConcurrent !== undefined && (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 1000)) ||
    (action !== "grant" && (budgetUsd !== undefined || maxConcurrent !== undefined)) ||
    !/^[a-zA-Z0-9-]{1,48}$/.test(name ?? "") ||
    !["grant", "revoke", "serve"].includes(action) ||
    (action === "grant"
      ? !agentIds.length || agentIds.length > 100 || agentIds.some((id) => !id || id.length > 128)
      : agentIds.length)
  ) {
    process.stderr.write(
      "Usage: openbot-mcp grant <name> <agent-id>... [--budget-usd N] [--max-concurrent N] | revoke <name> | serve <name>\n",
    );
    process.exitCode = 2;
    return;
  }
  const clientFile = join(root, "clients", name);
  if (action === "grant") return grant(clientFile, name, agentIds, budgetUsd, maxConcurrent);
  const token = (await readFile(clientFile, "utf8")).trim();
  if (action === "serve") return serve(token);
  await unlink(grantFile(token));
  await unlink(clientFile);
}

main().catch((error) => {
  process.stderr.write(
    `OpenBot MCP failed (${error.code ?? "connection or configuration error"}). Check the grant and restart OpenBot after initial setup.\n`,
  );
  process.exitCode = 1;
});

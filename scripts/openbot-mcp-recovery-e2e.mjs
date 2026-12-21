import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const out = resolve(import.meta.dirname, "../.openbot-build/general-connection");
await mkdir(out, { recursive: true });
const root = await mkdtemp(join(out, "fixture-"));
const bridge = process.env.TEST_OPENBOT_BRIDGE ?? resolve(import.meta.dirname, "../resources/cli/openbot-mcp.mjs");
const requests = new Map();
const streams = new Set();
let started;
const hanging = new Promise((done) => {
  started = done;
});
async function listen() {
  const server = createServer((req, res) => {
    let buf = "";
    req.on("data", (part) => {
      buf += part;
    });
    req.on("end", () => {
      const msg = JSON.parse(buf);
      requests.set(msg.id, (requests.get(msg.id) ?? 0) + 1);
      const reply = { jsonrpc: "2.0", id: msg.id, result: { healthy: true } };
      if (msg.id === 4) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": starting\n\n");
        streams.add(res);
        started();
        return;
      }
      if (msg.id === 5) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify(reply)}\n\n`);
        return;
      }
      if (msg.id === 6) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("invalid");
        return;
      }
      if (msg.id === 7) {
        req.socket.destroy();
        return;
      }
      if (msg.id === 9) {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const a = server.address();
  assert.ok(a && typeof a !== "string");
  return { server, port: a.port };
}
let live = await listen();
const env = { ...process.env, OPENBOT_MCP_DIR: root, OPENBOT_MCP_PORT: String(live.port) };
await promisify(execFile)(process.execPath, [bridge, "grant", "test-client", "test-agent"], { env, windowsHide: true });
const child = spawn(process.execPath, [bridge, "serve", "test-client"], {
  env,
  windowsHide: true,
  stdio: ["pipe", "pipe", "ignore"],
});
const lines = createInterface({ input: child.stdout });
const answers = new Map();
lines.on("line", (line) => {
  const packet = JSON.parse(line);
  answers.get(packet.id)?.(packet);
});
const ask = (id, method = "tools/list", params = {}) =>
  new Promise((done, fail) => {
    const timer = setTimeout(() => fail(Error(`No reply on ${id}`)), id === 4 ? 51000 : 9000);
    answers.set(id, (value) => {
      clearTimeout(timer);
      answers.delete(id);
      done(value);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
const stop = async () => {
  const stopped = once(live.server, "close");
  live.server.close();
  live.server.closeAllConnections();
  await stopped;
};
const report = {};
try {
  assert.ok((await ask(1)).result.healthy);
  const first = live.port;
  await stop();
  const outage = await ask(2);
  assert.ok(outage.error);
  live = await listen();
  assert.notEqual(first, live.port);
  await writeFile(join(root, "port"), String(live.port));
  assert.ok((await ask(3)).result.healthy);
  report.changedPort = true;
  const stalled = ask(4);
  stalled.catch(() => undefined);
  await Promise.race([hanging, stalled]);
  assert.ok((await ask(5)).result.healthy);
  assert.ok((await ask(6)).error);
  assert.ok((await ask(7, "tools/call", { name: "send_chat_message", arguments: { text: "fixture" } })).error);
  assert.equal(requests.get(7), 1);
  assert.ok((await ask(8)).result.healthy);
  assert.ok((await ask(9)).error);
  assert.equal(requests.get(9), 1);
  assert.match((await stalled).error.message, /timed out/);
  assert.ok((await ask(10)).result.healthy);
  assert.equal(child.exitCode, null);
  Object.assign(report, {
    sameProcess: true,
    readWhileBlocked: true,
    timeoutRecovered: true,
    writesWithoutIdNotRetried: true,
    unauthorizedNotRetried: true,
    passed: true,
  });
} finally {
  for (const response of streams) response.end();
  child.stdin.end();
  lines.close();
  await stop();
  if (child.exitCode === null) child.kill();
  await writeFile(join(out, process.env.TEST_REPORT ?? "recovery.json"), JSON.stringify(report, null, 2));
}
process.stdout.write(JSON.stringify(report));

// node lib/sync-nodes.mjs
// What the conformance scenarios cannot ask, because the official backend is one process: two nodes
// on one database, clients that move from one to the other, a node that dies, a client that does not
// read. Prints one line per check and fails if any is wrong.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startOpencvx } from "./opencvx.mjs";
import { freePorts } from "./proxy.mjs";
import { ROOT, waitFor } from "./targets.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(5)) if (await f()) return true; return false; };
let bad = 0;
const check = (what, ok, more = "") => (console.log(`${ok ? "ok  " : "BAD "} ${what} ${more}`), ok || bad++);

async function open(url, session = randomUUID(), more = {}) {
  const ws = new WebSocket(`${url.replace("http", "ws")}/api/1.52.0/sync`, { perMessageDeflate: false });
  const c = { ws, session, answers: {}, state: {}, seen: 0, ts: "AAAAAAAAAAA=", closed: null };
  ws.on("message", (m) => {
    m = JSON.parse(m);
    if (m.type === "MutationResponse") c.answers[m.requestId] = m;
    if (m.type === "Transition") {
      c.ts = m.endVersion.ts;
      c.seen++;
      for (const x of m.modifications) c.state[x.queryId] = x.value;
    }
  });
  ws.on("error", () => {});
  ws.on("close", (code) => (c.closed = code));
  await new Promise((r) => (ws.on("open", r), ws.on("close", r)));
  c.send = (m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
  c.watch = (id, box) => c.send({ type: "ModifyQuerySet", baseVersion: id, newVersion: id + 1, modifications: [{ type: "Add", queryId: id, udfPath: "sync:list", args: [{ box }] }] });
  c.mutate = (requestId, args, udfPath = "sync:add") => c.send({ type: "Mutation", requestId, udfPath, args: [args] });
  c.send({ type: "Connect", sessionId: session, connectionCount: 0, lastCloseReason: null, ...more });
  return c;
}

const [port, sitePort, port2, sitePort2] = await freePorts(4);
const a = await startOpencvx({ port, sitePort, log: `sync-nodes-${process.pid}` });
const bin = process.env.OPENCVX_BIN ?? path.join(ROOT, "../bin/opencvx");
const db = `${process.env.OPENCVX_PG ?? "postgres://opencvx@127.0.0.1:54329"}/opencvx_conf_${process.pid}_${port}?sslmode=disable`;
const node2 = spawn(bin, ["serve", "--db", db, "--port", `${port2}`, "--site-port", `${sitePort2}`, "--deployment", "conformance"], { stdio: "ignore" });
const b = { url: `http://127.0.0.1:${port2}` };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-nodes-"));
try {
  await waitFor(`${b.url}/version`, 20000, () => node2.exitCode);
  fs.cpSync(path.join(ROOT, "apps/main"), dir, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.endsWith(".env.local") });
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
  const env = { ...process.env, CONVEX_SELF_HOSTED_URL: a.url, CONVEX_SELF_HOSTED_ADMIN_KEY: a.adminKey, CI: "1" };
  await new Promise((r, no) => spawn(path.join(ROOT, "node_modules/.bin/convex"), ["deploy", "--typecheck", "disable", "-y"], { cwd: dir, env, stdio: "ignore" }).on("close", (c) => (c ? no(new Error("deploy failed")) : r())));

  // A commit on one node reaches the clients of the other.
  const far = await open(b.url);
  far.watch(0, "across");
  await until(() => far.state[0]);
  const near = await open(a.url);
  const t0 = performance.now();
  near.mutate(0, { box: "across", item: 1 });
  check("a commit reaches the other node", await until(() => far.state[0]?.length === 1), `in ${(performance.now() - t0).toFixed(0)} ms`);

  // The same mutation, sent to both nodes at once, many times.
  let wrong = 0;
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    const session = randomUUID();
    const [x, y] = await Promise.all([open(a.url, session), open(b.url, session)]);
    for (const c of [x, y]) c.mutate(7, { box: `twice${i}`, item: i });
    await until(() => x.answers[7] && y.answers[7]);
    if (x.answers[7]?.result !== 1 || y.answers[7]?.result !== 1 || x.answers[7].ts !== y.answers[7].ts) wrong++;
    y.watch(0, `twice${i}`);
    await until(() => y.state[0]);
    if (y.state[0]?.length !== 1) wrong++;
    x.ws.terminate(), y.ws.terminate();
  }));
  check("a mutation sent to two nodes at once happens once", wrong === 0, `(${wrong} of 40 wrong)`);

  // A client that does not read. The server must stop producing for it.
  const slow = await open(b.url);
  slow.watch(0, "slow");
  await until(() => slow.state[0]);
  near.mutate(1, { box: "slow", item: "x".repeat(900_000) });
  await until(() => near.answers[1] && slow.state[0]?.length === 1);
  slow.ws._socket.pause();
  slow.seen = 0;
  let sent = 2;
  for (; sent < 202; sent++) near.mutate(sent, { box: "slow", item: sent }), await until(() => near.answers[sent]);
  slow.ws._socket.resume();
  const caughtUp = await until(() => slow.state[0]?.length === 201);
  // What was produced for it in the meantime waited in the node's memory. The rest never existed.
  check("a client that does not read stops costing memory, and catches up later", caughtUp && slow.seen < 20, `(${slow.seen} transitions of 1 MB for 200 changes)`);

  // Mutations go on while their node dies. The client moves to the other node and repeats what was
  // not answered, as the official client does.
  const session = randomUUID();
  let c = await open(b.url, session);
  c.watch(0, "crash");
  for (let i = 0; i < 300; i++) c.mutate(i, { box: "crash", item: i });
  await until(() => Object.keys(c.answers).length > 60);
  node2.kill("SIGKILL");
  await until(() => c.closed !== null);
  const answered = { ...c.answers };
  c = await open(a.url, session, { connectionCount: 1, maxObservedTimestamp: c.ts });
  c.watch(0, "crash");
  for (let i = 0; i < 300; i++) if (!answered[i]) c.mutate(i, { box: "crash", item: i });
  await until(() => c.state[0]?.length >= 300 && Object.keys(c.answers).length + Object.keys(answered).length >= 300, 15000);
  await sleep(100);
  const items = c.state[0] ?? [];
  check("mutations happen once and in order although their node died", items.length === 300 && items.every((x, i) => x === i), `(${Object.keys(answered).length} answered before)`);

  // Half a frame, and then nothing.
  const raw = net.connect(port, "127.0.0.1");
  raw.write("GET /api/sync HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n");
  raw.write(Buffer.from([0x81, 0xfe]));
  await sleep(100);
  raw.destroy();
  check("the node is still there", (await fetch(`${a.url}/version`)).ok && a.status() == null);
} finally {
  node2.kill("SIGKILL");
  await a.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);

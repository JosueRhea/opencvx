// node lib/sync-load.mjs [--sessions 2000] [--rate 50] [--seconds 10] [--writers 10] [--only one|many]
// How fast do commits reach clients? Many sessions watch one document, then each its own, while
// mutations commit at a steady rate. The latency runs from the commit's timestamp, which is this
// machine's clock, to the arrival of the first transition that includes it.
import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import WebSocket from "ws";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (ts) => Number(Buffer.from(ts, "base64").readBigUInt64LE() / 1000n) / 1000;
const now = () => performance.timeOrigin + performance.now();

async function connect(url, onMessage) {
  const ws = new WebSocket(`${url.replace("http", "ws")}/api/1.52.0/sync`, { perMessageDeflate: false });
  ws.on("message", (m) => onMessage(JSON.parse(m)));
  // macOS queues only 128 new connections, so a burst loses some.
  if (!(await new Promise((r) => (ws.on("open", () => r(true)), ws.on("error", () => r(false)))))) return connect(url, onMessage);
  ws.send(JSON.stringify({ type: "Connect", sessionId: randomUUID(), connectionCount: 0, lastCloseReason: null, clientTs: Date.now() }));
  return ws;
}

// A worker holds some of the sessions and notes when which snapshot arrived.
if (!isMainThread) {
  const { url, from, to, shared } = workerData;
  const seen = [];
  const sockets = [];
  let ready = 0, closed = 0;
  const open = async (i) => {
    const arrivals = [];
    seen[i - from] = arrivals;
    const ws = await connect(url, (m) => {
      if (m.type !== "Transition") return;
      if (arrivals.length === 0) ready++;
      arrivals.push([num(m.endVersion.ts), now()]);
    });
    ws.on("close", () => closed++);
    ws.send(JSON.stringify({ type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: [{ type: "Add", queryId: 0, udfPath: "sync:list", args: [{ box: shared ? "shared" : `own${i}` }] }] }));
    sockets.push(ws);
  };
  for (let i = from; i < to; i += 50) await Promise.all(Array.from({ length: Math.min(50, to - i) }, (_, j) => open(i + j)));
  while (ready < to - from) await sleep(5);
  parentPort.postMessage("ready");
  parentPort.on("message", (commits) => {
    const late = [];
    let missed = 0, messages = 0;
    seen.forEach((arrivals, k) => {
      messages += arrivals.length;
      let at = 0;
      for (const [ts, box] of commits) {
        if (!shared && box !== `own${from + k}`) continue;
        while (at < arrivals.length && arrivals[at][0] < ts) at++;
        if (at === arrivals.length) missed++;
        else late.push(arrivals[at][1] - ts);
      }
    });
    parentPort.postMessage({ late, missed, messages, closed });
    for (const ws of sockets) ws.terminate();
    parentPort.close();
  });
} else {
  const { startOpencvx } = await import("./opencvx.mjs");
  const { freePorts } = await import("./proxy.mjs");
  const { ROOT } = await import("./targets.mjs");
  const opt = (n, d) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d);
  const sessions = +opt("sessions", 2000), rate = +opt("rate", 50), seconds = +opt("seconds", 10), writing = +opt("writers", 10);
  const [port, sitePort] = await freePorts(2);
  const target = await startOpencvx({ port, sitePort, log: `sync-load-${process.pid}` });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-load-"));
  const ps = (args) => execFileSync("ps", args).toString().trim().split("\n");
  const seconds_of = (t) => t.split(/[:-]/).reduce((a, x) => a * 60 + +x, 0);
  const pid = ps(["-axo", "pid=,command="]).find((l) => l.includes(`serve --db`) && l.includes(`--port ${port} `)).trim().split(" ")[0];
  const usage = () => {
    const [rss, cpu] = ps(["-o", "rss=,cputime=", "-p", pid])[0].trim().split(/\s+/);
    const db = ps(["-axo", "cputime=,command="]).filter((l) => l.includes(`opencvx_conf_${process.pid}_${port}`) && l.includes("postgres: ")).reduce((a, l) => a + seconds_of(l.trim().split(/\s+/)[0]), 0);
    return { mb: Math.round(rss / 1024), cpu: seconds_of(cpu), db };
  };
  try {
    fs.cpSync(path.join(ROOT, "apps/main"), dir, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.endsWith(".env.local") });
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
    const env = { ...process.env, CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: target.adminKey, CI: "1" };
    await new Promise((r, no) => spawn(path.join(ROOT, "node_modules/.bin/convex"), ["deploy", "--typecheck", "disable", "-y"], { cwd: dir, env, stdio: "ignore" }).on("close", (c) => (c ? no(new Error("deploy failed")) : r())));
    console.log(`${sessions} sessions, ${rate} mutations/s for ${seconds} s; idle: ${usage().mb} MB`);
    for (const kind of ["one", "many"]) {
      if (opt("only", kind) !== kind) continue;
      const shared = kind === "one";
      const threads = 4, t0 = now();
      const workers = Array.from({ length: threads }, (_, i) => new Worker(new URL(import.meta.url), { workerData: { url: target.url, shared, from: (i * sessions) / threads, to: ((i + 1) * sessions) / threads } }));
      await Promise.all(workers.map((w) => new Promise((r, no) => (w.once("message", r), w.once("error", no)))));
      const joined = now() - t0;
      // Mutations of one session wait for each other, so they are spread over several.
      const commits = [], waits = new Map();
      let failed = 0;
      const writers = await Promise.all(Array.from({ length: writing }, (_, w) => connect(target.url, (m) => {
        if (m.type !== "MutationResponse") return;
        const [box, sent] = waits.get(`${w}:${m.requestId}`);
        if (m.success) commits.push([num(m.ts), box, now() - sent]);
        else failed++;
      })));
      await sleep(500);
      const before = usage(), start = now();
      for (let n = 0; n < rate * seconds; n++) {
        const box = shared ? "shared" : `own${Math.floor(Math.random() * sessions)}`;
        waits.set(`${n % writing}:${n}`, [box, now()]);
        writers[n % writing].send(JSON.stringify({ type: "Mutation", requestId: n, udfPath: "sync:poke", args: [{ box, item: n }] }));
        await sleep(start + ((n + 1) * 1000) / rate - now());
      }
      const took = (now() - start) / 1000, after = usage();
      await sleep(1500);
      commits.sort((a, b) => a[0] - b[0]);
      const parts = await Promise.all(workers.map((w) => new Promise((r) => (w.once("message", r), w.postMessage(commits)))));
      for (const ws of writers) ws.terminate();
      const late = Float64Array.from(parts.flatMap((p) => p.late)).sort();
      const at = (xs, q) => xs[Math.min(xs.length - 1, Math.floor(xs.length * q))]?.toFixed(1);
      const own = Float64Array.from(commits.map((c) => c[2])).sort();
      const sum = (k) => parts.reduce((a, p) => a + p[k], 0);
      console.log(`${kind === "one" ? "one document   " : "own documents  "} joined in ${(joined / 1000).toFixed(1)} s; commit to client p50 ${at(late, 0.5)} ms, p99 ${at(late, 0.99)} ms, max ${at(late, 1)} ms; mutation round trip p50 ${at(own, 0.5)} ms, p99 ${at(own, 0.99)} ms`);
      console.log(`                 ${Math.round(sum("messages") / took)} transitions/s; opencvx ${(((after.cpu - before.cpu) / took) * 100).toFixed(0)}% CPU, ${after.mb} MB; Postgres ${(((after.db - before.db) / took) * 100).toFixed(0)}% CPU; ${commits.length} commits, ${failed} failed, ${sum("missed")} never seen, ${sum("closed")} connections lost`);
      await sleep(500);
    }
  } finally {
    await target.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.exit(0);
}

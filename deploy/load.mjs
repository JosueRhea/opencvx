// How much a cluster does, in about a minute. Run it from a machine that is not one of the nodes:
//   node deploy/load.mjs URL ADMIN_KEY                 URL as in the CLI, such as https://load.example.com
//   node deploy/load.mjs URL ADMIN_KEY --steady 120    light traffic for 120 seconds, and what failed: to watch an upgrade
//   --processes N  (4)     --connections N  (64, all processes together)     --seconds N  (10, for each measurement)
// It pushes an app of its own (cluster-tests/app), so use a deployment made for this: whatever app was there is gone.
// To see how a cluster grows, run it with one node behind the load balancer, then with more. When the
// rates stop growing, look whether this machine is the one that is busy: start it on several, and add up.
// Needs `npm ci` in conformance/.
import { fork } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

const [url, key] = process.argv.slice(2);
const opt = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : +process.argv[i + 1]; };
if (process.send) process.on("message", press);
else await main();

/// One of the processes that press: `connections` sockets with one request at a time each. `fetch` would be the
/// slowest part. `#` in the arguments becomes a new number each time.
async function press({ url, connections, seconds, kind, path, args }) {
  const u = new URL(url), port = +u.port || (u.protocol === "https:" ? 443 : 80);
  let on = false, over = false, serial = process.pid * 1e7, done = 0, failed = 0, first = "";
  const took = [];
  const bad = (why) => { if (on) failed++, first ||= why; };
  const one = () => new Promise((ready) => {
    const s = u.protocol === "https:" ? tls.connect({ port, host: u.hostname, servername: u.hostname }, ready) : net.connect({ port, host: u.hostname }, ready);
    s.setNoDelay(true);
    let t0 = 0, had = "", sent = false;
    const ask = () => {
      const body = `{"path":"${path}","args":${args.replaceAll("#", () => serial++)},"format":"json"}`;
      t0 = performance.now();
      sent = true;
      s.write(`POST /api/${kind} HTTP/1.1\r\nhost: ${u.host}\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
    };
    s.on("data", (d) => {
      had += d.toString("latin1");
      const at = had.indexOf("\r\n\r\n");
      if (at < 0) return;
      const size = /content-length: (\d+)/i.exec(had.slice(0, at));
      if (size ? had.length < at + 4 + +size[1] : !had.endsWith("0\r\n\r\n")) return;
      if (had.includes('"status":"success"')) { if (on) done++, took.push(performance.now() - t0); } else bad(had.slice(0, 300));
      had = "";
      sent = false;
      over ? s.destroy() : ask();
    });
    s.on("error", (e) => bad(e.message));
    s.on("close", () => { if (over) return; if (sent) bad("connection closed"); setTimeout(() => one(), 100); });
    s.once(u.protocol === "https:" ? "secureConnect" : "connect", ask);
  });
  await Promise.all(Array.from({ length: connections }, one));
  setTimeout(() => {
    on = true;
    const t0 = performance.now();
    setTimeout(() => { on = false; over = true; process.send({ rate: done / ((performance.now() - t0) / 1000), failed, first, took }, () => process.exit(0)); }, seconds * 1000);
  }, 1000);
}

async function main() {
  if (!url || !key) { console.error("node deploy/load.mjs URL ADMIN_KEY"); process.exit(2); }
  const here = import.meta.dirname, modules = path.join(here, "../cluster-tests/node_modules");
  if (!fs.existsSync(modules)) fs.symlinkSync("../conformance/node_modules", modules);
  const { deploy, call, quantile } = await import("../cluster-tests/lib/cluster.mjs");
  const { Client } = await import("../cluster-tests/lib/client.mjs");
  const processes = opt("processes", 4), connections = opt("connections", 64), seconds = opt("seconds", 10);
  await deploy(url, key);
  await call(url, "mutation", "work:put", { box: "load", body: 0 });
  const box = `live-${Date.now()}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  if (opt("steady")) {
    const failed = new Map(), wrote = [], took = [];
    const note = (e) => { const s = `${new Date().toISOString().slice(11, 19)} ${e.message.slice(0, 160)}`; failed.set(s, (failed.get(s) ?? 0) + 1); };
    let on = true, n = 0, serial = 0;
    const watchers = Array.from({ length: 10 }, () => { const w = new Client(url); w.q = w.watch("work:list", { box }); return w; });
    const loop = async (f) => { while (on) { const t0 = performance.now(); try { await f(); n++; } catch (e) { note(e); } took.push(performance.now() - t0); await sleep(20); } };
    const put = (run) => async () => { const body = serial++; await run("work:put", { box, body }); wrote.push(body); };
    const all = [
      loop(() => call(url, "query", "work:list", { box: "load" })), loop(() => call(url, "query", "work:list", { box: "load" })),
      loop(put((p, a) => call(url, "mutation", p, a))), loop(put((p, a) => watchers[0].mutation(p, a))),
      loop(() => call(url, "action", "work:wait", { ms: 2000 })),
    ];
    await sleep(opt("steady") * 1000);
    on = false;
    await Promise.all(all);
    const want = wrote.sort((a, b) => a - b).join(), have = (w) => (w.state[w.q] ?? []).slice().sort((a, b) => a - b).join();
    for (let i = 0; i < 100 && !watchers.every((w) => have(w) === want); i++) await sleep(100);
    console.log(`${n} calls, the slowest ${Math.max(...took).toFixed(0)} ms (actions wait 2000 ms); ${[...failed.values()].reduce((a, b) => a + b, 0)} failed`);
    for (const [s, k] of failed) console.log(`  ${k} x ${s}`);
    console.log(`${wrote.length} writes; watchers that saw each of them once: ${watchers.filter((w) => have(w) === want).length} of ${watchers.length}; reconnects: ${watchers.reduce((a, w) => a + w.codes.length, 0)}`);
    process.exit(failed.size || !watchers.every((w) => have(w) === want) ? 1 : 0);
  }

  const cores = os.availableParallelism();
  console.log(`${processes} processes and ${connections} connections from a machine with ${cores} cores; times in ms`);
  console.log(`${"".padEnd(34)}${"per second".padStart(11)}${"p50".padStart(8)}${"p99".padStart(8)}${"failed".padStart(8)}`);
  const measure = async (what, kind, path, args) => {
    const before = os.cpus().map((c) => c.times);
    const all = await Promise.all(Array.from({ length: processes }, () => new Promise((ok, no) => {
      const p = fork(import.meta.filename, [], { stdio: "inherit" });
      p.on("message", ok).on("error", no).on("exit", (c) => c && no(new Error(`a process ended with ${c}`)));
      p.send({ url, connections: Math.ceil(connections / processes), seconds, kind, path, args });
    })));
    const took = all.flatMap((r) => r.took), failed = all.reduce((a, r) => a + r.failed, 0);
    let idle = 0, total = 0;
    os.cpus().forEach((c, i) => { for (const k in c.times) { const d = c.times[k] - before[i][k]; total += d; if (k === "idle") idle += d; } });
    console.log(`${what.padEnd(34)}${all.reduce((a, r) => a + r.rate, 0).toFixed(0).padStart(11)}${quantile(took, 0.5).toFixed(1).padStart(8)}${quantile(took, 0.99).toFixed(1).padStart(8)}${`${failed}`.padStart(8)}   this machine ${(100 - (100 * idle) / total).toFixed(0)}% busy`);
    const first = all.find((r) => r.first)?.first;
    if (first) console.log(`  the first failure: ${first.replaceAll(/\s+/g, " ").slice(0, 200)}`);
  };
  await measure("the same query again and again", "query", "work:list", '{"box":"load"}');
  await measure("queries that are always new", "query", "work:list", '{"box":"#"}');
  await measure("mutations of one deployment", "mutation", "work:put", '{"box":"#","body":1}');
  const arrived = new Map();
  const w = new Client(url, { onTransition: (_, m) => { for (const x of m.modifications) arrived.set(x.value?.at(-1), performance.now()); } });
  const q = w.watch("work:list", { box });
  while (!w.state[q]) await sleep(10);
  const live = [];
  for (let i = 1; i <= 100; i++) {
    await call(url, "mutation", "work:poke", { box, body: i });
    const t0 = performance.now();
    while (!arrived.has(i) && performance.now() - t0 < 5000) await sleep(1);
    live.push(Math.max(0, (arrived.get(i) ?? Infinity) - t0));
  }
  console.log(`a change reaches a subscriber      p50 ${quantile(live, 0.5).toFixed(1)}, p99 ${quantile(live, 0.99).toFixed(1)} after the mutation was answered`);
  process.exit(0);
}

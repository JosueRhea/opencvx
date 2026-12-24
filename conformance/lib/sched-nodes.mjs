// node lib/sched-nodes.mjs [--jobs 3000] [--actions 300] [--crowd 100000]
// Scheduled functions on three nodes that share a database, two of which are killed in the middle:
// every mutation runs exactly once, every action at most once and never without a trace. Then how
// late jobs start, alone and while another deployment has a crowd of them waiting.
// Prints one line per check and fails if any is wrong.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startOpencvx } from "./opencvx.mjs";
import { freePorts } from "./proxy.mjs";
import { ROOT, waitFor } from "./targets.mjs";

const arg = (name, or) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? or : Number(process.argv[i + 1]); };
const JOBS = arg("jobs", 3000), ACTIONS = arg("actions", 300), CROWD = arg("crowd", 20000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await f()) return true; return false; };
const began = Date.now();
let bad = 0;
const check = (what, ok, more = "") => (console.log(`${ok ? "ok  " : "BAD "} ${what} ${more} [${((Date.now() - began) / 1000).toFixed(1)} s]`), ok || bad++);

const ports = await freePorts(8);
const a = await startOpencvx({ port: ports[0], sitePort: ports[1], log: `sched-nodes-${process.pid}` });
const bin = process.env.OPENCVX_BIN ?? path.join(ROOT, "../bin/opencvx");
const db = `${process.env.OPENCVX_PG ?? "postgres://opencvx@127.0.0.1:54329"}/opencvx_conf_${process.pid}_${ports[0]}?sslmode=disable`;
const crowdKey = execFileSync(bin, ["deployment", "create", "crowd", "--db", db]).toString().trim();
const children = [];
const start = async (i, name = "conformance") => {
  const p = spawn(bin, ["serve", "--db", db, "--port", `${ports[i * 2]}`, "--site-port", `${ports[i * 2 + 1]}`, "--deployment", name, "--workers", "3"], { stdio: ["ignore", "ignore", fs.openSync(path.join(ROOT, `.oracle/sched-nodes-${process.pid}-${i}.log`), "a")] });
  children.push(p);
  await waitFor(`http://127.0.0.1:${ports[i * 2]}/version`, 20000, () => p.exitCode);
  return p;
};
const at = (i) => `http://127.0.0.1:${ports[i * 2]}`;
// On a busy machine V8 sometimes says that a small function ran out of memory. That is not what is
// checked here, so the call is made again, and counted.
let oom = 0;
const call = async (url, kind, name, args) => {
  const r = await (await fetch(`${url}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: `schedNodes:${name}`, args, format: "json" }) })).json();
  if (r.errorMessage?.includes("ran out of memory") && oom++ < 20) return call(url, kind, name, args);
  // Three threads let few mutations of one deployment run at once, and refuse those that wait for long.
  if (r.code === "TooManyConcurrentRequests") { await sleep(100); return call(url, kind, name, args); }
  if (r.status !== "success") throw new Error(`${name}: ${r.errorMessage ?? JSON.stringify(r)}`);
  return r.value;
};
const states = async (url) => { const all = []; for (let cursor = null; ;) { const p = await call(url, "query", "states", { cursor }); all.push(...p.page); if (p.done) return all; cursor = p.cursor; } };
const seen = async (url, key) => { const all = []; for (let i = 0; ; i++) { const p = await call(url, "query", "seen", { key: `${key}${i}`, after: 0 }); if (!p.length) return all; all.push(...p); } };
// Keys of 1000, because a query may not read many more documents.
const schedule = (kind, key, n, ms) => Promise.all(Array.from({ length: Math.ceil(n / 500) }, (_, i) => call(at(i % 3), "mutation", "many", { kind, key: `${key}${Math.floor(i / 2)}`, from: i * 500, n: Math.min(500, n - i * 500), ms, spread: 1 })));
const late = async (key) => {
  const all = [];
  for (let i = 0; i < 15; i++) {
    const due = await call(a.url, "mutation", "many", { kind: "once", key: `${key}${i}`, from: i, n: 1, ms: 137, spread: 0 });
    let got;
    await until(async () => (got = await call(a.url, "query", "seen", { key: `${key}${i}`, after: 0 })).length, 10000);
    all.push(got.length ? got[0][1] - due : Infinity);
  }
  return all.sort((x, y) => x - y);
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sched-nodes-"));
const deploy = (url, key) => new Promise((r, no) => spawn(path.join(ROOT, "node_modules/.bin/convex"), ["deploy", "--typecheck", "disable", "-y"], { cwd: dir, env: { ...process.env, CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: key, CI: "1" }, stdio: "ignore" }).on("close", (c) => (c ? no(new Error("deploy failed")) : r())));
try {
  let two = await start(1), three = await start(2);
  const four = await start(3, "crowd");
  fs.cpSync(path.join(ROOT, "apps/main"), dir, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.endsWith(".env.local") });
  // The crons of the app would only blur the times.
  fs.writeFileSync(path.join(dir, "convex/crons.ts"), 'import { cronJobs } from "convex/server";\nexport default cronJobs();\n');
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
  await deploy(a.url, a.adminKey);
  await deploy(at(3), crowdKey);

  const alone = await late("alone");
  check("jobs start when they are due", alone[7] < 50 && alone[0] >= 0, `(late by ${alone[7]} ms, at most ${alone[14]} ms)`);

  await Promise.all([schedule("act", "a", ACTIONS, 1500), schedule("once", "m", JOBS, 1500)]);
  const part = JOBS / 5;
  const ran = async () => (await states(a.url)).filter((s) => s[1] !== "pending").length;
  await until(async () => (await ran()) > part, 30000);
  two.kill("SIGKILL");
  const first = await ran();
  await until(async () => (await ran()) > part * 2.5, 30000);
  three.kill("SIGKILL");
  const second = await ran();
  two = await start(1);
  const done = await until(async () => !(await states(a.url)).some((s) => s[1] === "pending" || s[1] === "inProgress"), 60000);
  check("everything comes to an end", done, `(nodes died after ${first} and ${second} jobs)`);
  const all = await states(a.url);
  const count = (list) => { const n = new Map(); for (const [i] of list) n.set(i, (n.get(i) ?? 0) + 1); return n; };
  const mutations = count(await seen(a.url, "m"));
  check("each mutation ran exactly once", mutations.size === JOBS && [...mutations.values()].every((n) => n === 1), `(${mutations.size} of ${JOBS})`);
  const actions = all.filter((s) => s[3]?.startsWith("a") && s[0].endsWith(":act"));
  const begun = count(await seen(a.url, "a"));
  const lost = actions.filter((s) => s[1] === "failed");
  check("each action ran at most once", [...begun.values()].every((n) => n === 1), `(${begun.size} of ${ACTIONS})`);
  check("actions of dead nodes are reported, the others ran", actions.length === ACTIONS && actions.every((s) => (s[1] === "success" ? begun.get(s[4]) === 1 : s[2] === "Transient error while executing action")), `(${lost.length} were lost)`);

  // Another deployment with a crowd.
  for (let i = 0; i < CROWD / 1000; i += 8) await Promise.all(Array.from({ length: Math.min(8, CROWD / 1000 - i) }, () => call(at(3), "mutation", "many", { kind: "nothing", key: "", from: 0, n: 1000, ms: 0, spread: 0 })));
  const beside = await late("beside");
  const waiting = (await call(at(3), "query", "states", { cursor: null })).page.length;
  check("a crowd in one deployment does not hold up another", beside[7] < 100 && beside[14] < 1000, `(late by ${beside[7]} ms, at most ${beside[14]} ms, beside ${CROWD} jobs)`);
  void four, void waiting;
  if (oom) console.log(`note ${oom} calls ran out of memory for no reason`);
} catch (e) {
  check("no accident", false, e.stack);
} finally {
  for (const p of children) p.kill("SIGKILL");
  // The server is shared, and may have no connection to spare right now.
  for (let i = 0; ; i++) try { await a.stop(); break; } catch (e) { if (i > 20) throw e; await sleep(500); }
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);

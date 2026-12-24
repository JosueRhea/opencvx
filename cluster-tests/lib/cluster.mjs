// Several nodes on one new database, with a load balancer in front.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { ROOT, track, waitFor } from "../../conformance/lib/targets.mjs";
import { freePorts } from "../../conformance/lib/proxy.mjs";
import { ours } from "./pg.mjs";
import { balancer } from "./balancer.mjs";

const here = path.resolve(import.meta.dirname, "..");
export const BIN = process.env.OPENCVX_BIN ?? path.join(here, "../bin/opencvx");
export const PG = process.env.OPENCVX_PG ?? ours().url;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (f, ms = 10000, step = 10) => {
  for (const end = Date.now() + ms; ; await sleep(step)) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) return false;
  }
};

export async function onServer(server, text) {
  const c = new pg.Client(`${server}/postgres`);
  await c.connect();
  try { return (await c.query(text)).rows; } finally { await c.end(); }
}

let serial = 0;
/// `deployments` are names; the first is the one that requests without a name go to.
export async function startCluster({ nodes = 3, workers = 3, deployments = ["main"], server = PG, env = {}, args = [] } = {}) {
  const database = `opencvx_cluster_${process.pid}_${serial++}`;
  await onServer(server, `CREATE DATABASE ${database}`);
  const db = `${server}/${database}?sslmode=disable`;
  const opencvx = (...a) => execFileSync(BIN, [...a, "--db", db], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  const keys = {};
  for (const d of deployments) keys[d] = opencvx("deployment", "create", d);
  const ports = await freePorts(2 * nodes);
  const lb = await balancer(ports.slice(0, nodes)), siteLb = await balancer(ports.slice(nodes));
  const logs = path.join(here, ".out");
  fs.mkdirSync(logs, { recursive: true });
  const all = ports.slice(0, nodes).map((port, i) => {
    const node = {
      port, sitePort: ports[nodes + i], url: `http://127.0.0.1:${port}`, log: path.join(logs, `${database}_${i}.log`), up: false, bin: BIN,
      async start(wait = true) {
        node.p = track(spawn(node.bin, ["serve", "--db", db, "--port", `${port}`, "--site-port", `${node.sitePort}`, "--url", `http://{}.localhost:${lb.port}`, "--site-url", `http://{}.localhost:${siteLb.port}`, "--deployment", deployments[0], "--workers", `${workers}`, ...args], { env: { ...process.env, OPENCVX_ALLOW_PRIVATE_FETCH: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] }), node.log);
        node.up = true;
        if (wait) await waitFor(`${node.url}/version`, 20000, node.p.status);
      },
      signal: (s) => node.p.child.kill(s),
      async kill() {
        node.up = false;
        const gone = new Promise((r) => node.p.child.once("exit", r));
        node.signal("SIGKILL");
        await gone;
      },
      status: () => node.p.status(),
      usage() {
        const [rss, cpu] = execFileSync("ps", ["-o", "rss=,cputime=", "-p", `${node.p.child.pid}`]).toString().trim().split(/\s+/);
        // `ps` on Linux counts whole seconds, the kernel hundredths.
        if (process.platform === "linux") {
          const [user, system] = fs.readFileSync(`/proc/${node.p.child.pid}/stat`, "utf8").split(") ")[1].split(" ").slice(11, 13);
          return { mb: Math.round(rss / 1024), cpu: (+user + +system) / 100 };
        }
        return { mb: Math.round(rss / 1024), cpu: cpu.split(/[:-]/).reduce((a, x) => a * 60 + +x, 0) };
      },
    };
    return node;
  });
  await Promise.all(all.map((n) => n.start()));
  return {
    db, database, server, nodes: all, keys, lb, siteLb, opencvx,
    url: `http://127.0.0.1:${lb.port}`,
    siteUrl: `http://127.0.0.1:${siteLb.port}`,
    // The address of a deployment, whichever node answers.
    of: (d, port = lb.port) => `http://${d}.localhost:${port}`,
    siteOf: (d) => `http://${d}.localhost:${siteLb.port}`,
    async sql(text, params) {
      const c = new pg.Client(db);
      await c.connect();
      try { return (await c.query(text, params)).rows; } finally { await c.end(); }
    },
    async stop() {
      lb.stop(), siteLb.stop();
      for (const n of all) n.p?.child.kill("SIGCONT"), n.p?.child.kill("SIGKILL");
      await onServer(server, `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      if (!process.env.KEEP_LOGS) for (const n of all) fs.rmSync(n.log, { force: true });
    },
  };
}

/// Pushes an app with the real CLI.
export async function deploy(url, key, app = path.join(here, "app")) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cluster-app-"));
  try {
    fs.cpSync(app, dir, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.endsWith(".env.local") });
    fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
    const env = { ...process.env, CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: key, NO_COLOR: "1", CI: "1" };
    delete env.CONVEX_DEPLOYMENT;
    const p = spawn(path.join(ROOT, "node_modules/.bin/convex"), ["deploy", "--typecheck", "disable", "-y"], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let said = "";
    p.stdout.on("data", (d) => (said += d)), p.stderr.on("data", (d) => (said += d));
    const code = await new Promise((r) => p.on("close", r));
    if (code !== 0) throw new Error(`deploy failed: ${said}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/// One call of the public API on a connection of its own. Fails if there is no proper answer.
export async function call(url, kind, path, args = {}, { key, ms = 30000 } = {}) {
  const headers = { "content-type": "application/json" };
  if (key) headers.authorization = `Convex ${key}`;
  const r = await fetch(`${url}/api/${kind}`, { method: "POST", headers, body: JSON.stringify({ path, args, format: "json" }), signal: AbortSignal.timeout(ms) }).catch((e) => { throw new Error(`${e.message}: ${e.cause?.code ?? e.cause?.message ?? ""}`); });
  const text = await r.text();
  if (r.status !== 200) throw Object.assign(new Error(`${r.status} ${text.slice(0, 300)}`), { status: r.status });
  const v = JSON.parse(text);
  if (v.status !== "success") throw Object.assign(new Error(v.errorMessage), { failed: true });
  return v.value;
}

export const quantile = (xs, q) => { const s = Float64Array.from(xs).sort(); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : NaN; };
export const load = () => os.loadavg()[0].toFixed(1);

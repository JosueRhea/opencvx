// What the checks of the control plane share: a node of our own with an empty database, the real CLI in throw-away
// apps, and a clean end. Several may run at once.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..");
const require = createRequire(path.join(repo, "conformance/package.json"));
const pg = require("pg");
const modules = path.join(repo, "conformance/node_modules");
export const cli = path.join(modules, "convex/bin/main.js");
const bin = process.env.OPENCVX_BIN ?? path.join(repo, "bin/opencvx");
const server = process.env.OPENCVX_PG ?? "postgres://opencvx@127.0.0.1:54329";
const database = `opencvx_control_${process.pid}`;
const db = `${server}/${database}?sslmode=disable`;
export const work = fs.mkdtempSync(path.join(os.tmpdir(), "control-"));
fs.chmodSync(work, 0o711); // As root, what runs for a deployment is another user.

let failed = 0;
export const ok = (name, yes, seen) => {
  if (!yes) failed++;
  console.log(`${yes ? "ok  " : "FAIL"} ${name}${yes ? "" : `\n     ${typeof seen === "string" ? seen.trim().replaceAll("\n", "\n     ") : JSON.stringify(seen)}`}`);
};
const freePort = () => new Promise((done) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });

export async function sql(text, base = database) {
  const c = new pg.Client(`${server}/${base}`);
  await c.connect();
  try { return (await c.query(text)).rows; } finally { await c.end(); }
}

export const [port, sitePort] = [await freePort(), await freePort()];
export const control = `http://localhost:${port}`;
const url = `http://{}.localhost:${port}`;
/// The node by its number, which is the host of nobody.
export const direct = `http://127.0.0.1:${port}`;

/// A folder with an app in it. Nothing of the real account or environment of whoever runs this gets in.
export function app(name) {
  const dir = path.join(work, name);
  fs.mkdirSync(path.join(dir, "convex"), { recursive: true });
  fs.symlinkSync(modules, path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, private: true, type: "module", dependencies: { convex: "*" } }));
  fs.writeFileSync(path.join(dir, "convex/hello.ts"), `import { query, mutation } from "./_generated/server";\ndeclare const process: { env: Record<string, string | undefined> };\nexport const who = query({ args: {}, handler: async (ctx) => \`\${process.env.GREETING ?? "hello"} from ${name}, \${(await ctx.db.query("notes").collect()).length} notes\` });\nexport const add = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("notes", {}); } });\n`);
  return dir;
}

/// Runs `convex ARGS` in an app. With `token` as that person, otherwise with what `env` says.
export const convex = (dir, args, { token, env = {} } = {}) => new Promise((done) => {
  const clean = { PATH: process.env.PATH, HOME: path.join(work, "home"), CI: "1", CONVEX_PROVISION_HOST: control, ...(token ? { CONVEX_OVERRIDE_ACCESS_TOKEN: token } : {}), ...env };
  execFile(process.execPath, [cli, ...args], { cwd: dir, env: clean, timeout: 60000 }, (error, out, err) => done({ code: error ? (error.code ?? 1) : 0, out: out.trim(), text: `${out}${err}` }));
});

export const ask = async (token, method, where, body, host = control) => {
  const r = await fetch(`${host}${where}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "convex-client": "npm-cli-1.52.0", ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const text = await r.text();
  let json;
  try { json = JSON.parse(text); } catch { /* an empty answer, or none in JSON */ }
  return { status: r.status, json, text };
};
/// Runs `opencvx ARGS` on the database of the node.
export const command = (...args) => execFileSync(bin, [...args, "--db", db]).toString().trim();
export const member = (email) => command("member", "create", email);

export const until = async (what, done) => { for (let i = 0; i < 200; i++) { const x = await what(); if (done(x)) return x; await new Promise((f) => setTimeout(f, 100)); } return what(); };

/// Requests to a deployment with a key.
export const on = (name, key, at = port) => async (method, where, body) => {
  const x = await fetch(`http://${name}.localhost:${at}${where}`, { method, headers: { authorization: `Convex ${key}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
  const bytes = Buffer.from(await x.arrayBuffer());
  let json;
  try { json = JSON.parse(bytes); } catch { /* a file, or nothing */ }
  return { status: x.status, json, bytes, toJSON: () => ({ status: x.status, body: json ?? bytes.toString("latin1").slice(0, 200) }) };
};

/// The process of the node, while it runs.
export let pid;

const start = (port, sitePort) => {
  const log = fs.openSync(path.join(work, "node.log"), "a");
  return spawn(bin, ["serve", "--db", db, "--port", `${port}`, "--site-port", `${sitePort}`, "--url", url, "--site-url", `http://{}.localhost:${sitePort}`, "--control-url", control], { stdio: ["ignore", log, log], env: { ...process.env, OPENCVX_DASHBOARD: path.join(repo, "dashboard/dist"), OPENCVX_ANALYTICS_DIR: path.join(work, "analytics") } });
};

/// A second node beside it, on the same machine. Whoever starts it ends it.
export async function another() {
  const port = await freePort(), node = start(port, await freePort());
  await until(() => fetch(`http://127.0.0.1:${port}/version`).catch(() => null), (x) => x?.ok);
  return { port, pid: node.pid, end: async (signal = "SIGTERM") => { const done = once(node, "exit"); node.kill(signal); await done; } };
}

/// Starts the node, runs the checks and ends the process.
export async function run(checks) {
  await sql(`CREATE DATABASE ${database}`, "postgres");
  fs.mkdirSync(path.join(work, "home"));
  command("member", "create", "first@example.com"); // This makes the tables.
  const node = start(port, sitePort);
  pid = node.pid;
  try {
    const up = await until(() => fetch(`${direct}/version`).catch(() => null), (x) => x?.ok);
    if (!up?.ok) throw new Error("the node does not start");
    await checks();
  } finally {
    node.kill("SIGTERM");
    await once(node, "exit");
    await sql(`DROP DATABASE ${database} WITH (FORCE)`, "postgres");
    if (failed) console.log(`the log of the node: ${path.join(work, "node.log")}`);
    else fs.rmSync(work, { recursive: true });
  }
  console.log(failed ? `${failed} FAILED` : "all well");
  process.exit(failed ? 1 : 0);
}


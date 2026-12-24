// How fast searches are: node conformance/search-perf.mjs [PORT] [TEXTS] [VECTORS]
// The defaults take about a minute. docs/search.md has the results.
import { startOpencvx } from "./lib/opencvx.mjs";
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
const [port, texts, vectors] = [27810, 100_000, 20_000].map((d, i) => +(process.argv[2 + i] ?? d));
const modules = path.join(import.meta.dirname, "node_modules"), dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencvx-perf-"));
fs.cpSync(path.join(import.meta.dirname, "apps/main"), dir, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.endsWith(".env.local") });
fs.symlinkSync(modules, path.join(dir, "node_modules"));
const b = await startOpencvx({ port, sitePort: port + 1, log: `perf${port}` });
const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
const post = (kind, path, args) => new Promise((ok, no) => {
  const r = http.request(`${b.url}/api/${kind}`, { agent, method: "POST", headers: { "content-type": "application/json" } }, (res) => { let s = ""; res.on("data", (d) => (s += d)); res.on("end", () => { const v = JSON.parse(s); v.status === "success" ? ok(v.value) : no(new Error(s.slice(0, 500))); }); });
  r.on("error", no); r.end(JSON.stringify({ path, args, format: "json" }));
});
const word = () => "w" + Math.floor(50000 * Math.random() ** 4).toString(36);
const took = async (f) => { const t = performance.now(); await f(); return performance.now() - t; };
const measure = async (label, count, clients, f) => {
  const all = []; let n = 0; const t = performance.now();
  await Promise.all(Array.from({ length: clients }, async () => { while (n++ < count) all.push(await took(f)); }));
  all.sort((x, y) => x - y);
  console.log(`${label.padEnd(44)} p50 ${all[Math.floor(all.length / 2)].toFixed(1)} ms  p99 ${all[Math.floor(all.length * 0.99)].toFixed(1)} ms${clients > 1 ? `  ${Math.round((count / (performance.now() - t)) * 1000)}/s with ${clients} clients` : ""}`);
};
const fill = async (label, total, step, f) => {
  let at = 0; const t = performance.now();
  await Promise.all(Array.from({ length: 4 }, async () => { while (at < total) { const from = at; at += step; await f(from, Math.min(step, total - from)); } }));
  const s = (performance.now() - t) / 1000;
  console.log(`${label}: ${s.toFixed(1)} s, ${Math.round(total / s)} documents/s`);
};
const once = async (label, f) => console.log(`${label.padEnd(44)} ${(await took(f)).toFixed(1)} ms`);
const memory = () => { const pid = execSync(`lsof -nP -t -iTCP:${port} -sTCP:LISTEN`).toString().trim(); console.log(`memory of the node: ${Math.round(execSync(`ps -o rss= -p ${pid}`).toString() / 1024)} MB`); };
const find = (more = {}) => () => post("query", "search:take", { text: `${word()} ${word()} ${word().slice(0, 3)}`, count: 10, ...more });
try {
  execFileSync(`${modules}/.bin/convex`, ["deploy", "--typecheck", "disable", "-y"], { cwd: dir, env: { ...process.env, CONVEX_SELF_HOSTED_URL: b.url, CONVEX_SELF_HOSTED_ADMIN_KEY: b.adminKey, CI: "1" }, stdio: "pipe" });
  if (texts) {
    await fill(`${texts} texts of 40 words`, texts, 500, (from, count) => post("mutation", "searchLoad:texts", { from, count, words: 40 }));
    await once("first text search, which loads the index", find());
    await measure("text search", 400, 1, find());
    await measure("text search with a filter", 200, 1, find({ filters: [["lang", "de"]] }));
    await measure("text search", 1600, 8, find());
    await measure("text search after a write", 100, 1, async () => { await post("mutation", "searchLoad:texts", { from: 0, count: 1, words: 40 }); await find()(); });
    await once("a text of 100,000 words", () => post("mutation", "search:putLong", { n: 0, text: "long", words: 100_000 }));
    await once("text search after it", find());
  }
  if (vectors) {
    await fill(`${vectors} vectors of 1536 numbers`, vectors, 100, (from, count) => post("mutation", "searchLoad:vectors", { from, count }));
    await once("first vector search, which loads the index", () => post("action", "searchLoad:near", {}));
    await measure("an action that does nothing", 100, 1, () => post("action", "searchLoad:nothing", {}));
    await measure("vector search", 200, 1, () => post("action", "searchLoad:near", {}));
    await measure("vector search with a filter", 200, 1, () => post("action", "searchLoad:near", { tag: "b" }));
    await measure("vector search", 800, 8, () => post("action", "searchLoad:near", {}));
  }
  memory();
} finally { agent.destroy(); await b.stop(); fs.rmSync(dir, { recursive: true }); }

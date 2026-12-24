// How fast are the functions of a large app? Its code is made up: each function imports 3 MB of libraries
// and calls another one. Half a minute for one backend.
//
//   node lib/large-load.mjs             opencvx
//   node lib/large-load.mjs --reference the official backend, for comparison
//   --reuse     the modules ask for `experimental_reuseContext`
//   --flat      no function calls another one
//   node lib/large-load.mjs --url URL ADMIN_KEY [N]    a cluster that runs already, N calls at once (64). It replaces the app there
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { ROOT, startOracle } from "./targets.mjs";
import { startOpencvx } from "./opencvx.mjs";
import { freePorts } from "./proxy.mjs";

const AT_ONCE = 8, SECONDS = 6;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "large-load-"));
const app = path.join(dir, "convex");
fs.mkdirSync(path.join(app, "lib"), { recursive: true });
fs.writeFileSync(path.join(dir, "package.json"), '{"name":"large","type":"module","dependencies":{"convex":"*"}}');
fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));

// Like real libraries: most of it is functions that never run, some is built while loading. One in four has
// letters outside of Latin-1, for which JavaScript needs two bytes each.
const filler = Array.from({ length: 60 }, (_, i) => `if (value.kind === "case ${i}") { out.step${i} = [value.a${i}, value.b${i}].filter((x) => x !== undefined).map((x) => String(x) + " of ${i}"); }`).join(" ");
for (let l = 0; l < 24; l++) {
  const parts = Array.from({ length: 24 }, (_, i) => `
export class Thing${l}_${i} { constructor(kind, parts) { this.kind = kind; this.parts = parts; }
  parse(value) { if (typeof value !== "object" || value === null) throw new Error("Expected an object in thing ${l}/${i}"); const out = {}; ${filler} for (const [name, part] of Object.entries(this.parts)) { const got = part?.parse ? part.parse(value[name]) : value[name]; if (got === undefined) throw new Error("Missing " + name + " in thing ${l}/${i}${l % 4 ? "" : " ✓"}"); out[name] = got; } return out; }
  describe(depth) { return depth > 3 ? "…" : this.kind + "(" + Object.keys(this.parts).map((k) => k + ": " + (this.parts[k]?.describe?.(depth + 1) ?? typeof this.parts[k])).join(", ") + ")"; } }
export const thing${l}_${i} = new Thing${l}_${i}("kind ${i}", { id: ${i}, name: "name ${i}", more: { a: ${i} } });`);
  fs.writeFileSync(path.join(app, `lib/part${l}.js`), `${parts.join("\n")}\nexport const all${l} = { ${Array.from({ length: 24 }, (_, i) => `thing${l}_${i}`).join(", ")} };\n`);
}
fs.writeFileSync(path.join(app, "lib/all.js"), `${Array.from({ length: 24 }, (_, l) => `import { all${l} } from "./part${l}.js";`).join("\n")}\nexport const all = [${Array.from({ length: 24 }, (_, l) => `all${l}`)}];\n`);
for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(app, `f${i}.ts`), `import { queryGeneric as query, makeFunctionReference as ref } from "convex/server";
import { all } from "./lib/all.js";
export const inner = query({ args: {}, handler: async () => all.length });
export const outer = query({ handler: async (ctx, a: any) => ({ n: await ctx.runQuery(ref<"query">("f${i}:inner"), {}), said: all[${i}].thing${i}_3.describe(0), x: a.x }) });
export const flat = query({ handler: async (_, a: any) => ({ n: all.length, x: a.x }) });
${process.argv.includes("--reuse") ? "export const experimental_reuseContext = true;" : ""}`);

const reference = process.argv.includes("--reference");
const [port, sitePort] = await freePorts(2);
const at = process.argv.indexOf("--url"), cluster = at > 0;
const target = cluster ? { url: process.argv[at + 1], adminKey: process.argv[at + 2], stop() {} } : await (reference ? startOracle : startOpencvx)({ port, sitePort, log: `large-load-${process.pid}` });
try {
  const env = { ...process.env, CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: target.adminKey, CI: "1" };
  let said = "";
  const code = await new Promise((ok) => { const p = spawn(path.join(ROOT, "node_modules/.bin/convex"), ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y", "--skip-large-indexes-check"], { cwd: dir, env }); for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (said += d)); p.on("close", ok); });
  if (code !== 0) throw new Error(`the push failed with ${code}: ${said.slice(-1500)}`);
  const pid = !cluster && execFileSync("pgrep", ["-P", `${process.pid}`, "-f", `port ${port}`]).toString().trim().split("\n")[0];
  const ps = (what) => execFileSync("ps", ["-o", `${what}=`, "-p", pid]).toString().trim();
  // Linux only says whole seconds in `ps`, but hundredths in the file.
  const usedMs = () => process.platform === "linux" ? fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ").slice(11, 13).reduce((a, x) => a + +x, 0) * 10 : ps("time").split(/[-:]/).reduce((n, x) => n * 60 + +x, 0) * 1000;
  let n = 0;
  const ask = async () => {
    const i = n++, t0 = performance.now();
    const r = await (await fetch(`${target.url}/api/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: `f${i % 6}:${process.argv.includes("--flat") ? "flat" : "outer"}`, args: { x: i }, format: "json" }) })).json();
    if (r.value?.x !== i || r.value.n !== 24) throw new Error(JSON.stringify(r).slice(0, 500));
    return performance.now() - t0;
  };
  console.log(`first      ${(await ask()).toFixed(0)} ms`);
  const wide = cluster ? +(process.argv[at + 3] ?? 64) : AT_ONCE;
  for (const width of [wide, 1, wide]) {
    const took = [], start = performance.now(), before = cluster ? 0 : usedMs(), until = start + SECONDS * 1000;
    await Promise.all(Array.from({ length: width }, async () => { while (performance.now() < until) took.push(await ask()); }));
    const ms = performance.now() - start;
    took.sort((a, b) => a - b);
    console.log(`${String(width).padStart(2)} at once ${((took.length / ms) * 1000).toFixed(1).padStart(7)}/s   p50 ${took[took.length >> 1].toFixed(1)} ms   p95 ${took[Math.floor(took.length * 0.95)].toFixed(1)} ms${cluster ? "" : `   ${((usedMs() - before) / took.length).toFixed(1)} ms of processor each   ${Math.round(ps("rss") / 1024)} MB`}`);
  }
} finally {
  await target.stop();
  fs.rmSync(dir, { recursive: true, force: true });
}

import { startOpencvx } from "./lib/opencvx.mjs";
import { execFileSync, execSync } from "node:child_process";
import http from "node:http";
const [,, dir, base, which] = process.argv; const port = +base;
const b = await startOpencvx({ port, sitePort: port + 1, log: "perf" + port });
const agent = new http.Agent({ keepAlive: true, maxSockets: 2000 });
const post = (kind, path, args) => new Promise((ok, no) => {
  const r = http.request(`${b.url}/api/${kind}`, { agent, method: "POST", headers: { "content-type": "application/json" } }, (res) => { let s = ""; res.on("data", (d) => (s += d)); res.on("end", () => ok(JSON.parse(s))); });
  r.on("error", no); r.end(JSON.stringify({ path, args, format: "json" }));
});
const pid = execSync(`lsof -nP -t -iTCP:${port} -sTCP:LISTEN`).toString().trim();
const ps = () => { const [rss, cpu] = execSync(`ps -o rss=,time= -p ${pid}`).toString().trim().split(/\s+/); return { mb: Math.round(rss / 1024), cpu, threads: execSync(`ps -M -p ${pid} | wc -l`).toString().trim() }; };
try {
  execFileSync(dir + "/node_modules/.bin/convex", ["deploy", "--typecheck", "disable", "-y"], { cwd: dir, env: { ...process.env, CONVEX_SELF_HOSTED_URL: b.url, CONVEX_SELF_HOSTED_ADMIN_KEY: b.adminKey, CI: "1" } });
  for (let i = 0; i < 500; i++) await post("query", "p:one", {});
  const lat = [];
  for (let i = 0; i < 2000; i++) { const t = performance.now(); await post("query", "p:one", {}); lat.push(performance.now() - t); }
  lat.sort((a, b) => a - b);
  console.log("query latency ms p50", lat[1000].toFixed(2), "p99", lat[1980].toFixed(2));
  let n = 0; const t0 = performance.now();
  await Promise.all(Array.from({ length: 32 }, async () => { while (n < 8000) { n++; await post("query", "p:one", {}); } }));
  console.log("queries/s with 32 clients", Math.round(8000 / (performance.now() - t0) * 1000));
  if (which === "all") {
    console.log("idle", ps());
    for (const many of [500]) {
      const t = performance.now(), jobs = Array.from({ length: many }, () => post("action", "p:wait", { ms: 5000 }));
      await new Promise((r) => setTimeout(r, 2500)); const a = ps();
      const q0 = performance.now(); await post("query", "p:one", {}); const q = performance.now() - q0;
      await new Promise((r) => setTimeout(r, 1000)); const c = ps();
      const rs = await Promise.all(jobs);
      console.log(many, "waiting actions", a, "a second later", c, "query meanwhile ms", q.toFixed(1), "ok", rs.filter((x) => x.value === 1).length, "all done after ms", Math.round(performance.now() - t));
    }
    let t = performance.now();
    let rs = await Promise.all(Array.from({ length: 60 }, () => post("action", "p:self", { n: 5 })));
    console.log("60 actions, 6 nested deep", Math.round(performance.now() - t), "ms", JSON.stringify([...new Set(rs.map((x) => x.value ?? x.errorMessage?.slice(0, 200)))]));
    t = performance.now();
    rs = await Promise.all(Array.from({ length: 60 }, () => post("action", "p:back", { n: 6, url: b.url })));
    console.log("60 actions, each calling back over HTTP 6 deep", Math.round(performance.now() - t), "ms", JSON.stringify([...new Set(rs.map((x) => x.value ?? x.errorMessage?.slice(0, 200)))]));
    t = performance.now();
    rs = await Promise.all(Array.from({ length: 500 }, () => post("action", "p:hot", { url: b.url })));
    console.log("500 hot actions", Math.round(performance.now() - t), "ms", rs.filter((x) => x.value === 1).length, "ok", JSON.stringify([...new Set(rs.filter((x) => x.value !== 1).map((x) => x.errorMessage?.slice(40, 200)))]).slice(0, 500));
    console.log("after", ps());
  }
} finally { await b.stop(); agent.destroy(); }

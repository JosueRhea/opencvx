// How fast are trivial queries over HTTP? Under a minute for one backend.
//
//   node lib/query-load.mjs             opencvx
//   node lib/query-load.mjs --reference the official backend, for comparison
//   node lib/query-load.mjs --fresh     no speed: two nodes, and every answer must show every commit
//                                       that either of them had acknowledged before the question
//   node lib/query-load.mjs --url URL   a backend that runs already and has the main app
//
// `same` asks the same thing again and again, `different` never asks twice, and `counter` reads the
// database while somebody else commits 20 times a second. First one connection, for the latency, and
// then many, for the throughput. The clients are threads of their own that write to sockets
// directly, because `fetch` would be what is measured. On a busy machine the last column says more
// than the others: the processor time that the backend used for each request, without its database.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const SECONDS = 2, THREADS = 3, CONNECTIONS = 48;
const body = {
  same: () => '{"path":"fns:echo","args":{"v":1},"format":"json"}',
  different: (salt, n) => `{"path":"fns:echo","args":{"v":"${salt}-${n}"},"format":"json"}`,
  counter: () => '{"path":"db:counter","args":{"name":"load"},"format":"json"}',
};

/// One connection that sends its next request when it has the answer to the last one.
function client({ url, kind, until, salt, took }) {
  const { hostname, port } = new URL(url);
  return new Promise((ok, fail) => {
    const s = net.connect({ host: hostname, port, noDelay: true });
    let n = 0, sent = 0, text = "";
    const ask = () => {
      const b = body[kind](salt, n++);
      sent = performance.now();
      s.write(`POST /api/query HTTP/1.1\r\nHost: ${hostname}\r\nContent-Type: application/json\r\nContent-Length: ${b.length}\r\n\r\n${b}`);
    };
    s.setEncoding("latin1").on("connect", ask).on("error", fail).on("close", () => fail(new Error("the server hung up")));
    s.on("data", (d) => {
      text += d;
      const head = text.indexOf("\r\n\r\n");
      if (head < 0) return;
      const size = /content-length: (\d+)/i.exec(text);
      if (!size) return fail(new Error(`no length: ${text}`));
      if (text.length < head + 4 + +size[1]) return;
      if (!text.includes('"status":"success"')) return fail(new Error(text));
      text = "";
      took.push(performance.now() - sent);
      if (performance.now() < until) return ask();
      s.removeAllListeners("close").end();
      ok();
    });
  });
}

if (!isMainThread) {
  const { url, kind, connections, salt } = workerData, took = [];
  const start = performance.now();
  await Promise.all(Array.from({ length: connections }, (_, i) => client({ url, kind, until: start + SECONDS * 1000, salt: `${salt}-${i}`, took })));
  parentPort.postMessage({ took, ms: performance.now() - start });
} else {
  const processOf = (url) => execFileSync("lsof", ["-ti", `TCP:${new URL(url).port}`, "-sTCP:LISTEN"]).toString().trim().split("\n")[0];
  // `ps` writes [[days-]hours:]minutes:seconds.
  const usedMs = (pid) => execFileSync("ps", ["-o", "time=", "-p", pid]).toString().trim().split(/[-:]/).reduce((n, x) => n * 60 + +x, 0) * 1000;
  const measure = async (url, kind, connections) => {
    const pid = processOf(url), before = usedMs(pid);
    const threads = Math.min(THREADS, connections);
    const parts = await Promise.all(Array.from({ length: threads }, (_, i) => new Promise((ok, fail) => {
      new Worker(new URL(import.meta.url), { workerData: { url, kind, connections: connections / threads, salt: `${Date.now()}-${i}` } }).on("message", ok).on("error", fail);
    })));
    const took = parts.flatMap((p) => p.took).sort((a, b) => a - b);
    const at = (q) => took[Math.floor((took.length - 1) * q)].toFixed(2);
    const rate = parts.reduce((n, p) => n + (p.took.length / p.ms) * 1000, 0);
    console.log(`${kind.padEnd(10)} ${String(connections).padStart(3)} connections  ${String(Math.round(rate)).padStart(6)}/s   p50 ${at(0.5)} ms   p99 ${at(0.99)} ms   ${Math.round(((usedMs(pid) - before) * 1000) / took.length)} µs`);
  };
  const all = async (url) => {
    const bump = () => fetch(`${url}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"path":"db:bump","args":{"name":"other"},"format":"json"}' }).then((r) => r.text());
    await fetch(`${url}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"path":"db:bump","args":{"name":"load"},"format":"json"}' }).then((r) => r.text());
    await measure(url, "same", CONNECTIONS); // To warm up.
    console.log("---");
    for (const connections of [1, CONNECTIONS]) for (const kind of ["same", "different", "counter"]) {
      const timer = kind === "counter" ? setInterval(bump, 50) : undefined;
      await measure(url, kind, connections);
      clearInterval(timer);
    }
  };
  // Commits go to one node and to the other. Meanwhile many ask both the same question.
  const fresh = async (urls) => {
    const call = async (url, kind, path, name) => {
      const r = await (await fetch(`${url}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, args: { name }, format: "json" }) })).json();
      if (r.status !== "success") throw new Error(JSON.stringify(r));
      return r.value;
    };
    const until = performance.now() + 10_000, late = {};
    let commits = 0, answers = 0;
    await Promise.all(Array.from({ length: 4 }, async (_, lane) => {
      const name = `fresh ${lane}`;
      let least = 0;
      const readers = Array.from({ length: 6 }, async (_, i) => {
        while (performance.now() < until) {
          const from = least, got = await call(urls[i % 2], "query", "db:counter", name);
          answers++;
          if ((got ?? 0) < from) late[from - got] = (late[from - got] ?? 0) + 1;
        }
      });
      for (let i = lane; performance.now() < until; i++, commits++) least = await call(urls[i % 2], "mutation", "db:bump", name);
      await Promise.all(readers);
    }));
    const n = Object.values(late).reduce((a, b) => a + b, 0);
    console.log(`${n ? "BAD" : "ok "} ${answers} answers during ${commits} commits, ${n} missed one`, late);
    if (n || answers < 1000 || commits < 50) process.exitCode = 1;
  };
  const given = process.argv.indexOf("--url");
  if (given > 0) await all(process.argv[given + 1]);
  else {
    const { ROOT, startOracle, waitFor } = await import("./targets.mjs");
    const { startOpencvx } = await import("./opencvx.mjs");
    const { freePorts } = await import("./proxy.mjs");
    const [port, sitePort] = await freePorts(2);
    const target = await (process.argv.includes("--reference") ? startOracle : startOpencvx)({ port, sitePort, log: `query-load-${process.pid}` });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "query-load-"));
    try {
      fs.cpSync(path.join(ROOT, "apps/main"), dir, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.endsWith(".env.local") });
      fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
      const env = { ...process.env, CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: target.adminKey, CI: "1" };
      const code = await new Promise((ok) => spawn(path.join(ROOT, "node_modules/.bin/convex"), ["deploy", "--typecheck", "disable", "-y"], { cwd: dir, stdio: "ignore", env }).on("close", ok));
      if (code !== 0) throw new Error(`the push failed with ${code}`);
      if (process.argv.includes("--fresh")) {
        const [port2, sitePort2] = await freePorts(2);
        const db = `${process.env.OPENCVX_PG ?? "postgres://opencvx@127.0.0.1:54329"}/opencvx_conf_${process.pid}_${port}?sslmode=disable`;
        const node = spawn(process.env.OPENCVX_BIN ?? path.join(ROOT, "../bin/opencvx"), ["serve", "--db", db, "--port", `${port2}`, "--site-port", `${sitePort2}`, "--deployment", "conformance"], { stdio: "ignore" });
        try {
          await waitFor(`http://127.0.0.1:${port2}/version`, 20000, () => node.exitCode);
          await fresh([target.url, `http://127.0.0.1:${port2}`]);
        } finally { node.kill(); }
      } else await all(target.url);
    } finally {
      await target.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

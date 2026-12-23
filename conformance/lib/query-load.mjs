// How fast are trivial queries over HTTP? Under a minute for one backend.
//
//   node lib/query-load.mjs             blod
//   node lib/query-load.mjs --reference the official backend, for comparison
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
  const given = process.argv.indexOf("--url");
  if (given > 0) await all(process.argv[given + 1]);
  else {
    const { ROOT, startOracle } = await import("./targets.mjs");
    const { startBlod } = await import("./blod.mjs");
    const { freePorts } = await import("./proxy.mjs");
    const [port, sitePort] = await freePorts(2);
    const target = await (process.argv.includes("--reference") ? startOracle : startBlod)({ port, sitePort, log: `query-load-${process.pid}` });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "query-load-"));
    try {
      fs.cpSync(path.join(ROOT, "apps/main"), dir, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.endsWith(".env.local") });
      fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
      const env = { ...process.env, CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: target.adminKey, CI: "1" };
      const code = await new Promise((ok) => spawn(path.join(ROOT, "node_modules/.bin/convex"), ["deploy", "--typecheck", "disable", "-y"], { cwd: dir, stdio: "ignore", env }).on("close", ok));
      if (code !== 0) throw new Error(`the push failed with ${code}`);
      await all(target.url);
    } finally {
      await target.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

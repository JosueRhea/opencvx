// node run.mjs                       both backends, compare, print the report
// node run.mjs --only crud,queries   some scenarios
// node run.mjs --self                the reference against itself: proves the harness is stable
// node run.mjs --sabotage            the reference against itself with answers falsified on the way:
//                                    proves that wrong answers are reported
// node run.mjs --coverage            also list every part of the reference's surface not exercised
// node run.mjs --coverage --owner W  only the items work package W owns
// node run.mjs --app DIR             another app directory
// node run.mjs --jobs N              N pairs of backends share the scenarios (default 4); the split is
//                                    always the same for the same list and N
// node run.mjs --once                does not run again what differs
// node run.mjs --out DIR             where the transcripts go; concurrent runs need their own
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConvexHttpClient } from "convex/browser";
import { ROOT, startOracle } from "./lib/targets.mjs";
import { recordingProxy, freePorts } from "./lib/proxy.mjs";
import { makeNormalizer, diff } from "./lib/normalize.mjs";
import { coverage, ownerOf } from "./lib/coverage.mjs";
import { scenarios } from "./scenarios/index.mjs";

const flag = (n) => process.argv.includes(`--${n}`);
const opt = (n) => (flag(n) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : undefined);
const only = opt("only")?.split(",");
const inspect = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x instanceof ArrayBuffer ? `bytes:${Buffer.from(x).toString("hex")}` : Object.is(x, -0) ? "-0" : typeof x === "number" && !Number.isFinite(x) ? String(x) : x));

async function echoServer() {
  const s = http.createServer(async (req, res) => {
    req.on("error", () => {}); // a client that hangs up halfway
    const u = new URL(req.url, "http://x");
    let body = "";
    try { for await (const c of req) body += c; } catch { return; }
    if (u.pathname === "/json") return res.setHeader("content-type", "application/json").end('{"ok":true}');
    if (u.pathname === "/echo") return res.end(JSON.stringify({ method: req.method, body, x: req.headers["x-test"] }));
    if (u.pathname === "/redirect") return res.writeHead(302, { location: "/json" }).end();
    if (u.pathname === "/slow") return setTimeout(() => res.end("slow"), 300);
    res.writeHead(404).end("missing");
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${s.address().port}`, stop: () => (s.close(), s.closeAllConnections()) };
}

// The CLI writes into the app directory, so each backend gets its own copy.
function stage(app) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "conf-app-"));
  fs.cpSync(app, dir, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.endsWith(".env.local") });
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
  return dir;
}

function cli(dir, target, args, ms = 60000) {
  return new Promise((resolve) => {
    const env = { ...process.env, CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: target.adminKey, NO_COLOR: "1", CI: "1", FORCE_COLOR: "0" };
    delete env.CONVEX_DEPLOYMENT;
    const p = spawn(path.join(ROOT, "node_modules/.bin/convex"), args, { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const timer = setTimeout(() => p.kill("SIGKILL"), ms);
    p.on("close", (code) => (clearTimeout(timer), resolve({ code, out, err })));
  });
}
const cleanCli = (s, dir) => s.replaceAll(dir, "<app>").replaceAll(fs.realpathSync(dir), "<app>").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").replace(/\d+(\.\d+)?m?s\b/g, "<dur>").replace(/\d{1,2}:\d{2}:\d{2}( [AP]M)?/g, "<clock>").replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏].*\n?/g, "").split("\n").map((l) => l.trimEnd()).filter((l) => l && !/^[-✔] (Imported|Importing)( "|$)/.test(l) && !/Backfilling index|^Retrying request \(attempt/.test(l)); // progress frames depend on timing

async function runAll(list, start, echo, [port, sitePort, proxyPort], log, tamper) {
  log = `${log}-${process.pid}-${port}`; // several runs may share this checkout
  const direct = await start({ port, sitePort, log });
  const seen = new Set();
  const proxy = await recordingProxy(direct.url, proxyPort, seen, tamper);
  const target = { ...direct, directUrl: direct.url, url: proxy.url };
  const dir = stage(path.resolve(opt("app") ?? path.join(ROOT, "apps/main")));
  const out = {};
  const timing = {};
  try {
    const push = await cli(dir, target, ["deploy", "--typecheck", "disable", "-y"]);
    const norm0 = makeNormalizer(target);
    out.push = [["deploy", norm0({ code: push.code, err: cleanCli(push.err, dir), out: cleanCli(push.out, dir) })]];
    if (push.code !== 0) return { out, seen, target: direct.name, failed: push.err.slice(-3000) };
    for (const [name, fn] of list) {
      const norm = makeNormalizer(target);
      const lines = [];
      const client = new ConvexHttpClient(target.url, { logger: false });
      // Scenarios run side by side and share the reference's limit on bytes written in a second. A
      // refused mutation did nothing, so it is safe to send it again.
      const mutate = client.mutation.bind(client);
      client.mutation = async (...args) => { for (let i = 0; ; i++) try { return await mutate(...args); } catch (e) { if (i === 20 || !String(e?.message).includes('"TooManyWrites"')) throw e; await new Promise((r) => setTimeout(r, 500)); } };
      const t0 = Date.now();
      const t = {
        target, echo: echo.url, http: client, show: inspect,
        rec: (label, value) => {
          const n = lines.filter(([l]) => l === label || l.startsWith(label + " #")).length;
          lines.push([n ? `${label} #${n + 1}` : label, norm(value)]);
        },
        fetch: (p, init) => fetch(target.url + p, init),
        async try(label, f) {
          try {
            const v = await f();
            t.rec(label, { ok: v });
            return v;
          } catch (e) {
            t.rec(label, { error: { name: e?.name, message: e?.message, data: e?.data } });
          }
        },
        async cli(label, args) {
          const r = await cli(dir, target, args);
          t.rec(label, { code: r.code, out: cleanCli(r.out, dir), err: cleanCli(r.err, dir) });
        },
        tmp: (n) => path.join(dir, n),
        write: (p, s) => fs.writeFileSync(p, s),
        zipList: (p) => { const b = fs.readFileSync(p); const names = []; for (let i = 0; (i = b.indexOf("PK\x01\x02", i, "latin1")) >= 0; i += 4) names.push(b.toString("utf8", i + 46, i + 46 + b.readUInt16LE(i + 28))); return names.sort(); },
      };
      // Whoever waits for a server that is gone, killed for want of memory for example, would wait for ever.
      let watch;
      const over = new Promise((_, no) => (watch = setInterval(() => { if (target.status()) no(new Error("the backend died")); else if (Date.now() - t0 > 300_000) no(new Error("took more than five minutes")); }, 500)));
      try {
        await Promise.race([fn(t), over]);
      } catch (e) {
        lines.push(["scenario aborted", String(e?.message ?? e).slice(0, 400)]);
      } finally { clearInterval(watch); }
      if (target.status()) lines.push(["backend died", target.status()]);
      out[name] = lines;
      timing[name] = Date.now() - t0;
    }
    return { out, seen, timing, target: direct.name };
  } finally {
    proxy.stop();
    await direct.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const echo = await echoServer();
const twin = flag("self") || flag("sabotage");
const candidate = twin ? startOracle : (await import("./lib/opencvx.mjs")).startOpencvx;
// Four small lies: a number, an error text, a document order and a boolean.
const lies = (s) => s.replace(/"value":1(?=[,}])/g, '"value":2').replace(/nonexistent/g, "missing").replace(/"value":\["([^"]+)","([^"]+)"/g, '"value":["$2","$1"').replace(/"value":true/g, '"value":false');
// Each pair of backends takes a share. Shares are balanced by how long the scenarios took when
// timing.json was written, and otherwise do not depend on the machine.
const timed = JSON.parse(fs.readFileSync(path.join(ROOT, "timing.json"), "utf8"));
const all = Object.entries(scenarios).filter(([n]) => !only || only.includes(n));
const jobs = Math.max(1, Math.min(+(opt("jobs") ?? 4), all.length));
const cost = ([n]) => timed[n] ?? 1000;
const shares = Array.from({ length: jobs }, () => []);
for (const s of [...all].sort((x, y) => cost(y) - cost(x) || x[0].localeCompare(y[0]))) shares.reduce((m, x) => (x.reduce((n, y) => n + cost(y), 0) < m.reduce((n, y) => n + cost(y), 0) ? x : m)).push(s);
for (const s of shares) s.sort((x, y) => all.indexOf(x) - all.indexOf(y));
const join = (rs) => ({ out: Object.assign({}, ...rs.map((r) => r.out)), timing: Object.assign({}, ...rs.map((r) => r.timing)), seen: new Set(rs.flatMap((r) => [...r.seen])), failed: rs.map((r) => r.failed).find(Boolean) });
const ports = await freePorts(6 * jobs);
const pairs = await Promise.all(shares.map((s, i) => Promise.all([runAll(s, startOracle, echo, ports.slice(6 * i, 6 * i + 3), "reference"), runAll(s, candidate, echo, ports.slice(6 * i + 3, 6 * i + 6), "candidate", flag("sabotage") ? lies : undefined)])));
const [a, b] = [join(pairs.map((p) => p[0])), join(pairs.map((p) => p[1]))];
a.out = Object.fromEntries(["push", ...all.map(([n]) => n)].filter((n) => a.out[n]).map((n) => [n, a.out[n]]));
// Side by side on a busy machine the reference meets its own limits, and what one scenario leaves behind
// can hinder the next. So what differs runs once more on backends of its own. A real difference stays,
// and one that came only once is still told: it may be a race of ours.
const apart = (name) => {
  const want = new Map(a.out[name]), got = new Map(b.out[name] ?? []);
  return [...new Set([...want.keys(), ...got.keys()])].filter((l) => !want.has(l) || !got.has(l) || diff(want.get(l), got.get(l)).length);
};
const odd = all.filter(([n]) => a.out[n] && apart(n).length);
if (odd.length && odd.length <= 12 && !flag("once") && !flag("sabotage") && !a.failed && !b.failed && all.length > 1) {
  const p = await freePorts(6);
  const first = Object.fromEntries(odd.map(([n]) => [n, apart(n)]));
  const again = await Promise.all([runAll(odd, startOracle, echo, p.slice(0, 3), "reference"), runAll(odd, candidate, echo, p.slice(3, 6), "candidate")]);
  fs.mkdirSync(path.resolve(opt("out") ?? path.join(ROOT, ".out")), { recursive: true });
  fs.writeFileSync(path.join(path.resolve(opt("out") ?? path.join(ROOT, ".out")), "first.json"), JSON.stringify(Object.fromEntries(odd.map(([n]) => [n, { reference: a.out[n], candidate: b.out[n] }])), null, 1));
  for (const [n] of odd) { a.out[n] = again[0].out[n]; b.out[n] = again[1].out[n]; }
  for (const [n] of odd) if (!apart(n).length) console.log(`ONCE  ${n}: differed the first time only: ${first[n].slice(0, 4).join("; ")}`);
}
echo.stop();
const outDir = path.resolve(opt("out") ?? path.join(ROOT, ".out"));
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "reference.json"), JSON.stringify(a.out, null, 1));
fs.writeFileSync(path.join(outDir, "candidate.json"), JSON.stringify(b.out, null, 1));
fs.writeFileSync(path.join(outDir, "timing.json"), JSON.stringify(a.timing, null, 1));
const cov = coverage(a.seen);
fs.writeFileSync(path.join(outDir, "coverage.json"), JSON.stringify(cov, null, 1));

// A reference that failed to run proves nothing about the candidate.
const broken = Object.entries(a.out).flatMap(([n, ls]) => ls.filter(([l]) => l === "scenario aborted" || l === "backend died").map(([l, v]) => `${n}: ${l}: ${v}`));
if (a.failed) broken.push("push failed: " + a.failed);
if (broken.length) {
  console.log("The reference itself failed, so nothing was compared:\n" + broken.join("\n"));
  process.exit(2);
}
if (b.failed) console.log("candidate push failed:\n" + b.failed);
let same = 0, total = 0;
const verbose = flag("v") || only;
for (const name of Object.keys(a.out)) {
  const want = new Map(a.out[name]);
  const got = new Map(b.out[name] ?? []);
  const bad = [];
  for (const label of new Set([...want.keys(), ...got.keys()])) {
    total++;
    const d = !got.has(label) ? [{ at: "", oracle: want.get(label), got: "(missing)" }] : !want.has(label) ? [{ at: "", oracle: "(missing)", got: got.get(label) }] : diff(want.get(label), got.get(label));
    if (d.length === 0) same++;
    else bad.push([label, d]);
  }
  const n = new Set([...want.keys(), ...got.keys()]).size;
  console.log(`${bad.length ? "DIFF" : "same"}  ${name.padEnd(18)} ${n - bad.length}/${n}  ${a.timing?.[name] ?? 0} ms / ${b.timing?.[name] ?? 0} ms`);
  for (const [label, d] of bad.slice(0, verbose ? 100 : 4)) {
    console.log(`      ${label}`);
    for (const x of d.slice(0, 3)) console.log(`        ${x.at}\n          reference ${inspect(x.oracle)?.slice(0, 400)}\n          candidate ${inspect(x.got)?.slice(0, 400)}`);
  }
}
console.log(`\n${same}/${total} checks identical to the reference`);
console.log("Reference surface exercised: " + Object.entries(cov).map(([k, c]) => `${k} ${c.hit.length}/${c.all}`).join(", "));
const tally = {};
for (const [k, c] of Object.entries(cov)) for (const [list, i] of [[c.hit, 0], [c.missing, 1]]) for (const x of list) (tally[ownerOf(`${k} ${x}`)] ??= [0, 0, []])[i]++, i && tally[ownerOf(`${k} ${x}`)][2].push(`${k} ${x}`);
if (flag("coverage")) for (const [o, [hit, miss, left]] of Object.entries(tally).filter(([o]) => !opt("owner") || o === opt("owner"))) console.log(`  ${o}: ${hit}/${hit + miss}` + left.map((x) => `\n    not exercised: ${x}`).join(""));
process.exit(same === total ? 0 : 1);

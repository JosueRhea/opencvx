// `node --test node-executor/test.mjs`: the keeper without blod. What an action can do inside its process is
// compared with the official backend in conformance/scenarios/node.mjs; this is about the walls around it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "keeper-"));
// As blod makes it: the users that deployments become may pass, not look.
fs.chmodSync(base, 0o711);
const here = import.meta.dirname;
let keeper, line = "", last = 0;
const tasks = new Map();

const start = (more = {}) => {
  const root = path.join(base, `${process.pid}-${++last}`);
  fs.mkdirSync(root, { mode: 0o700 });
  for (const f of ["keeper.mjs", "worker.mjs"]) fs.copyFileSync(path.join(here, f), path.join(root, f));
  const p = spawn(process.execPath, [path.join(root, "keeper.mjs"), JSON.stringify({ root, port: 1, open: false, ...more })], { stdio: ["ignore", "inherit", "inherit", "pipe"], env: { ...process.env, SECRET: "of the server" } });
  p.stdio[3].on("data", (b) => {
    line += b;
    for (let at; (at = line.indexOf("\n")) >= 0; line = line.slice(at + 1)) {
      const space = line.indexOf(" ");
      tasks.get(+line.slice(0, space))?.(JSON.parse(line.slice(space + 1, at)));
    }
  });
  return Object.assign(p, { root });
};
const code = (body) => `const f = { isAction: true, isPublic: true, invokeAction: async (id, args) => JSON.stringify((await (async () => { ${body} })()) ?? null) };\nexport default f;`;
const hash = (s) => Buffer.from(s).toString("hex").slice(-40);
// Runs `body` as an action of deployment `dep`.
const run = (body, { dep = 1, timeout = 10, memory = 512, env = {}, packages = "", archive, ...more } = {}) => new Promise((ok) => {
  const id = ++last, logs = [];
  const send = (m) => keeper.stdio[3].write(`${id} ${JSON.stringify(m)}\n`);
  tasks.set(id, (m) => {
    if (m.t === "log") logs.push(`[${m.level}] ${m.text}`);
    else if (m.t === "need") send(m.what === "code" ? { op: "bundle", modules: [{ path: "a.js", source: code(body), map: "" }] } : { op: "packages", archive });
    else ok({ ...m, logs });
  });
  send({ op: "run", dep, bundle: hash(body), packages, memory, env, timeout, request: { path: "a.js", name: "default", args: "[]", id: `r${id}`, url: "http://127.0.0.1:1", headers: {}, identity: null, meta: {} }, ...more });
});
const value = async (...a) => { const r = await run(...a); assert.ok("ok" in r, JSON.stringify(r)); return JSON.parse(r.ok); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

before(() => { keeper = start(); });
after(() => { keeper.stdio[3].destroy(); fs.rmSync(base, { recursive: true, force: true }); });

test("runs, prints, and keeps its process for the same code", async () => {
  const body = 'console.log("x", 1); return [globalThis.mine ??= Math.random(), process.env.A, process.env.SECRET ?? null];';
  const a = await run(body, { env: { A: "1" } });
  assert.deepEqual(a.logs, ["[LOG] 'x' 1"]);
  const [mine, own, secret] = JSON.parse(a.ok);
  assert.deepEqual([own, secret], ["1", null]);
  assert.equal((await value(body, { env: { A: "1" } }))[0], mine);
  assert.notEqual((await value(body, { env: { A: "2" } }))[0], mine);
  assert.notEqual((await value(body, { dep: 2, env: { A: "1" } }))[0], mine);
});

test("deployments cannot see each other", { skip: process.platform !== "darwin" && !process.env.WALLS }, async () => {
  const first = 'const fs = await import("node:fs"), os = await import("node:os"); const f = os.tmpdir() + "/secret"; fs.writeFileSync(f, "s"); try { fs.writeFileSync("/tmp/keeper-shared", "s"); } catch {} return [process.pid, f, globalThis.mine ??= Math.random()];';
  const [pid, file, mine] = await value(first, { dep: 1 });
  const tried = await value(`const fs = await import("node:fs"); const out = [];
    const t = (f) => { try { f(); out.push("could"); } catch (e) { out.push(e.code); } };
    t(() => fs.readFileSync(${JSON.stringify(file)}));
    t(() => fs.readdirSync(${JSON.stringify(keeper.root)} + "/1/code"));
    t(() => fs.readFileSync("/tmp/keeper-shared"));
    if (process.platform === "darwin") t(() => fs.writeFileSync("/tmp/keeper-test", "x"));
    t(() => fs.appendFileSync(${JSON.stringify(path.join(keeper.root, "worker.mjs"))}, "x"));
    // Inside \`bwrap\` both have the same number, each for itself.
    if (process.pid !== ${pid}) t(() => process.kill(${pid}, 9)); t(() => process.kill(${keeper.pid}, 9)); return out;`, { dep: 2 });
  assert.ok(!tried.includes("could"), String(tried));
  assert.ok(alive(keeper.pid));
  assert.equal((await value(first, { dep: 1 }))[2], mine);
});

test("servers of this machine are out of reach", { skip: process.platform !== "darwin" }, async () => {
  const s = http.createServer((_, r) => r.end("here"));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  assert.equal(await value(`try { return await (await fetch("http://127.0.0.1:${s.address().port}/")).text(); } catch { return "refused"; }`), "refused");
  s.close();
});

test("an action that never ends is stopped", async () => {
  assert.match((await run("await new Promise(() => {});", { timeout: 1 })).err.text, /^Action `default` execution timed out \(maximum duration 1s\)$/);
});

test("one that keeps the processor is killed with everything it started", { timeout: 20000 }, async () => {
  const file = '(await import("node:os")).tmpdir() + "/pid"';
  const r = run(`const { spawn } = await import("node:child_process"); console.log(process.pid, spawn("/bin/sleep", ["100"]).pid); for (;;);`, { timeout: 1 });
  const { err, logs } = await r;
  assert.match(err.text, /unexpectedly timed out/);
  await sleep(300);
  if (process.platform === "darwin") for (const pid of logs[0].match(/\d+/g)) assert.ok(!alive(+pid));
});

test("a process that leaves the group is found", { timeout: 20000 }, async () => {
  // By its command, because inside `bwrap` it has another number.
  const states = (mark) => process.platform === "linux"
    ? fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p)).flatMap((p) => { try { return fs.readFileSync(`/proc/${p}/cmdline`, "latin1").startsWith(`/bin/sh\0-c\0: ${mark};`) ? [fs.readFileSync(`/proc/${p}/stat`, "latin1").split(") ")[1][0]] : []; } catch { return []; } })
    : execFileSync("ps", ["-A", "-o", "state=,command="]).toString().split("\n").filter((l) => l.includes(`/bin/sh -c : ${mark};`)).map((l) => l[0]);
  const start = (mark) => `(await import("node:child_process")).spawn("/bin/sh", ["-c", ": ${mark}; while :; do :; done"], { detached: true, stdio: "ignore" });`;
  await value(`${start("idle")} return 1;`);
  await sleep(2500);
  assert.deepEqual(states("idle"), ["T"]);
  const r = run(`${start("ends")} await new Promise((r) => setTimeout(r, 2500)); process.exit(0);`);
  await sleep(1500);
  assert.equal(states("ends").length, 1);
  assert.ok((await r).err);
  await sleep(500);
  assert.deepEqual(states("ends"), []);
});

test("memory has an end", { timeout: 30000 }, async () => {
  assert.match((await run("const a = []; for (;;) { a.push(Buffer.alloc(1 << 24, 1)); await new Promise((r) => setTimeout(r, 2)); }")).err.text, /out of memory|ended/);
  assert.match((await run("const a = []; for (;;) a.push({ x: a.length });")).err.text, /out of memory|ended/);
  assert.equal(await value("return 1;"), 1);
});

test("what an action leaves behind does not work on", async () => {
  const body = 'const n = (globalThis.n ??= { x: 0 }); const was = n.x; setInterval(() => n.x++, 5); return was;';
  await value(body);
  await sleep(500);
  assert.ok((await value(body)) < 20);
});

test("many at once share what there is", { timeout: 60000 }, async () => {
  const rs = await Promise.all(Array.from({ length: 80 }, () => run("await new Promise((r) => setTimeout(r, 50)); return 1;", { dep: 3 })));
  assert.ok(rs.every((r) => r.ok === "1" || r.t === "busy"));
  assert.ok(rs.filter((r) => r.ok).length >= 16);
});

test("a deployment that lies about its messages only hurts itself", async () => {
  const r = await run('const fs = await import("node:fs"); fs.writeSync(3, "nonsense\\n{}\\n1 {\\"t\\":\\"done\\",\\"ok\\":\\"1\\"}\\n"); return 5;', { dep: 4 });
  assert.equal(r.ok, "5");
});

test("nothing is left when blod dies", async () => {
  const mine = keeper;
  keeper = start();
  const pid = await value("return process.pid;");
  const { root } = keeper;
  keeper.stdio[3].destroy();
  await sleep(500);
  assert.ok(!alive(pid) && !fs.existsSync(root));
  keeper = mine;
});

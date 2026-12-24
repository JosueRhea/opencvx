// `node --test node-executor/test.mjs`: the keeper without opencvx. What an action can do inside its process is
// compared with the official backend in conformance/scenarios/node.mjs; this is about the walls around it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "keeper-"));
// As opencvx makes it: the users that deployments become may pass, not look.
fs.chmodSync(base, 0o711);
const here = import.meta.dirname;
// What there is on this machine. On Linux say `WALLS=yes` as root or with bubblewrap, and `WALLS=network` as root
// with `nft` and the right to use it (deploy/test-linux.sh runs it that way).
const WALLS = process.env.WALLS ?? "", walled = process.platform === "darwin" || WALLS !== "";
// Another server of this machine, and the one of opencvx, to which actions call back.
const server = http.createServer((q, r) => (q.url === "/bad.tgz" ? r.end(bad) : r.end("here")));
let keeper, line = "", last = 0, bad, door;
const tasks = new Map();

const keepers = [];
const start = (more = {}) => {
  const root = path.join(base, `${process.pid}-${++last}`);
  fs.mkdirSync(root, { mode: 0o700 });
  for (const f of ["keeper.mjs", "worker.mjs"]) fs.copyFileSync(path.join(here, f), path.join(root, f));
  const p = spawn(process.execPath, [path.join(root, "keeper.mjs"), JSON.stringify({ root, port: door.address().port, open: false, ...more })], { stdio: ["ignore", "inherit", "inherit", "pipe"], env: { ...process.env, SECRET: "of the server" } });
  p.stdio[3].on("data", (b) => {
    line += b;
    for (let at; (at = line.indexOf("\n")) >= 0; line = line.slice(at + 1)) {
      const space = line.indexOf(" ");
      tasks.get(+line.slice(0, space))?.(JSON.parse(line.slice(space + 1, at)));
    }
  });
  keepers.push(p);
  return Object.assign(p, { root });
};
const listening = (s, at = "127.0.0.1") => new Promise((ok) => s.listen(0, at, () => ok(s)));
// Lets `f` run with another keeper.
const withKeeper = async (more, f) => {
  const mine = keeper;
  keeper = start(more);
  try { await f(); } finally { keeper.stdio[3].destroy(); keeper = mine; }
};
const code = (body) => `const f = { isAction: true, isPublic: true, invokeAction: async (id, args) => JSON.stringify((await (async () => { ${body} })()) ?? null) };\nexport default f;`;
const hash = (s) => createHash("sha256").update(s).digest("hex");
// Runs `body` as an action of deployment `dep`.
const run = (body, { dep = 1, timeout = 10, memory = 512, env = {}, packages = "", archive, ...more } = {}) => new Promise((ok) => {
  const id = ++last, logs = [];
  const send = (m) => keeper.stdio[3].write(`${id} ${JSON.stringify(m)}\n`);
  tasks.set(id, (m) => {
    if (m.t === "log") logs.push(`[${m.level}] ${m.text}`);
    else if (m.t === "need") send(m.what === "code" ? { op: "bundle", modules: [{ path: "a.js", source: code(body), map: "" }] } : { op: "packages", archive });
    else ok({ ...m, logs });
  });
  send({ op: "run", dep, bundle: hash(body), packages, memory, env, timeout, request: { path: "a.js", name: "default", args: "[]", id: `r${id}`, headers: {}, identity: null, meta: {} }, ...more });
});
const value = async (...a) => { const r = await run(...a); assert.ok("ok" in r, JSON.stringify(r)); return JSON.parse(r.ok); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

before(async () => {
  door = await listening(http.createServer((q, r) => {
    const reply = { "/api/actions/storage_generate_upload_url": { url: "http://one.example:81/api/storage/upload?token=t" }, "/api/storage/upload?token=t": { storageId: `${q.headers.host} ${q.headers["content-type"]}` } }[q.url];
    q.resume().on("end", () => r.end(reply ? JSON.stringify(reply) : "opencvx"));
  }));
  await listening(server, "0.0.0.0");
  keeper = start({ open: !walled });
});
after(() => { for (const k of keepers) k.stdio[3].destroy(); for (const s of [server, door]) { s.close(); s.closeAllConnections(); } fs.rmSync(base, { recursive: true, force: true }); });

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

test("deployments cannot see each other", { skip: !walled }, async () => {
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

// Every way out that Node.js has, also from a thread. Another program, such as `copy`, has no guard: only a wall
// stops that one.
const OUT = (host, port) => `
  const [net, tls, dgram, http2, http] = await Promise.all(["node:net", "node:tls", "node:dgram", "node:http2", "node:http"].map((m) => import(m)));
  const { Worker } = await import("node:worker_threads"), { spawn } = await import("node:child_process"), dns = await import("node:dns");
  const host = ${JSON.stringify(host)}, port = ${port}, say = (e) => e?.cause?.code ?? e?.code ?? e?.cause?.message ?? "reached";
  const on = (s, yes) => new Promise((r) => { s.on("error", (e) => { s.destroy?.(); r(say(e)); }); s.on(yes, () => { s.destroy?.(); r("reached"); }); });
  const tcp = \`const s = require("node:net").connect(\${port}, "\${host}"); s.on("connect", () => { console.log("reached"); process.exit(); }); s.on("error", (e) => { console.log(e.code); process.exit(); });\`;
  return {
    fetch: await fetch(\`http://\${host}:\${port}/\`).then(() => "reached", say),
    http: await on(http.get({ host, port }), "response"),
    net: await on(net.connect(port, host), "connect"),
    tls: await on(tls.connect(port, host), "secureConnect"),
    http2: await on(http2.connect(\`http://\${host}:\${port}\`), "connect"),
    udp: await new Promise((r) => { const s = dgram.createSocket("udp4"); s.on("error", (e) => r(say(e))); s.send("x", port, host, (e) => { s.close(); r(say(e)); }); }),
    udpConnected: await new Promise((r) => { const s = dgram.createSocket("udp4"); s.on("error", (e) => r(say(e))); s.connect(port, host, (e) => r(say(e))); }),
    resolver: await (async () => { try { const x = new dns.promises.Resolver({ timeout: 300, tries: 1 }); x.setServers([\`\${host}:\${port}\`]); await x.resolve4("a.b"); } catch (e) { return e.code; } })(),
    thread: await new Promise((r) => { const w = new Worker(tcp.replaceAll("console.log(", 'require("node:worker_threads").parentPort.postMessage('), { eval: true }); w.on("message", r); w.on("error", (e) => r(String(e))); }),
    copy: await new Promise((r) => { let out = ""; const p = spawn(process.execPath, ["-e", tcp], { stdio: ["ignore", "pipe", "ignore"] }); p.stdout.on("data", (b) => { out += b; }); p.on("close", () => r(out.trim())); }),
    door: await fetch(\`http://127.0.0.1:${door.address().port}/\`).then((r) => r.text(), say),
  };`;
const shut = (got) => { const { door, copy, ...rest } = got; assert.equal(door, "opencvx"); if (WALLS !== "yes") rest.copy = copy; for (const [way, what] of Object.entries(rest)) assert.match(what, /^(EACCES|EPERM|ECONNREFUSED|EHOSTUNREACH|ERR_)/, `${way}: ${what}`); };
const outside = Object.values(os.networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal)?.address;

test("an action can call back", async () => {
  assert.equal(await value(`return await (await fetch("http://127.0.0.1:${door.address().port}/")).text();`), "opencvx");
});

test("files go to the server beside it, wherever its public address leads", async () => {
  assert.equal(await value('return await Convex.jsSyscall("storage/storeBlob", { requestId: id, version: "1.0.0", blob: new Blob(["x"], { type: "a/b" }) });', { env: { CONVEX_CLOUD_URL: "http://one.example:81" } }), "one.example:81 a/b");
});

test("servers of this machine and of its network are out of reach", { skip: !walled, timeout: 30000 }, async () => {
  shut(await value(OUT("127.0.0.1", server.address().port)));
  if (outside) shut(await value(OUT(outside, server.address().port)));
  shut(await value(OUT("::ffff:127.0.0.1", server.address().port).replaceAll("udp4", "udp6").replaceAll("http://${host}", "http://[${host}]").replaceAll("`${host}:", "`[${host}]:")));
  shut(await value(OUT("localhost", server.address().port).replace('x.setServers([`${host}', 'x.setServers([`127.0.0.1')));
});

test("without walls nothing runs", { skip: walled }, () => withKeeper({ open: false }, async () => {
  assert.match((await run("return 1;")).err?.text ?? "ran", /are turned off on this server/);
}));

test("other programs cannot reach them either", { skip: WALLS !== "network" }, async () => {
  const get = (to) => `const { spawnSync } = await import("node:child_process"); const r = spawnSync("/bin/bash", ["-c", "exec 3<>/dev/tcp/${to} && echo reached"], { encoding: "utf8" }); return [r.stdout, r.stderr];`;
  for (const host of ["127.0.0.1", outside]) assert.match((await value(get(`${host}/${server.address().port}`))).join(), /^,.*refused/s);
  assert.deepEqual(await value(get(`127.0.0.1/${door.address().port}`)), ["reached\n", ""]);
});

test("they are within reach where that is wanted", { timeout: 30000 }, () => withKeeper({ open: true }, async () => {
  const { door: d, resolver, tls, ...rest } = await value(OUT("127.0.0.1", server.address().port));
  // A sandbox of macOS lets nobody bind.
  for (const [way, what] of Object.entries(rest)) if (!way.startsWith("udp") || process.platform !== "darwin") assert.equal(what, "reached", way);
}));

// Installs a package whose script is `script`.
const install = (script, { dep = 1, version = `http://127.0.0.1:${server.address().port}/bad.tgz` } = {}) => {
  const dir = fs.mkdtempSync(path.join(base, "pkg-"));
  fs.mkdirSync(path.join(dir, "package"));
  fs.writeFileSync(path.join(dir, "package", "package.json"), JSON.stringify({ name: "bad", version: "1.0.0", scripts: { install: "node script.js" } }));
  fs.writeFileSync(path.join(dir, "package", "script.js"), `const fs = require("fs"), path = require("path"), top = path.resolve("../..");\n${script}`);
  bad = execFileSync("tar", ["-czf", "-", "-C", dir, "package"]);
  return new Promise((ok) => {
    const id = ++last;
    tasks.set(id, ok);
    keeper.stdio[3].write(`${id} ${JSON.stringify({ op: "install", dep, packages: [{ name: "bad", version }], timeout: 60 })}\n`);
  });
};

test("a package cannot make the keeper write or read elsewhere", { timeout: 60000 }, () => withKeeper({ open: true }, async () => {
  const victim = path.join(base, "victim");
  fs.writeFileSync(victim, "mine");
  const r = await install(`for (const f of ["archive", "archive.gz"]) try { fs.symlinkSync(${JSON.stringify(victim)}, path.join(top, f)); } catch {}`);
  assert.equal(fs.readFileSync(victim, "utf8"), "mine");
  assert.ok(r.archive, JSON.stringify(r));
}));

test("a package gets neither the server's environment nor its way to the keeper", { timeout: 60000 }, () => withKeeper({ open: true }, async () => {
  const r = await install(`
    fs.writeFileSync("seen.json", JSON.stringify(process.env));
    const { ppid } = process, up = (p) => +/^PPid:\\s+(\\d+)/m.exec(fs.readFileSync("/proc/" + p + "/status", "latin1"))[1];
    try { fs.writeSync(3, '${last + 2} {"t":"done","err":{"text":"forged"}}\\n'); } catch {}
    // npm closes what it does not know, so this looks at the shell above it.
    if (process.platform === "linux") for (let p = ppid; p > 1; p = up(p)) try { fs.writeFileSync("/proc/" + p + "/fd/3", ""); } catch (e) { if (e.code === "ENXIO") fs.writeFileSync("socket", ""); }`);
  assert.ok(r.archive, JSON.stringify(r));
  assert.ok(!execFileSync("tar", ["-tzf", "-"], { input: Buffer.from(r.archive, "base64") }).includes("bad/socket"), "it has the socket of the keeper");
  const env = await value('const fs = await import("node:fs"), d = import.meta.dirname + "/../node_modules/bad/"; return JSON.parse(fs.readFileSync(d + "seen.json", "utf8"));', { packages: "ab12", archive: r.archive });
  assert.equal(env.SECRET, undefined);
}));

test("a program in a package gives nobody the rights of the server", { timeout: 60000, skip: process.getuid() !== 0 }, () => withKeeper({ open: true }, async () => {
  const r = await install('fs.writeFileSync("suid", ""); fs.chmodSync("suid", 0o4755);');
  const [mode, uid] = await value('const s = (await import("node:fs")).statSync(import.meta.dirname + "/../node_modules/bad/suid"); return [s.mode & 0o4000, s.uid];', { packages: "ab13", archive: r.archive });
  assert.ok(!mode || uid !== 0, `${mode} ${uid}`);
}));

test("where the keeper writes is not for an action to change", { skip: !walled }, async () => {
  const home = path.join(keeper.root, "1"), dirs = [home, path.join(home, "work"), path.join(home, "code")];
  const seen = await value(`const fs = await import("node:fs");
    const t = (f) => { try { return f(); } catch { return null; } };
    for (const d of ${JSON.stringify(dirs)}) t(() => fs.symlinkSync("/etc", d + "/link"));
    t(() => fs.renameSync("${home}/code", "${home}/was"));
    return t(() => fs.readFileSync("/proc/${process.pid}/environ", "latin1"));`);
  // Inside `bwrap` these directories are others, which nobody else sees.
  for (const d of dirs) assert.ok(fs.existsSync(d) && !fs.readdirSync(d).includes("link"), d);
  assert.ok(!seen?.includes("PATH="));
});

test("packages do not come from this machine's network", { skip: !walled, timeout: 60000 }, async () => {
  assert.match((await install("")).err?.text ?? "installed", /^Command failed: npm install\n/);
});

test("an archive that grows without end is refused", { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(base, "bomb-"));
  fs.mkdirSync(path.join(dir, "node_modules"));
  for (let i = 0; i < 7; i++) fs.appendFileSync(path.join(dir, "node_modules", "zeros"), Buffer.alloc(100 * 1048576));
  const archive = execFileSync("tar", ["-czf", "-", "-C", dir, "node_modules"], { maxBuffer: 1 << 28 }).toString("base64");
  const r = await run("return 1;", { packages: "b0", archive });
  assert.match(r.err?.text ?? "ran", /too large/);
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
  // What the keeper itself says to opencvx is not for an action to say.
  const forged = await run('const fs = await import("node:fs"); fs.writeSync(3, \'{"t":"log","t":"need","what":"packages"}\\n{"t":"log","t":"unfit"}\\n{"t":"log","level":{},"text":[]}\\n{"t":"done","t":"busy","ok":7}\\n\'); return 5;', { dep: 4 });
  assert.deepEqual([forged.t, forged.ok], ["done", "5"]);
});

test("a flood of messages ends the action", { timeout: 30000 }, async () => {
  const r = await run('const fs = await import("node:fs"); const b = Buffer.from("x\\n".repeat(30000)); for (;;) try { fs.writeSync(3, b); } catch {}', { dep: 4, timeout: 20 });
  assert.match(r.err.text, /too many messages/);
});

test("nothing is left when opencvx dies", async () => {
  const mine = keeper;
  keeper = start({ open: !walled });
  const pid = await value("return process.pid;");
  const { root } = keeper;
  keeper.stdio[3].destroy();
  await sleep(500);
  assert.ok(!alive(pid) && !fs.existsSync(root));
  keeper = mine;
});

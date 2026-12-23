// Runs beside a node of blod and owns the processes in which actions in Node.js run. It never runs
// code of a deployment itself. blod starts it with a socket as descriptor 3 and writes one message to a line:
// the number of a task, a space, JSON. The answers come back the same way.
//
//   {op: "run", dep, bundle, packages, memory, env, timeout, request}   answers log*, done
//   {op: "analyze", ...the same}                                        the same
//   {op: "install", dep, packages: [{name, version}], timeout}          answers done
//   {op: "bundle", modules}, {op: "packages", archive}                  answer `need`
//   {op: "stop"}                                                        nobody wants the answer any more
//
// One process runs one action at a time, and only code of one deployment, one bundle and one set of
// variables. When it is idle it is stopped, so what an action has left behind cannot work on.
import { spawn, spawnSync, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const { root, port, open } = JSON.parse(process.argv[2]);
const MEGA = 1048576;
const MOST = Math.min(256, Math.max(8, Math.floor(os.totalmem() / (128 * MEGA))));
const MOST_OF_ONE = Math.min(64, Math.floor(MOST / 2));
const MOST_MEMORY = os.totalmem() / 2;
const IDLE_MS = 60_000, PATIENCE_MS = 5_000, GRACE_MS = 5_000, UNUSED_MS = 600_000;
const MAX_LINE = 64 * MEGA, MAX_LOGS = 8 * MEGA;
const MAX_UNPACKED = 240 * MEGA, MAX_ARCHIVE = 128 * MEGA;
const MAX_WAITING = 10_000;
const HUNG = "Function execution unexpectedly timed out. Check your function for infinite loops or other long-running operations.";
const FIT = ["22", "24", "26"].includes(process.versions.node.split(".")[0]);

const blod = new net.Socket({ fd: 3, readable: true, writable: true });
const tasks = new Map();
const workers = new Set();
let waiting = [];

const answer = (task, m) => {
  if (!tasks.has(task.id)) return;
  if (m.t === "done" || m.t === "busy" || m.t === "unfit") tasks.delete(task.id);
  blod.write(`${task.id} ${JSON.stringify(m)}\n`);
};
const failed = (task, text, more = {}) => answer(task, { t: "done", err: { text, ...more } });

// Calls `take` with every line of a stream. A line without an end is an attack or a bug.
const lines = (stream, take, tooLong) => {
  let parts = [], size = 0;
  stream.on("data", (b) => {
    let from = 0;
    for (let at; (at = b.indexOf(10, from)) >= 0; from = at + 1) {
      const line = parts.length ? Buffer.concat([...parts, b.subarray(from, at)]) : b.subarray(from, at);
      parts = [];
      size = 0;
      take(line);
    }
    if (from === b.length) return;
    parts.push(b.subarray(from));
    size += b.length - from;
    if (size > MAX_LINE && tooLong) {
      parts = [];
      size = 0;
      tooLong();
    }
  });
};

// ---- What lies on the disk ---------------------------------------------------------------------

const home = (dep) => {
  const dir = path.join(root, String(dep));
  if (!fs.existsSync(dir)) for (const d of [dir, path.join(dir, "work")]) {
    fs.mkdirSync(d, { mode: 0o700 });
    if (separate()) fs.chownSync(d, user(dep), user(dep));
  }
  return dir;
};

// Bundles and packages of this node, by directory. Each is asked for once, from the task that came first.
const stored = new Map();
const PLAIN = /^[0-9a-f]+$/;

const have = (task, what, key) => {
  if (!PLAIN.test(key)) throw new Error(`strange key ${key}`);
  const dir = path.join(home(task.dep), what, key);
  let s = stored.get(dir);
  if (!s) stored.set(dir, (s = { dir, what, key, dep: task.dep, asker: null, waiters: [], ready: false, used: 0 }));
  s.used = Date.now();
  if (s.ready) return Promise.resolve(dir);
  return new Promise((ok, no) => {
    s.waiters.push({ task, ok: () => ok(dir), no });
    ask(s);
  });
};
const ask = (s) => {
  if (s.asker && tasks.has(s.asker.id)) return;
  s.waiters = s.waiters.filter((w) => tasks.has(w.task.id));
  s.asker = s.waiters[0]?.task ?? null;
  if (s.asker) answer(s.asker, { t: "need", what: s.what });
};
const deliver = async (task, what, write) => {
  const s = [...stored.values()].find((x) => x.asker === task && x.what === what);
  if (!s || s.ready || s.busy) return;
  s.busy = true;
  // It appears under its name only when it is whole.
  const half = `${s.dir}.half`;
  try {
    fs.rmSync(half, { recursive: true, force: true });
    fs.mkdirSync(half, { recursive: true, mode: 0o755 });
    await write(half);
    fs.renameSync(half, s.dir);
    s.ready = true;
    for (const w of s.waiters) w.ok();
  } catch (e) {
    for (const w of s.waiters) w.no(e);
  }
  s.busy = false;
  s.waiters = [];
};

const writeModules = (dir, packages, modules) => {
  if (packages) fs.symlinkSync(path.join(path.dirname(path.dirname(dir)), "packages", packages, "node_modules"), path.join(dir, "node_modules"));
  // Node.js takes these files for ES modules because of this.
  fs.mkdirSync(path.join(dir, "modules"));
  fs.writeFileSync(path.join(dir, "modules", "package.json"), '{"type":"module"}');
  for (const m of modules) {
    const file = path.join(dir, "modules", m.path);
    if (!file.startsWith(path.join(dir, "modules") + path.sep)) throw new Error(`strange path ${m.path}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, m.source);
    if (m.map) fs.writeFileSync(`${file}.map`, m.map);
  }
};

const command = (file, args, options) => new Promise((ok, no) => execFile(file, args, { maxBuffer: 16 * MEGA, ...options }, (e, out, err) => (e ? no(Object.assign(e, { err })) : ok(out))));

const dropUnused = () => {
  const used = new Set([...workers].flatMap((w) => w.dirs));
  for (const s of stored.values()) {
    if (used.has(s.dir) || Date.now() - s.used < UNUSED_MS || s.waiters.length || s.busy) continue;
    stored.delete(s.dir);
    fs.rm(s.dir, { recursive: true, force: true }, () => {});
  }
};

// ---- Walls between deployments -------------------------------------------------------------------
// macOS: a sandbox profile keeps a process away from the files of others, from the user's home, from
// signals to others and from servers on this machine. It cannot name other networks, so an action can
// reach what this machine reaches. /tmp belongs to everybody and is closed; os.tmpdir() is the action's own.
// Linux: `bwrap` if it is there and works. Otherwise, if blod is root, each deployment is a user of its own.
// Without either there is nothing but separate processes, and blod says so when it starts.

const which = (name) => (process.env.PATH ?? "").split(":").map((d) => path.join(d, name)).find((f) => f.startsWith("/") && fs.existsSync(f));
// In most containers `bwrap` may not do its work, even as root.
const works = (file) => file && spawnSync(file, ["--ro-bind", "/", "/", "--unshare-pid", "--unshare-ipc", "--dev", "/dev", "--proc", "/proc", process.execPath, "--version"], { stdio: "ignore", timeout: 5000 }).status === 0;
const found = process.platform === "linux" ? which("bwrap") : undefined, bwrap = works(found) ? found : undefined;
const seatbelt = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
const separate = () => process.platform === "linux" && !bwrap && process.getuid() === 0;
const user = (dep) => 100_000_000 + (Number(dep) % 1_000_000_000);
if (separate()) fs.chmodSync(root, 0o711);
if (!bwrap && !seatbelt && !separate()) process.stderr.write("blod: actions in Node.js of different deployments are not kept apart: install bubblewrap, or run as root\n");

// The installation of Node.js, which may be in somebody's home.
const node = fs.realpathSync(process.execPath);
const installation = path.dirname(path.dirname(node));

const quoted = (s) => `"${s.replace(/["\\]/g, "\\$&")}"`;
// To find out where it is, a process reads the directories above. That shows it their names and no more.
const above = (dir) => (dir === "/" ? "" : `${above(path.dirname(dir))} (literal ${quoted(path.dirname(dir))})`);
const profile = (own, readable) => `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath ${quoted(own)}) (literal "/dev/null") (literal "/dev/zero"))
(deny file-read-data file-read-xattr (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/private/var/root") (subpath ${quoted(path.dirname(root))}))
(allow file-read-data file-read-xattr ${[installation, own, ...readable].map((d) => `(subpath ${quoted(d)})`).join(" ")} (literal ${quoted(path.join(root, "worker.mjs"))}))
(allow file-read-data${above(own)})
(deny signal)
(allow signal (target same-sandbox))
(deny process-info*)
(allow process-info* (target same-sandbox))
(deny mach-priv-task-port)
${open ? "" : `(deny network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote ip "localhost:${port}"))
(deny network-inbound)`}
(deny network-outbound (remote unix-socket))
(allow network-outbound (remote unix-socket (subpath ${quoted(own)})) (literal "/private/var/run/mDNSResponder"))
`;

const launch = (dep, own, readable, file, args, env, stdio) => {
  const options = { cwd: own, env, stdio, detached: true };
  if (seatbelt) return spawn("/usr/bin/sandbox-exec", ["-p", profile(own, readable), file, ...args], options);
  if (bwrap) {
    const mounts = [...readable, path.join(root, "worker.mjs"), installation].flatMap((d) => ["--ro-bind", d, d]);
    return spawn(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--tmpfs", "/root", "--tmpfs", "/home", "--tmpfs", path.dirname(root), "--unshare-pid", "--unshare-ipc", "--proc", "/proc", "--bind", own, "/tmp", ...mounts, "--bind", own, own, "--die-with-parent", "--chdir", own, file, ...args], options);
  }
  if (separate()) Object.assign(options, { uid: user(dep), gid: user(dep) });
  // Without `bwrap`, /tmp belongs to everybody. At least nobody can read there what another has written.
  const mask = process.umask(0o077);
  try { return spawn(file, args, options); } finally { process.umask(mask); }
};

// Nothing of blod's own environment, which holds the way to the database.
const bare = () => ({ PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, LANG: "en_US.UTF-8", TZ: "UTC" });

// ---- Processes -----------------------------------------------------------------------------------

let made = 0;
const begin = (task) => {
  const own = path.join(home(task.dep), "work", String(++made));
  fs.mkdirSync(own, { mode: 0o700 });
  if (separate()) fs.chownSync(own, user(task.dep), user(task.dep));
  const w = { key: task.key, dep: task.dep, own, dirs: task.dirs, task: null, memory: task.memory, held: 0, strays: new Map(), since: Date.now(), gone: false };
  workers.add(w);
  const installs = task.op === "install";
  if (installs) fs.writeFileSync(path.join(own, "package.json"), JSON.stringify({ name: "packages", version: "0.0.0", dependencies: Object.fromEntries(task.packages.map((p) => [p.name, p.version])) }), { mode: 0o644 });
  const env = installs ? { ...bare(), HOME: own, npm_config_cache: path.join(own, ".npm"), npm_config_update_notifier: "false" } : bare();
  w.process = installs
    ? launch(task.dep, own, [], path.join(path.dirname(process.execPath), "npm"), ["install"], env, ["ignore", "ignore", "pipe"])
    : launch(task.dep, own, task.dirs, node, [`--max-old-space-size=${task.memory}`, "--disable-warning=ExperimentalWarning", path.join(root, "worker.mjs")], env, ["ignore", "ignore", "ignore", "pipe", "pipe"]);
  let said = "";
  w.process.on("error", (e) => over(w, e.message));
  if (installs) {
    w.process.stderr.on("data", (b) => { if (said.length < MEGA) said += b; });
    w.process.on("close", (code) => { w.closed = true; void installed(w, code, said); });
    return w;
  }
  // The end of the process may be known before its last words have been read.
  let ends = 0;
  const ended = () => { if (++ends === 2) over(w); };
  w.process.on("exit", () => { w.closed = true; ended(); setTimeout(() => over(w), 200); });
  w.process.stdio[3].on("end", ended);
  w.process.stdio[3].on("error", () => {});
  w.process.stdio[4].on("error", () => {});
  lines(w.process.stdio[3], (line) => heard(w, line), () => over(w));
  return w;
};

const heard = (w, line) => {
  const task = w.task;
  if (!task) return;
  // The code of a deployment could write this. It can only lie about its own action.
  const kind = line.subarray(0, 11).toString();
  if (kind === '{"t":"log",') {
    task.logged += line.length;
    if (task.logged <= MAX_LOGS && tasks.has(task.id)) blod.write(Buffer.concat([Buffer.from(`${task.id} `), line, Buffer.from("\n")]));
  } else if (kind === '{"t":"done"') {
    if (tasks.delete(task.id)) blod.write(Buffer.concat([Buffer.from(`${task.id} `), line, Buffer.from("\n")]));
    if (task.op !== "run" || line.subarray(0, 24).toString() === '{"t":"done","last":true,') over(w);
    else rest(w);
  }
};

const signal = (w, name) => { for (const pid of [-w.process.pid, ...w.strays.keys()]) try { process.kill(pid, name); } catch {} };

// The process has done its work and waits for more.
const rest = (w) => {
  clearTimeout(w.task?.timer);
  w.task = null;
  w.since = Date.now();
  signal(w, "SIGSTOP");
  next();
};

// Ends a process, and the action in it.
const over = (w, why) => {
  if (w.gone) return;
  w.gone = true;
  if (w.process.pid) signal(w, "SIGKILL");
  clearTimeout(w.task?.timer);
  if (w.task) failed(w.task, why ?? "The Node.js process that ran this action ended unexpectedly.");
  w.task = null;
  const clean = () => {
    workers.delete(w);
    fs.rm(w.own, { recursive: true, force: true }, () => {});
    next();
  };
  if (w.closed || !w.process.pid) clean(); else w.process.once("exit", clean);
};

const give = (w, task) => {
  w.task = task;
  task.timer = setTimeout(() => over(w, HUNG), task.timeout * 1000 + GRACE_MS);
  if (task.op === "install") return;
  signal(w, "SIGCONT");
  w.process.stdio[4].write(JSON.stringify({ op: task.op, dir: task.dirs[0], own: w.own, env: task.env, timeout: task.timeout, memory: task.memory, url: `http://127.0.0.1:${port}`, ...task.request }) + "\n");
};

const count = (dep) => { let n = 0; for (const w of workers) if (w.dep === dep) n++; return n; };
const oldest = (dep) => { let out; for (const w of workers) if (!w.task && !w.gone && (dep === undefined || w.dep === dep) && (!out || w.since < out.since)) out = w; return out; };

// Gives a task a process, or says that there is none for it now.
const place = (task) => {
  for (const w of workers) if (!w.task && !w.gone && w.key === task.key) { give(w, task); return true; }
  if (count(task.dep) >= MOST_OF_ONE) { const w = oldest(task.dep); if (w) over(w); return false; }
  if (workers.size >= MOST) { const w = oldest(); if (w) over(w); return false; }
  give(begin(task), task);
  return true;
};

const next = () => {
  waiting = waiting.filter((t) => tasks.has(t.id));
  // Whose deployment has the fewest processes comes first.
  for (;;) {
    let best, least = Infinity;
    for (const t of waiting) if (!t.passed) { const n = count(t.dep); if (n < least) { best = t; least = n; } }
    if (!best) break;
    if (attempt(best)) waiting.splice(waiting.indexOf(best), 1); else best.passed = true;
  }
  for (const t of waiting) t.passed = false;
};
const attempt = (task) => {
  try { return place(task); } catch (e) { failed(task, e.message); return true; }
};

// ---- Packages ------------------------------------------------------------------------------------

const sizeOf = (dir) => {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? sizeOf(path.join(dir, e.name)) : e.isFile() ? fs.lstatSync(path.join(dir, e.name)).size : 0;
  return n;
};

const installed = async (w, code, said) => {
  const task = w.task;
  if (!task || w.gone) return;
  try {
    const from = path.join(w.own, "node_modules");
    if (code !== 0) return failed(task, `Command failed: npm install\n${said}`);
    if (!fs.existsSync(from)) return failed(task, "Failed to generate node_modules");
    const size = sizeOf(from), file = path.join(w.own, "archive");
    if (size > MAX_UNPACKED) return answer(task, { t: "done", large: size });
    await command("/usr/bin/tar", ["-czf", file, "-C", w.own, "node_modules"]);
    if (fs.statSync(file).size > MAX_ARCHIVE) return answer(task, { t: "done", large: size });
    answer(task, { t: "done", size, archive: fs.readFileSync(file).toString("base64") });
  } catch (e) {
    failed(task, e.message);
  } finally {
    over(w);
  }
};

const unpack = async (dir, archive) => {
  const file = `${dir}.tar`;
  fs.writeFileSync(file, Buffer.from(archive, "base64"), { mode: 0o600 });
  try { await command("/usr/bin/tar", ["-xzf", file, "-C", dir, "--no-same-owner"]); } finally { fs.rmSync(file, { force: true }); }
};

// ---- Tasks ---------------------------------------------------------------------------------------

const prepare = async (task) => {
  // Modules find their packages beside them, so each set of packages has modules of its own.
  task.dirs = [await have(task, "code", task.bundle + task.packages)];
  if (task.packages) task.dirs.push(await have(task, "packages", task.packages));
};

const accept = async (id, m) => {
  const known = tasks.get(id);
  if (m.op === "stop") {
    if (!known) return;
    tasks.delete(id);
    for (const w of workers) if (w.task === known) { w.task = null; over(w); }
    for (const s of stored.values()) if (s.asker === known) ask(s);
    return;
  }
  if (m.op === "bundle") return known && deliver(known, "code", (dir) => writeModules(dir, known.packages, m.modules));
  if (m.op === "packages") return known && deliver(known, "packages", (dir) => unpack(dir, m.archive));
  const task = { ...m, id, logged: 0, memory: m.memory || 512 };
  tasks.set(id, task);
  if (!FIT) return answer(task, { t: "unfit" });
  try {
    if (m.op !== "install") await prepare(task);
    // Only what is equal in all of this may share a process.
    task.key = m.op === "run" ? [m.dep, m.bundle, m.packages, task.memory, createHash("sha256").update(JSON.stringify(m.env)).digest("hex")].join() : `${m.op} ${id}`;
    if (!tasks.has(id) || waiting.length === 0 && place(task)) return;
    if (waiting.length >= MAX_WAITING) return answer(task, { t: "busy" });
    waiting.push(task);
    next();
    setTimeout(() => { if (waiting.includes(task)) { waiting.splice(waiting.indexOf(task), 1); answer(task, { t: "busy" }); } }, PATIENCE_MS);
  } catch (e) {
    failed(task, e.message);
  }
};

lines(blod, (line) => {
  const at = line.indexOf(32);
  void accept(Number(line.subarray(0, at)), JSON.parse(line.subarray(at + 1)));
});

// ---- Housekeeping --------------------------------------------------------------------------------

// Every process of this machine: [pid, parent, group, bytes]. Small images of Linux have no `ps`.
const everyone = async () => {
  if (process.platform !== "linux") return (await command("ps", ["-A", "-o", "pid=,ppid=,pgid=,rss="])).trim().split("\n").map((l) => { const [pid, parent, group, kb] = l.trim().split(/\s+/).map(Number); return [pid, parent, group, kb * 1024]; });
  const out = [];
  for (const pid of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      // The name, in parentheses, may contain anything.
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "latin1"), rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      out.push([+pid, +rest[1], +rest[2], 1024 * (/^VmRSS:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, "latin1"))?.[1] ?? 0)]);
    } catch {}
  }
  return out;
};

// The limit of the heap does not hold for buffers and for processes that an action starts.
const weigh = async () => {
  if (!workers.size) return;
  const all = await everyone(), children = new Map(), members = new Map();
  for (const p of all) {
    for (const [map, key] of [[children, p[1]], [members, p[2]]]) if (map.has(key)) map.get(key).push(p); else map.set(key, [p]);
  }
  const of = new Map();
  let sum = 0;
  for (const w of workers) {
    const own = w.process.pid;
    if (!own) continue;
    // A process can leave the group, but not its parents. Once seen it stays known when they are gone.
    const family = new Map(), look = [...(members.get(own) ?? []), ...all.filter((p) => w.strays.get(p[0]) === p[2])];
    for (let p; (p = look.pop());) if (!family.has(p[0])) { family.set(p[0], p); look.push(...(children.get(p[0]) ?? [])); }
    w.strays = new Map([...family.values()].filter((p) => p[2] !== own).map((p) => [p[0], p[2]]));
    if (w.gone) { signal(w, "SIGKILL"); continue; }
    if (!w.task) signal(w, "SIGSTOP");
    w.held = [...family.values()].reduce((n, p) => n + p[3], 0);
    sum += w.held;
    of.set(w.dep, (of.get(w.dep) ?? 0) + w.held);
    if (w.held > (w.memory + 256) * MEGA) over(w, `The action ran out of memory (maximum memory usage: ${w.memory} MB)`);
  }
  if (sum <= MOST_MEMORY) return;
  const idle = oldest();
  if (idle) return over(idle);
  const [dep] = [...of].sort((a, b) => b[1] - a[1])[0];
  const w = [...workers].filter((x) => x.dep === dep && !x.gone).sort((a, b) => b.held - a.held)[0];
  if (w) over(w, "The action was ended because this machine has no memory left for it.");
};
let weighing = false;
setInterval(() => {
  for (const w of workers) if (!w.task && !w.gone && Date.now() - w.since > IDLE_MS) over(w);
  dropUnused();
  if (weighing) return;
  weighing = true;
  weigh().catch((e) => process.stderr.write(`blod: the memory of actions in Node.js cannot be watched: ${e.message}\n`)).finally(() => { weighing = false; });
}, 1000);

// blod is gone, or wants this to end.
const leave = () => {
  for (const w of workers) signal(w, "SIGKILL");
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  process.exit(0);
};
blod.on("end", leave);
blod.on("close", leave);
blod.on("error", leave);
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => {});

// Directories of nodes that were killed together with their keeper.
for (const name of fs.readdirSync(path.dirname(root))) {
  const pid = Number(name.split("-")[0]);
  if (!pid || name === path.basename(root)) continue;
  try { process.kill(pid, 0); } catch (e) { if (e.code === "ESRCH") fs.rmSync(path.join(path.dirname(root), name), { recursive: true, force: true }); }
}

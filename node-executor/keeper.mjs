// Runs beside a node of opencvx and owns the processes in which actions in Node.js run. It never runs
// code of a deployment itself. opencvx starts it with a socket as descriptor 3 and writes one message to a line:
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
import { createGunzip } from "node:zlib";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream";

const { root, port, open } = JSON.parse(process.argv[2]);
const MEGA = 1048576;
const groupOf = (pid) => { try { return /^0::(.*)$/m.exec(fs.readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1]; } catch {} };
// The limit of the container or of the service, as in native/jsx.cpp.
const MEMORY = Math.min(os.totalmem(), ...["", groupOf("self") ?? ""].map((g) => { try { return Number(fs.readFileSync(`/sys/fs/cgroup${g}/memory.max`, "utf8")) || Infinity; } catch { return Infinity; } }));
const MOST = Math.min(256, Math.max(8, Math.floor(MEMORY / (128 * MEGA))));
const MOST_OF_ONE = Math.min(64, Math.floor(MOST / 2));
const MOST_MEMORY = MEMORY / 2;
const IDLE_MS = 60_000, PATIENCE_MS = 5_000, GRACE_MS = 5_000, UNUSED_MS = 600_000, UNPACK_MS = 120_000;
const MAX_LINE = 64 * MEGA, MAX_LOGS = 8 * MEGA;
const MAX_UNPACKED = 240 * MEGA, MAX_ARCHIVE = 128 * MEGA;
const MAX_WAITING = 10_000;
// What a process may write in the course of a task. Every message counts for something, however short.
const MAX_HEARD = 128 * MEGA, MESSAGE = 256;
const HUNG = "Function execution unexpectedly timed out. Check your function for infinite loops or other long-running operations.";
const FIT = ["22", "24", "26"].includes(process.versions.node.split(".")[0]);

process.umask(0o022);
const opencvx = new net.Socket({ fd: 3, readable: true, writable: true });
const tasks = new Map();
const workers = new Set();
let waiting = [];

const answer = (task, m) => {
  if (!tasks.has(task.id)) return;
  if (m.t === "done" || m.t === "busy" || m.t === "unfit") tasks.delete(task.id);
  opencvx.write(`${task.id} ${JSON.stringify(m)}\n`);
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

// A deployment may pass through these directories and not change them: otherwise it could put a link where
// this process, which may be root, is about to write.
const home = (dep) => {
  const dir = path.join(root, String(dep));
  if (!fs.existsSync(dir)) for (const d of [dir, path.join(dir, "work")]) {
    fs.mkdirSync(d, { mode: separate ? 0o750 : 0o700 });
    if (separate) fs.chownSync(d, 0, user(dep));
  }
  return dir;
};
const hand = (dir, dep) => { if (separate) fs.chownSync(dir, user(dep), user(dep)); };
// `rm` never follows a link that somebody puts there while it works; Node.js does not promise that.
const remove = async (dir) => { if (separate) await command("/bin/rm", ["-rf", "--", dir]); else await fs.promises.rm(dir, { recursive: true, force: true }); };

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
    await remove(half);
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

const command = (file, args, options) => new Promise((ok, no) => execFile(file, args, { maxBuffer: 16 * MEGA, ...options }, (e, out, err) => (e ? no(Object.assign(e, { err, out })) : ok(out))));

const dropUnused = (wait = UNUSED_MS) => {
  const used = new Set([...workers].flatMap((w) => w.dirs));
  for (const s of stored.values()) {
    if (used.has(s.dir) || Date.now() - s.used < wait || s.waiters.length || s.busy) continue;
    stored.delete(s.dir);
    remove(s.dir).catch(() => {});
  }
};

// ---- Walls ---------------------------------------------------------------------------------------
// Between deployments, and around the server and its network. docs/deploy.md tells operators about them.
// Linux, if opencvx is root: each deployment is a user of its own, and the kernel's firewall keeps these users
// away from private addresses. Whoever is not root needs `bwrap`, which shows a process nothing but the system
// and its own files; it helps root too, where it works. With neither, nothing of a deployment runs here.
// macOS: a sandbox profile keeps a process away from the files of others, from the user's home, from
// signals to others and from servers on this machine. It cannot name other networks.
// Everywhere: GUARD, in the process itself. It stops accidents and simple attempts, and is no wall.

const linux = process.platform === "linux";
// Where private networks are wanted, other numbers, which the firewall of another node here does not know.
const FIRST_USER = open ? 1_200_000_000 : 100_000_000, USERS = 1_000_000_000;
const user = (dep) => FIRST_USER + (Number(dep) % USERS);
const which = (name) => [...(process.env.PATH ?? "").split(":"), "/usr/sbin", "/sbin"].map((d) => path.join(d, name)).find((f) => f.startsWith("/") && fs.existsSync(f));
const runs = (file, args, options) => spawnSync(file, args, { stdio: "ignore", timeout: 5000, ...options }).status === 0;
const seatbelt = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
// Root in a container may lack the right to become somebody else.
const separate = linux && process.getuid() === 0 && runs("/bin/true", [], { uid: user(0), gid: user(0) });

// What a process sees of the system inside `bwrap`. The rest of /etc may have secrets.
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64"].filter((d) => fs.existsSync(d)).flatMap((d) => (fs.lstatSync(d).isSymbolicLink() ? ["--symlink", fs.readlinkSync(d), d] : ["--ro-bind", d, d]));
const ETC = ["resolv.conf", "hosts", "host.conf", "nsswitch.conf", "gai.conf", "services", "protocols", "passwd", "group", "localtime", "os-release", "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "alternatives", "ssl", "ca-certificates", "pki", "fonts"].flatMap((f) => ["--ro-bind-try", `/etc/${f}`, `/etc/${f}`]);
const INSIDE = [...SYSTEM, ...ETC, "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "--unshare-ipc", "--die-with-parent"];
// In most containers it may not do its work.
const works = (file) => file && runs(file, [...INSIDE, "/bin/true"], separate ? { uid: user(0), gid: user(0) } : {});
const found = linux ? which("bwrap") : undefined, bwrap = works(found) ? found : undefined;
const walled = seatbelt || bwrap || separate || open;
const NO_WALLS = "Actions in Node.js are turned off on this server, because nothing would keep them away from the server's secrets and from other deployments. Its operator has to start it as root or install bubblewrap: see docs/deploy.md.";

if (separate) fs.chmodSync(root, 0o711);
fs.chmodSync(path.join(root, "worker.mjs"), 0o644);

// Addresses that lead back inside: this machine, its network, and the cloud's metadata service. They are
// those that `fetch` in the other runtime refuses (native/jsx.cpp).
const PRIVATE = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4"].map((n) => n.split("/"));
// The nft of Ubuntu 24.04 does not know the way of writing an IPv4 address at the end of another one.
const hex = (v4) => { const [a, b, c, d] = v4.split(".").map(Number); return `${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`; };
const PRIVATE6 = [["::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["fc00::", 7], ["fe80::", 9], ["ff00::", 8], ...PRIVATE.map(([net, bits]) => [`64:ff9b::${hex(net)}`, 96 + +bits])];
const listed = (nets) => `{ ${nets.map((n) => n.join("/")).join(", ")} }`;

// The firewall, in a table of its own. Several nodes on one machine share it, each with its port. The names of
// hosts still have to be asked for.
const firewall = () => {
  const servers = [...fs.readFileSync("/etc/resolv.conf", "latin1").matchAll(/^\s*nameserver\s+([0-9a-fA-F.:]+)/gm)].map((m) => m[1]);
  const names = [["ip", 4], ["ip6", 6]].flatMap(([family, v]) => { const of = servers.filter((s) => net.isIP(s) === v); return of.length ? [`add rule inet opencvx walls ${family} daddr { ${[...new Set(of)].join(", ")} } meta l4proto { tcp, udp } th dport 53 accept`] : []; });
  // Before the address of a server is translated (-100), as Docker does with that for names.
  const rules = ["add table inet opencvx", "add set inet opencvx ports { type inet_service; }", `add element inet opencvx ports { ${port} }`, "add chain inet opencvx walls", "add chain inet opencvx out { type filter hook output priority -150; policy accept; }",
    "flush chain inet opencvx walls", "flush chain inet opencvx out", `add rule inet opencvx out meta skuid ${FIRST_USER}-${FIRST_USER + USERS - 1} jump walls`,
    "add rule inet opencvx walls ip daddr 127.0.0.1 tcp dport @ports accept", ...names, ...[`ip daddr ${listed(PRIVATE)}`, `ip6 daddr ${listed(PRIVATE6)}`].flatMap((to) => [`add rule inet opencvx walls ${to} meta l4proto tcp reject with tcp reset`, `add rule inet opencvx walls ${to} reject`])];
  // In a file, because the nft of Ubuntu 24.04 does not read from the kind of pipe that Node.js makes.
  const file = path.join(root, "walls.nft");
  fs.writeFileSync(file, rules.join("\n"), { mode: 0o600 });
  return runs(which("nft") ?? "nft", ["-f", file]);
};
// Without the firewall only a guard inside their processes keeps actions away from private networks, and whoever starts
// another program is past it. So they are refused then, unless the operator has said that the guard is enough.
const guardOnly = process.env.OPENCVX_NODE_GUARD_ONLY === "1";
const NO_FIREWALL = "Actions in Node.js are turned off on this server, because the firewall that keeps them away from private networks could not be set. Its operator has to run it as root with nftables and the right NET_ADMIN, or set OPENCVX_NODE_GUARD_ONLY=1: see docs/deploy.md.";
let fenced = !linux || !walled || open || (separate && firewall());
if (!fenced) process.stderr.write(guardOnly ? "opencvx: only a guard inside their processes keeps actions in Node.js away from private networks: see docs/deploy.md\n" : "opencvx: actions in Node.js are refused, because their firewall could not be set: see docs/deploy.md\n");
// Somebody who loads other rules may have removed ours. Then they are set again, and until that works the above holds.
if (linux && separate && !open) setInterval(() => { if (!fenced || !runs(which("nft") ?? "nft", ["list", "table", "inet", "opencvx"])) fenced = firewall(); }, 30_000).unref();

// Runs first in every process and thread of Node.js there. All connections go through these functions, with an
// address and no longer with a name.
const GUARD = `"use strict";
const { BlockList } = require("node:net"), own = process.cwd() + "/";
const shut = new BlockList(), refused = -require("node:os").constants.errno.EACCES;
for (const [net, bits] of ${JSON.stringify(PRIVATE)}) shut.addSubnet(net, +bits, "ipv4");
for (const [net, bits] of ${JSON.stringify(PRIVATE6)}) shut.addSubnet(net, bits, "ipv6");
const may = (host, port, family) => { try { return host === "127.0.0.1" && port === ${port} || !shut.check(String(host).split("%")[0], family); } catch { return false; } };
const wrap = (what, name, good) => { const f = what.prototype[name]; what.prototype[name] = function (...a) { return good(a) ? Reflect.apply(f, this, a) : refused; }; };
const { TCP } = process.binding("tcp_wrap"), { UDP } = process.binding("udp_wrap"), { Pipe } = process.binding("pipe_wrap"), { ChannelWrap } = process.binding("cares_wrap");
wrap(TCP, "connect", ([, host, port]) => may(host, port, "ipv4"));
wrap(TCP, "connect6", ([, host, port]) => may(host, port, "ipv6"));
wrap(UDP, "connect", ([host]) => may(host, 0, "ipv4"));
wrap(UDP, "connect6", ([host]) => may(host, 0, "ipv6"));
wrap(UDP, "send", (a) => a.length < 6 || may(a[4], 0, "ipv4"));
wrap(UDP, "send6", (a) => a.length < 6 || may(a[4], 0, "ipv6"));
wrap(Pipe, "connect", ([, name]) => String(name).startsWith(own));
wrap(ChannelWrap, "setServers", ([all]) => all.every(([family, host]) => may(host, 0, family === 6 ? "ipv6" : "ipv4")));`;
// `--import` would not do this for threads.
const guardFile = path.join(root, "guard.cjs"), guard = open ? [] : ["--require", guardFile];
fs.writeFileSync(guardFile, GUARD);

// The installation of Node.js, which may be in somebody's home.
const node = fs.realpathSync(process.execPath);
const installation = path.dirname(path.dirname(node));

const quoted = (s) => `"${s.replace(/["\\]/g, "\\$&")}"`;
// To find out where it is, a process reads the directories above. That shows it their names and no more.
const above = (dir) => (dir === "/" ? "" : `${above(path.dirname(dir))} (literal ${quoted(path.dirname(dir))})`);
// The rules about ports come last: with others behind them, macOS refuses some ports, such as 3211, whatever they say.
const profile = (own, readable) => `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (subpath ${quoted(own)}) (literal "/dev/null") (literal "/dev/zero"))
(deny file-read-data file-read-xattr (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/private/var/root") (subpath ${quoted(path.dirname(root))}))
(allow file-read-data file-read-xattr ${[installation, own, ...readable].map((d) => `(subpath ${quoted(d)})`).join(" ")} (literal ${quoted(path.join(root, "worker.mjs"))}) (literal ${quoted(guardFile)}))
(allow file-read-data${above(own)})
(deny signal)
(allow signal (target same-sandbox))
(deny process-info*)
(allow process-info* (target same-sandbox))
(deny mach-priv-task-port)
${open ? "" : `(deny network-inbound)`}
(deny network-outbound (remote unix-socket))
(allow network-outbound (remote unix-socket (subpath ${quoted(own)})) (literal "/private/var/run/mDNSResponder"))
${open ? "" : `(deny network-outbound (remote ip "localhost:*"))
(allow network-outbound (remote ip "localhost:${port}"))`}
`;

// So that a deployment cannot use up the processes of the machine, and cannot gain rights from any program.
const LIMITS = separate && !bwrap ? [["setpriv", "--no-new-privs"], ["prlimit", "--nproc=4096", "--core=0"]].flatMap(([name, ...args]) => { const file = which(name); return file ? [file, ...args] : []; }) : [];

const launch = (dep, own, readable, file, args, env, stdio) => {
  const options = { cwd: own, env, stdio, detached: true, ...(separate && { uid: user(dep), gid: user(dep) }) };
  if (seatbelt) return spawn("/usr/bin/sandbox-exec", ["-p", profile(own, readable), file, ...args], options);
  if (bwrap) {
    const mounts = [...readable, path.join(root, "worker.mjs"), guardFile, installation].flatMap((d) => ["--ro-bind", d, d]);
    return spawn(bwrap, [...INSIDE, "--bind", own, "/tmp", ...mounts, "--bind", own, own, "--chdir", own, file, ...args], options);
  }
  const [first, ...rest] = [...LIMITS, file, ...args];
  // Without `bwrap`, /tmp belongs to everybody. At least nobody can read there what another has written.
  const mask = process.umask(0o077);
  try { return spawn(first, rest, options); } finally { process.umask(mask); }
};

// Nothing of opencvx's own environment, which holds the way to the database.
const bare = () => ({ PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, LANG: "en_US.UTF-8", TZ: "UTC" });

// ---- Processes -----------------------------------------------------------------------------------

let made = 0;
const begin = (task) => {
  const own = path.join(home(task.dep), "work", String(++made));
  fs.mkdirSync(own, { mode: 0o700 });
  const w = { key: task.key, dep: task.dep, own, dirs: task.dirs, task: null, memory: task.memory, held: 0, strays: new Map(), since: Date.now(), gone: false };
  const installs = task.op === "install";
  if (installs) fs.writeFileSync(path.join(own, "package.json"), JSON.stringify({ name: "packages", version: "0.0.0", dependencies: Object.fromEntries(task.packages.map((p) => [p.name, p.version])) }), { mode: 0o644 });
  hand(own, task.dep);
  // Descriptor 3 is the way to opencvx here, so there it has to be something else.
  w.process = installs
    ? launch(task.dep, own, [], "/bin/sh", ["-c", INSTALL, "sh", path.join(path.dirname(process.execPath), "npm"), node, SIZE], { ...bare(), HOME: own, NODE_OPTIONS: open ? "" : `--require ${JSON.stringify(guardFile)}`, npm_config_cache: path.join(own, ".npm"), npm_config_update_notifier: "false", npm_config_fetch_retry_mintimeout: "1000" }, ["ignore", "pipe", "pipe", "ignore", "pipe"])
    : launch(task.dep, own, task.dirs, node, [`--max-old-space-size=${task.memory}`, "--disable-warning=ExperimentalWarning", ...guard, path.join(root, "worker.mjs")], bare(), ["ignore", "ignore", "ignore", "pipe", "pipe"]);
  w.process.on("error", (e) => over(w, e.message));
  // When the machine has no more descriptors there is not even an attempt.
  if (!w.process.stdio) throw new Error("This machine has no room for another process");
  workers.add(w);
  if (installs) {
    const parts = [];
    let said = "", size = "", length = 0;
    w.process.stdout.on("data", (b) => { length += b.length; if (length <= MAX_ARCHIVE) parts.push(b); else parts.length = 0; });
    w.process.stderr.on("data", (b) => { if (said.length < MEGA) said += b; });
    w.process.stdio[4].on("data", (b) => { if (size.length < 32) size += b; });
    w.process.on("close", (code) => { w.closed = true; installed(w, code, said, Number(size) || 0, length > MAX_ARCHIVE ? null : Buffer.concat(parts)); });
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

// What a process says may be a lie, but only about its own action: it goes on in our words, so that it
// cannot say what only we say.
const text = (x) => (typeof x === "string" ? x : "");
const errorIn = (e) => ({ text: text(e.text) || "Uncaught Error", frames: text(e.frames), ...(typeof e.data === "string" && { data: e.data }), ...(Array.isArray(e.logs) && { logs: e.logs.map(text) }) });
const heard = (w, line) => {
  const task = w.task;
  if (!task) return;
  task.heard += line.length + MESSAGE;
  if (task.heard > MAX_HEARD) return over(w, "The action sent too many messages.");
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m?.t === "log") {
    task.logged += line.length;
    if (task.logged <= MAX_LOGS) answer(task, { t: "log", level: text(m.level), text: text(m.text), parts: Array.isArray(m.parts) ? m.parts.map(text) : [] });
  } else if (m?.t === "done") {
    try {
      answer(task, { t: "done", ...(m.err ? { err: errorIn(m.err) } : task.op === "run" ? { ok: text(m.ok) } : { modules: m.modules ?? null }) });
    } catch { return over(w); }
    if (task.op !== "run" || m.last) over(w); else rest(w);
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
    remove(w.own).catch(() => {});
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

// All of this happens inside the walls, also the packing: scripts of packages run here, and what they leave
// behind may be links to anywhere. The numbers with which it ends are those that npm does not use.
const INSTALL = '"$1" install >/dev/null || exit 1; [ -e node_modules ] || exit 80; "$2" -e "$3" >&4 || exit 81; exec tar -czf - node_modules';
const SIZE = `const fs = require("fs"), path = require("path");
const sizeOf = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? sizeOf(path.join(dir, e.name)) : e.isFile() ? fs.lstatSync(path.join(dir, e.name)).size : 0), 0);
const size = sizeOf("node_modules");
console.log(size);
if (size > ${MAX_UNPACKED}) process.exitCode = 1;`;

const installed = (w, code, said, size, archive) => {
  const task = w.task;
  if (!task || w.gone) return;
  if (code === 80) failed(task, "Failed to generate node_modules");
  else if (size > MAX_UNPACKED || !archive) answer(task, { t: "done", large: size });
  else if (code !== 0) failed(task, `Command failed: npm install\n${said}`);
  else answer(task, { t: "done", size, archive: archive.toString("base64") });
  over(w);
};

// The archive is what such scripts have made of it, so it is unpacked behind the same walls.
const unpacking = new Set();
const unpack = async (dep, dir, archive) => {
  unpacking.add(user(dep));
  try { await extract(dep, dir, archive); } finally { unpacking.delete(user(dep)); }
  if (!separate) return;
  // Actions only read them: what one could change, all later ones would run.
  await command("/bin/chown", ["-RhP", "0:0", dir]);
  await command("/bin/chmod", ["-R", "a+rX,go-w", dir]);
};
const extract = (dep, dir, archive) => new Promise((ok, no) => {
  hand(dir, dep);
  const p = launch(dep, dir, [], "/usr/bin/tar", ["-xf", "-"], bare(), ["pipe", "ignore", "pipe", "ignore"]);
  let said = "", size = 0;
  const end = (e) => { clearTimeout(clock); try { process.kill(-p.pid, "SIGKILL"); } catch {} if (e) no(e); else ok(); };
  const clock = setTimeout(() => end(new Error("The packages took too long to unpack")), UNPACK_MS);
  p.on("error", end);
  if (!p.stdio) return;
  p.stderr.on("data", (b) => { if (said.length < 1000) said += b; });
  p.on("close", (code) => end(code === 0 ? undefined : new Error(`The packages could not be unpacked: ${said}`)));
  const unzip = createGunzip();
  // Files have headers, so this is more than what counts as their size.
  unzip.on("data", (b) => { if ((size += b.length) > 2 * MAX_UNPACKED) unzip.destroy(new Error("The packages are too large")); });
  pipeline(unzip, p.stdin, (e) => { if (e && e.code !== "EPIPE" && e.code !== "ERR_STREAM_PREMATURE_CLOSE") end(e); });
  unzip.end(Buffer.from(archive, "base64"));
});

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
  if (m.op === "packages") return known && deliver(known, "packages", (dir) => unpack(known.dep, dir, m.archive));
  const task = { ...m, id, logged: 0, heard: 0, memory: m.memory || 512 };
  tasks.set(id, task);
  if (!FIT) return answer(task, { t: "unfit" });
  if (!walled) return failed(task, NO_WALLS);
  if (!fenced && !guardOnly) return failed(task, NO_FIREWALL);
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

lines(opencvx, (line) => {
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
      const status = fs.readFileSync(`/proc/${pid}/status`, "latin1");
      out.push([+pid, +rest[1], +rest[2], 1024 * (/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0), +(/^Uid:\s+(\d+)/m.exec(status)?.[1] ?? 0)]);
    } catch {}
  }
  return out;
};

// A process that left its group, and whose parents ended before anybody looked, belongs to no worker. It still has the
// user of its deployment, and only actions have that. Those of another node on this machine have them too, but are of
// another service, which no process can leave.
const disown = (all, known) => {
  const strays = all.filter((p) => p[4] >= FIRST_USER && p[4] < FIRST_USER + USERS && !known.has(p[0]) && !unpacking.has(p[4]) && groupOf(p[0]) === groupOf("self"));
  for (const p of strays) try { process.kill(p[0], "SIGKILL"); } catch {}
};

// The limit of the heap does not hold for buffers and for processes that an action starts.
const weigh = async () => {
  const all = workers.size || separate ? await everyone() : [], known = new Set(), children = new Map(), members = new Map();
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
    for (const pid of family.keys()) known.add(pid);
    if (w.gone) { signal(w, "SIGKILL"); continue; }
    if (!w.task) signal(w, "SIGSTOP");
    w.held = [...family.values()].reduce((n, p) => n + p[3], 0);
    sum += w.held;
    of.set(w.dep, (of.get(w.dep) ?? 0) + w.held);
    if (w.held > (w.memory + 256) * MEGA) over(w, `The action ran out of memory (maximum memory usage: ${w.memory} MB)`);
  }
  if (separate) disown(all, known);
  if (sum <= MOST_MEMORY) return;
  const idle = oldest();
  if (idle) return over(idle);
  const [dep] = [...of].sort((a, b) => b[1] - a[1])[0];
  const w = [...workers].filter((x) => x.dep === dep && !x.gone).sort((a, b) => b.held - a.held)[0];
  if (w) over(w, "The action was ended because this machine has no memory left for it.");
};
// The disk is there for everybody: when it runs out, whoever has filled much of it has to go.
const measure = async () => {
  const { blocks, bavail, bsize } = await fs.promises.statfs(root);
  if (bavail * 4 > blocks) return;
  dropUnused(IDLE_MS);
  for (const w of [...workers]) {
    if (w.gone) continue;
    // Files may vanish meanwhile, about which `du` complains.
    const kb = parseInt(await command("du", ["-sk", w.own]).catch((e) => e.out ?? ""), 10);
    if (kb * 1024 * 8 > blocks * bsize) over(w, "The action was ended because it has filled the disk of this machine.");
  }
};
let weighing = false;
setInterval(() => {
  for (const w of workers) if (!w.task && !w.gone && Date.now() - w.since > IDLE_MS) over(w);
  dropUnused();
  if (weighing) return;
  weighing = true;
  weigh().then(measure).catch((e) => process.stderr.write(`opencvx: the memory and disk of actions in Node.js cannot be watched: ${e.message}\n`)).finally(() => { weighing = false; });
}, 1000);

// opencvx is gone, or wants this to end.
const leave = () => {
  for (const w of workers) signal(w, "SIGKILL");
  if (separate) spawnSync("/bin/rm", ["-rf", "--", root]); else try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  process.exit(0);
};
// Whatever goes wrong here, no process may be left without a keeper. opencvx starts another one.
process.on("uncaughtException", (e) => { process.stderr.write(`opencvx: ${e.stack}\n`); leave(); });
opencvx.on("end", leave);
opencvx.on("close", leave);
opencvx.on("error", leave);
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => {});

// Directories of nodes that were killed together with their keeper.
for (const name of fs.readdirSync(path.dirname(root))) {
  const pid = Number(name.split("-")[0]);
  if (!pid || name === path.basename(root)) continue;
  try { process.kill(pid, 0); } catch (e) { if (e.code === "ESRCH") fs.rmSync(path.join(path.dirname(root), name), { recursive: true, force: true }); }
}

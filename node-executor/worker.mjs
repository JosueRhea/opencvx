// Runs actions of one deployment, one after the other. The keeper writes what to do to descriptor 4, one
// JSON message to a line, and reads log lines and results from descriptor 3. Everything else here is
// what code in Node.js finds around it: `Convex`, `console`, `require`, `process`.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { SourceMap, createRequire, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Console } from "node:console";
import { inspect } from "node:util";
import { Readable, Writable, pipeline } from "node:stream";

const { stringify, parse } = JSON;
const { writeSync } = fs;
const real = { fetch: globalThis.fetch, exit: process.exit.bind(process), setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, now: Date.now };

// Straight into the pipe, so that nothing is lost when the process ends right after.
const say = (m) => {
  const b = Buffer.from(stringify(m) + "\n");
  for (let at = 0; at < b.length; ) {
    try { at += writeSync(3, b, at); } catch (e) { if (e.code !== "EAGAIN") throw e; }
  }
};

// The action that the running code belongs to. Code that an earlier one left behind belongs to that one.
const current = new AsyncLocalStorage();
let running = null;
let modules = "", own = "";

// ---- Errors ---------------------------------------------------------------------------------------

const USER = "convex:/user";
const wordOf = (e) => {
  if (e === null || e === undefined) return "unknown error";
  try {
    const f = typeof e.message?.toString === "function" ? e.message.toString() : typeof e.toString === "function" ? e.toString() : undefined;
    return typeof f === "string" ? f : "unknown error";
  } catch {
    return "unknown error";
  }
};

const maps = new Map();
const mapOf = (file) => {
  if (!maps.has(file)) {
    let map = null;
    try { map = readMap(fs.readFileSync(path.join(modules, `${file}.map`), "utf8")); } catch {}
    maps.set(file, map);
  }
  return maps.get(file);
};
const readMap = (text) => {
  const payload = parse(text);
  const map = new SourceMap(payload);
  return (line, column) => {
    const e = map.findEntry(line, column);
    return e.originalSource === undefined ? null : { source: e.originalSource, line: e.originalLine, column: e.originalColumn };
  };
};

// One line of a stack, or nothing for code that is not the deployment's. The official backend looks one
// line too far down in the source map and counts lines from 0, so its positions are often a little off.
const mapped = (f) => {
  const { file, line, column } = f;
  if (file === null || line === null || column === null || !file.startsWith(`${USER}/`)) return null;
  // Code that several modules share is in modules of the bundler. Only a push shows their frames.
  if (!running?.analyzing && file.startsWith(`${USER}/_deps/`)) return null;
  const find = mapOf(file.slice(USER.length + 1));
  if (!find) return null;
  const at = find(line, column);
  return at ? { ...f, file: at.source, line: at.line, column: at.column } : f;
};
const placeIn = (f) => `${f.file}:${f.line}:${f.column}`;
const shown = (f) => {
  const { fn, method, type } = f, async = f.async ? "async " : "";
  if (f.construct) return `${async}new ${fn ?? "<anonymous>"} (${placeIn(f)})`;
  if (f.top) return `${async}${fn || "<anonymous>"} (${placeIn(f)})`;
  const name = fn ? `${type && fn.startsWith(type) ? `${type}.` : ""}${fn}${method && fn.endsWith(method) ? ` [as ${method}]` : ""}` : `${type ? `${type}.` : ""}${method ?? "<anonymous>"}`;
  return `${async}${name} (${placeIn(f)})`;
};
// The part of the convex package that calls a handler is no news to anybody.
const isPlumbing = (f) => f.file !== null && /udf-runtime\/src|convex\/src\/server\/impl/.test(f.file);
const FRAMES = "__frameData";
const framesOf = (e) => {
  void e?.stack;
  if (!e?.[FRAMES]) return "";
  const all = parse(e[FRAMES]).map(mapped).filter(Boolean);
  while (all.length && isPlumbing(all[0])) all.shift();
  while (all.length && isPlumbing(all.at(-1))) all.pop();
  return all.map((f) => `    at ${shown(f)}\n`).join("");
};

const inTrace = (f) => {
  const file = f.file === null ? "<unknown location>" : `${/^(convex|node):/.test(f.file) ? f.file : "bundledFunctions.js"}:${f.line}:${f.column}`;
  const name = f.fn || f.method;
  return `    at${f.async && name ? " async" : ""} ${name ? `${name} (${file})` : file}`;
};
Error.prepareStackTrace = (error, sites) => {
  const frames = sites.map((s) => {
    let file = s.getFileName() ?? null;
    if (file && modules && file.includes(modules)) file = USER + file.slice(file.indexOf(modules) + modules.length);
    return { file, line: s.getLineNumber(), column: s.getColumnNumber(), type: s.getTypeName(), fn: s.getFunctionName(), method: s.getMethodName(), top: s.isToplevel(), construct: s.isConstructor(), native: s.isNative(), eval: s.isEval() ? (s.getEvalOrigin() ?? "") : "", async: s.isAsync(), all: s.isPromiseAll(), index: s.getPromiseIndex() };
  });
  // An error that cannot take the frames makes this fail, as it does officially.
  Object.defineProperty(error, FRAMES, { value: stringify(frames), configurable: true });
  const text = wordOf(error);
  return `Error${text === "" ? "" : `: ${text}`}\n${frames.map(inTrace).join("\n")}`;
};

const MAX_MESSAGE = 65536;
// How a failure of the function itself is told. `name` stands before the message.
const uncaught = (e, name) => {
  const message = wordOf(e);
  const named = name ? (message ? `${name}: ${message}` : name) : message;
  // What another function has failed with says so already.
  return { text: (name && message.startsWith(`Uncaught ${name}: `) ? message : `Uncaught ${named}`).slice(0, MAX_MESSAGE) };
};
const isConvexError = (e) => typeof e === "object" && e !== null && Symbol.for("ConvexError") in e;

// ---- Console --------------------------------------------------------------------------------------

const MAX_LINES = 1024, MAX_CHARACTERS = 1048576;
const newLog = (put) => ({ put, lines: 0, characters: 0, full: false, timers: new Map() });
const print = (level, args) => {
  const log = current.getStore()?.log;
  if (!log || log.full) return;
  let parts = args.map((a) => inspect(a, { maxStringLength: 32768, customInspect: true })), text = parts.join(" ");
  if (log.characters + text.length > MAX_CHARACTERS) {
    log.full = true;
    text = "Log overflow (maximum 1M characters). Remaining log lines omitted.";
  } else if (log.lines >= MAX_LINES - 1) {
    log.full = true;
    text = `Log overflow (maximum ${MAX_LINES}). Remaining log lines omitted.`;
  }
  if (log.full) { level = "ERROR"; parts = [text]; }
  log.lines++;
  log.characters += text.length;
  log.put({ level, text, parts });
};
const label = (x) => (x === undefined ? "default" : x === null ? "null" : x.toString());
const timer = (more) => (x, ...rest) => {
  const log = current.getStore()?.log, name = label(x), at = log?.timers.get(name);
  if (at === undefined) return print("WARN", [`Timer '${name}' does not exist`]);
  if (more) return print("INFO", [`${name}: ${real.now() - at}ms`, ...rest]);
  log.timers.delete(name);
  print("INFO", [`${name}: ${real.now() - at}ms`]);
};
const nowhere = new Writable({ write: (_, __, done) => done() });
// The methods of Node.js that end in one of these, such as `table`, work through them. Others write nowhere.
const printer = Object.assign(new Console({ stdout: nowhere, stderr: nowhere }), {
  log: (...a) => print("LOG", a), debug: (...a) => print("DEBUG", a), info: (...a) => print("INFO", a), warn: (...a) => print("WARN", a), error: (...a) => print("ERROR", a),
  time: (x) => {
    const log = current.getStore()?.log, name = label(x);
    if (log?.timers.has(name)) print("WARN", [`Timer '${name}' already exists`]); else log?.timers.set(name, real.now());
  },
  timeLog: timer(true), timeEnd: timer(false),
});
Object.defineProperty(globalThis, "console", { value: printer, configurable: true, writable: true });

// ---- Calls into the deployment -------------------------------------------------------------------

const MAX_OPEN = 1000, ATTEMPTS = 5;
const isText = (x) => typeof x === "string";
const may = (check) => (x) => x === undefined || check(x);
const anything = () => true;
const isRecord = (x) => typeof x === "object" && x !== null && !Array.isArray(x);

const pause = (ms, signal) => new Promise((r) => { const t = real.setTimeout(r, ms); signal.addEventListener("abort", () => { real.clearTimeout(t); r(); }); });
const never = () => new Promise(() => {});
// Nothing was sent if the connection was never made.
const unsent = (e) => ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(e?.cause?.code);

// Calls the deployment. `safe` calls may be repeated: queries, and mutations that say which one they are.
const post = async (run, route, version, body, { safe = false, what, wrong } = {}) => {
  const { signal } = run.end, init = { method: "POST", body: stringify(body), headers: { "Content-Type": "application/json", "Convex-Client": `actions-${version}`, ...run.headers }, signal };
  const wait = (n) => pause(Math.random() * Math.min(20_000, 1000 * 2 ** n), signal);
  let r;
  // What the action did not wait for says nothing any more once it is over.
  try {
    for (let n = 0; ; n++) {
      try { r = await globalThis.fetch(`${run.url}/api/actions/${route}`, init); } catch (e) {
        if (signal.aborted) return await never();
        if (n + 1 >= ATTEMPTS || !(safe || unsent(e))) throw new Error(`Transient error while running ${what}: ${wordOf(e)}`);
        await wait(n);
        continue;
      }
      if (r.status < 500 || !safe || n + 1 >= ATTEMPTS) break;
      await wait(n);
      if (signal.aborted) return await never();
    }
    if (!r.ok && r.status !== 560) throw new Error(wrong ? await wrong(r) : await refusal(r, what));
  } catch (e) {
    if (signal.aborted) return await never();
    throw e;
  }
  try { return await r.json(); } catch {
    if (signal.aborted) return await never();
    throw new Error(`Transient error while running ${what}`);
  }
};
const refusal = async (r, what) => {
  const text = await r.text();
  return r.status === 400 ? `Invalid ${what} request: ${text}` : `Transient error while running ${what}`;
};

// Reads the arguments of a system call that must have these fields.
const read = (run, json, what, shape, own = true) => {
  const { requestId, ...args } = parse(json);
  if (own) {
    if (!requestId) throw new Error("Invalid syscall. The Convex syscalls are for internal Convex use and should not be called directly.");
    if (requestId !== run.id) throw new Error("Leftover state detected. This typically happens if there are dangling promises from a previous request. Did you forget to await your promises?");
  }
  if (!Object.entries({ version: isText, ...shape }).every(([k, check]) => check(args[k]))) throw new Error(`Invalid ${what} request with args ${stringify(args)}`);
  return args;
};
const FUNCTION = { name: may(isText), reference: may(isText), functionHandle: may(isText), args: isRecord };
const FILE = { storageId: isText };

// Asks for a file, or stores one. The public address of the deployment may lead back into the network of this
// machine, where actions may not go, and the server beside us has the same files. It finds the deployment by the
// host, which `fetch` does not let us name.
const atHome = (run, url, { method = "GET", headers = {}, body } = {}) => new Promise((ok, no) => {
  const { origin, host, pathname, search } = new URL(url), { signal } = run.end;
  if (!run.cloud || origin !== new URL(run.cloud).origin) return void globalThis.fetch(url, { method, headers, body, signal }).then(ok, no);
  const to = new URL(run.url);
  const q = http.request({ host: to.hostname, port: to.port, path: pathname + search, method, headers: { ...headers, Host: host, ...(body && { "Content-Length": body.size }) }, signal });
  q.on("error", no).on("response", (r) => {
    const given = Object.entries(r.headers).filter(([, v]) => typeof v === "string");
    ok(new Response(Readable.toWeb(r), { status: r.statusCode, headers: given }));
  });
  if (body) pipeline(Readable.fromWeb(body.stream()), q, () => {}); else q.end();
});

const calls = (kind) => async (run, json) => {
  const { version, name, reference, functionHandle, args } = read(run, json, kind, FUNCTION);
  const body = { path: name, reference, functionHandle, args };
  if (kind === "mutation") body.mutationIdentifier = { sessionId: run.session, requestId: run.mutations++ };
  const r = await post(run, kind, version, body, { safe: kind !== "action", what: kind, wrong: (x) => x.text() });
  if (r.status === "success") return r.value;
  if (r.status !== "error") throw new Error(`Transient error while running ${kind}`);
  const e = new Error(r.errorMessage);
  if (r.errorData !== undefined) Object.assign(e, { name: "ConvexError", data: r.errorData, [Symbol.for("ConvexError")]: true });
  throw e;
};
const files = (what, route) => async (run, json) => { const { version, storageId } = read(run, json, what, FILE); return await post(run, route, version, { storageId }, { what }); };
const uploadUrl = async (run, version) => (await post(run, "storage_generate_upload_url", version, {}, { what: "generate upload url" })).url;
const fileUrl = async (run, json) => (await files("storage get url", "storage_get_url")(run, json)).url;

const OPS = {
  "1.0/actions/query": calls("query"),
  "1.0/actions/mutation": calls("mutation"),
  "1.0/actions/action": calls("action"),
  "1.0/actions/schedule": async (run, json) => {
    const { version, name, reference, functionHandle, args, ts } = read(run, json, "schedule", { ...FUNCTION, args: anything, ts: (x) => typeof x === "number" });
    return (await post(run, "schedule_job", version, { reference, functionHandle, udfPath: name, udfArgs: args, scheduledTs: ts }, { what: "schedule" })).jobId;
  },
  "1.0/actions/cancel_job": async (run, json) => {
    const { version, id } = read(run, json, "cancel job", { id: isText });
    await post(run, "cancel_job", version, { id }, { what: "cancel job" });
    return null;
  },
  "1.0/actions/vectorSearch": async (run, json) => {
    const { version, query } = read(run, json, "vector search", {});
    return await post(run, "vector_search", version, { query }, { what: "vector search" });
  },
  "1.0/getUserIdentity": async (run, json) => { const { requestId } = parse(json); read(run, stringify({ requestId, version: "" }), "get user identity", {}); return run.identity; },
  "1.0/getFunctionMetadata": async (run) => run.meta.function,
  "1.0/getDeploymentMetadata": async (run) => run.meta.deployment,
  "1.0/getRequestMetadata": async (run) => run.meta.request,
  "1.0/storageGenerateUploadUrl": async (run, json) => await uploadUrl(run, read(run, json, "generate upload url", {}).version),
  "1.0/storageGetUrl": fileUrl,
  "1.0/storageGetMetadata": files("storage get metadata", "storage_get_metadata"),
  "1.0/storageDelete": files("storage delete", "storage_delete"),
  "1.0/createFunctionHandle": async (run, json) => {
    const { version, name, reference } = read(run, json, "create function handle", { name: may(isText), reference: may(isText) }, false);
    return (await post(run, "create_function_handle", version, { udfPath: name, reference }, { what: "create function handle" })).handle;
  },
  "1.0/signJwt": async (run, json) => {
    const { version, claims, expiresInSeconds } = read(run, json, "sign JWT", { claims: isRecord, expiresInSeconds: (x) => typeof x === "number" }, false);
    return (await post(run, "sign_jwt", version, { claims, expiresInSeconds }, { safe: true, what: "sign JWT" })).token;
  },
  "1.0/createServiceToken": async (run, json) => {
    const { version, service } = read(run, json, "create service token", { service: isText }, false);
    const [route, body] = service === "ai-gateway" ? ["create_service_token", {}] : ["create_integration_runtime_token", { integration: service }];
    return (await post(run, route, version, body, { safe: true, what: "create service token" })).token;
  },
  "1.0/getServiceUrl": async (run, json) => (await post(run, "get_service_url", read(run, json, "get service url", { service: isText }, false).version, {}, { safe: true, what: "get service url" })).url,
  "1.0/auditLog": async (run, json) => { const { version, body } = read(run, json, "audit log", { body: isRecord }, false); return await post(run, "audit_log", version, { body }, { what: "audit log" }); },
  "1.0/schedule": async () => { throw new Error("The mutation scheduler is being used outside of a Convex mutation. Didyou mean to use `ctx.mutation` to access the database?"); },
};
OPS["actions/schedule"] = OPS["1.0/actions/schedule"];

const blobArgs = (run, a, names, what) => {
  if (names.some((n) => a[n] === undefined)) throw new Error(`${names[0]}, ${names[1]}, and ${names[2]} are required for ${what}`);
  read(run, stringify({ requestId: a.requestId, version: "" }), what, {});
};
// Blobs do not go through JSON.
const BLOBS = {
  "storage/storeBlob": async (run, a) => {
    blobArgs(run, a, ["requestId", "blob", "version"], "storeBlob");
    if (!(a.blob instanceof Blob)) throw new Error("store() expects a Blob. If you are trying to store a Request, `await request.blob()` will give you the correct input.");
    const headers = { "Content-Type": a.blob.type };
    if (a.options?.sha256 !== undefined) headers.Digest = `sha-256=${a.options.sha256}`;
    const r = await atHome(run, await uploadUrl(run, a.version), { method: "POST", body: a.blob, headers });
    if (!r.ok) throw new Error(`Error uploading file: ${await r.text()}`);
    const { storageId } = await r.json();
    if (storageId === undefined) throw new Error("Did not get a storageId in store blob response");
    return storageId;
  },
  "storage/getBlob": async (run, a) => {
    blobArgs(run, a, ["requestId", "storageId", "version"], "getBlob");
    const url = await fileUrl(run, stringify({ requestId: a.requestId, version: a.version, storageId: a.storageId }));
    return url === null ? null : await (await atHome(run, url)).blob();
  },
};

const caller = () => current.getStore()?.run ?? (() => { throw new Error("Cannot invoke syscall during module imports"); })();
const unknown = (op) => new Error(`Unknown operation ${op}`);
globalThis.Convex = {
  syscall: (op) => {
    caller();
    if (["1.0/queryCleanup", "1.0/queryStream", "1.0/db/normalizeId"].includes(op)) throw new Error("The Convex database object is being used outside of a Convex query or mutation. Didyou mean to use `ctx.query` or `ctx.mutation` to access the database?");
    throw unknown(op);
  },
  asyncSyscall: (op, json) => {
    const run = caller();
    return (async () => {
      if (run.open.size && [...run.open.values()].reduce((a, b) => a + b) >= MAX_OPEN) throw new Error("Too many concurrent operations. See https://docs.convex.dev/functions/actions#limits for more information.");
      run.open.set(op, (run.open.get(op) ?? 0) + 1);
      try {
        if (!Object.hasOwn(OPS, op)) throw unknown(op);
        return stringify(await OPS[op](run, json));
      } finally {
        run.open.set(op, run.open.get(op) - 1);
      }
    })();
  },
  jsSyscall: (op, args) => {
    const run = caller();
    return (async () => {
      if (!Object.hasOwn(BLOBS, op)) throw unknown(op);
      try { return await BLOBS[op](run, args); } catch (e) { if (run.end.signal.aborted) return await never(); throw e; }
    })();
  },
};
const warnOfOpen = (run) => {
  for (const [op, n] of run.open) if (n > 0) print("WARN", [`You have an outstanding ${op.replace(/^1\.0\//, "").replace(/^actions\//, "").replace(/^storage/, "storage ")} call. Operations should be awaited or they might not run. Not awaiting promises might result in unexpected failures. See https://docs.convex.dev/functions/actions#dangling-promises for more information.`]);
};

// ---- The surroundings ----------------------------------------------------------------------------

const surround = (file) => {
  const require = createRequire(file);
  for (const [k, value] of Object.entries({ require, module: { exports: {} }, exports: {}, __filename: file, __dirname: path.dirname(file) })) if (!(k in globalThis)) Object.defineProperty(globalThis, k, { value, writable: true, configurable: true });
};
// /tmp may be shared or closed, so whoever asks for the place for temporary files gets the process's own.
const setUp = (task) => {
  modules = path.join(fs.realpathSync(task.dir), "modules");
  own = task.own;
  os.tmpdir = () => own;
  syncBuiltinESMExports();
};
const setVariables = (env) => {
  for (const k of Object.keys(process.env)) if (!(k in env) && !["PATH", "LANG", "TZ"].includes(k)) delete process.env[k];
  Object.assign(process.env, env);
};

// The end of the process, whatever the action goes on to do.
const last = (err) => {
  if (running) say({ t: "done", last: true, err });
  running = null;
  real.exit(1);
};
const crashed = (kind) => (e) => {
  // A module may leave a promise that fails before anybody can listen. While it loads, that is no error.
  if (running?.loading && kind === "unhandledRejection") return;
  last({ ...uncaught(e, kind), frames: framesOf(e) });
};
process.on("unhandledRejection", crashed("unhandledRejection"));
process.on("uncaughtException", crashed("uncaughtException"));
process.exit = function exit(code) {
  const message = `process.exit() called with ${code === undefined ? "no exit code" : `exit code ${code}`}`;
  const e = new Error(message);
  Error.captureStackTrace(e, exit);
  if (running?.analyzing) last({ text: `Uncaught ${message}`, frames: framesOf(e), logs: running.logs });
  last({ ...uncaught(e, "process.exit"), frames: framesOf(e) });
};

// ---- Running an action ---------------------------------------------------------------------------

const refused = (text) => ({ err: { text } });
const perform = async (task, run) => {
  const file = path.join(modules, task.path);
  if (!fs.existsSync(file)) return refused(`Couldn't find module source for ${task.path}`);
  surround(file);
  let f;
  try { f = (await import(pathToFileURL(file).href))[task.name]; } catch (e) { return refused(wordOf(e)); }
  running.loading = false;
  if (!f) return refused(`Couldn't find action \`${task.name}\` in \`${task.path}\``);
  if (!("isAction" in f && "invokeAction" in f)) return refused(`\`${task.name}\` wasn't registered as a Convex action in \`${task.path}\``);
  const late = Symbol();
  let out, clock;
  try {
    out = await Promise.race([f.invokeAction(run.id, task.args), new Promise((r) => { clock = real.setTimeout(r, task.timeout * 1000, late); })]);
  } catch (e) {
    try {
      void e?.stack;
      return { err: { ...uncaught(e, e?.name === undefined ? "" : String(e?.name)), frames: framesOf(e), ...(isConvexError(e) && { data: isText(e.data) ? e.data : (stringify(e.data) ?? "null") }) } };
    } catch (x) {
      return refused(wordOf(x));
    }
  } finally {
    real.clearTimeout(clock);
  }
  // The action goes on, so this process is of no more use.
  if (out === late) return { last: true, ...refused(`Action \`${task.name}\` execution timed out (maximum duration ${task.timeout}s)`) };
  if (!isText(out)) return refused(`Action \`${task.name}\` did not return a string (returned \`${String(out)}\`)`);
  warnOfOpen(run);
  return { ok: out };
};

// ---- Looking at pushed modules --------------------------------------------------------------------

const KINDS = [["Action", ["isAction", "invokeAction"]], ["Query", ["isQuery", "invokeQuery"]], ["Mutation", ["isMutation", "invokeMutation"]], ["HttpAction", ["isHttp", "invokeHttpAction"]], ["HttpAction", ["isHttp", "invokeHttpEndpoint"]]];
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const exported = (f, name) => {
  if (!has(f, name) || typeof f[name] !== "function") return null;
  const text = f[name]();
  return isText(text) ? stringify(parse(text)) : null;
};
// Where each export is defined. Node.js does not tell where a function begins, so this goes by the shape of
// what esbuild writes: `var name = ...` at the start of a line, and one list of exports.
const linesOf = (source, names) => {
  const rows = source.split("\n").map((l) => l.trim());
  const defined = new Map(), exports = new Map();
  rows.forEach((l, i) => { const m = /^var (\w+) =/.exec(l); if (m) defined.set(m[1], i + 1); });
  const add = (item, complain) => {
    const m = /^(\w+)(?: as (\w+))?$/.exec(item);
    if (m) exports.set(m[2] ?? m[1], m[1]); else complain();
  };
  const short = rows.findIndex((l) => /^export \{[\w, ]+\};$/.test(l)), long = rows.indexOf("export {");
  if (short >= 0 && (long < 0 || short < long)) {
    for (const item of rows[short].slice(8, -2).split(",").map((x) => x.trim())) add(item, () => printer.warn(`Item ${item} in ${rows[short]} didn't match item regex`));
  } else if (long >= 0) {
    for (let i = long + 1; i < rows.length && rows[i] !== "};"; i++) if (rows[i] !== "export {") add(rows[i].replace(/,$/, ""), () => printer.warn(`Line ${rows[i]} did not match export regex`));
  }
  const out = new Map();
  for (const name of names) {
    const inner = exports.get(name);
    if (inner === undefined) printer.warn(`Couldn't find export ${name} in `, exports);
    else if (!defined.has(inner)) printer.warn(`Couldn't find line number for ${name} -> ${inner} in `, defined);
    else out.set(name, defined.get(inner));
  }
  return out;
};
const functionsIn = async (name) => {
  const file = path.join(modules, name);
  surround(file);
  const found = [];
  for (const [key, f] of Object.entries(await import(pathToFileURL(file).href))) {
    if (f === undefined || f === null) continue;
    const kind = KINDS.find(([, marks]) => marks.every((k) => has(f, k)))?.[0];
    if (!kind) continue;
    const open = has(f, "isPublic"), internal = has(f, "isInternal");
    const args = exported(f, "exportArgs"), returns = exported(f, "exportReturns");
    if (!(open && internal)) found.push({ name: key, udfType: kind, visibility: open ? { kind: "public" } : internal ? { kind: "internal" } : null, args, returns });
  }
  const lines = linesOf(fs.readFileSync(file, "utf8"), found.map((f) => f.name));
  const find = mapOf(name);
  for (const f of found) {
    const at = find?.(lines.get(f.name) ?? 0, 0);
    f.pos = at ? { path: name, start_lineno: at.line, start_col: at.column } : null;
  }
  return found;
};
const look = async (task, logs) => {
  const out = {};
  for (const name of task.paths) {
    try { out[name] = await functionsIn(name); } catch (e) {
      let frames = "";
      try { frames = framesOf(e); } catch {}
      return { err: { text: `Uncaught Failed to analyze ${name}: ${wordOf(e)}`, frames, logs } };
    }
  }
  return { modules: out, logs };
};

// ---- The loop --------------------------------------------------------------------------------------

const work = async (task) => {
  setUp(task);
  setVariables(task.env);
  const logs = [];
  if (task.op === "analyze") {
    running = { loading: true, analyzing: true, logs };
    const out = await current.run({ log: newLog(({ level, text }) => logs.push(`[${level}] ${text}`)) }, () => look(task, logs));
    say({ t: "done", ...out });
    running = null;
    return;
  }
  const run = { id: task.id, url: task.url, cloud: task.env.CONVEX_CLOUD_URL, headers: task.headers, identity: task.identity, meta: task.meta, session: randomUUID(), mutations: 0, open: new Map(), end: new AbortController() };
  running = { loading: true };
  const mine = running;
  const store = { run, log: newLog((line) => { if (running === mine) say({ t: "log", ...line }); }) };
  const { last: ends, ...out } = await current.run(store, () => perform(task, run));
  if (running !== mine) return;
  say(ends ? { t: "done", last: true, ...out } : { t: "done", ...out });
  running = null;
  run.end.abort();
};

let rest = [];
new net.Socket({ fd: 4 }).on("data", (b) => {
  for (let at; (at = b.indexOf(10)) >= 0; b = b.subarray(at + 1)) {
    const text = Buffer.concat([...rest, b.subarray(0, at)]).toString();
    rest = [];
    void work(parse(text));
  }
  rest.push(b);
}).on("end", () => real.exit(0));

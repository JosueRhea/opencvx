// The JavaScript side of a function run. It evaluates to a function that native/jsx.cpp calls once
// per fresh context, with the native primitives as `N`, before any user module. What it returns are
// the entry points: `start(init)`, `again(init)` for a later run in the same context, `event(kind, id, text, bytes)`, `unhandled(value)` and `stack`.
//
// Messages to src/exec: {"t":"sys","id","op","args"}  {"t":"stream","id","args"}  {"t":"cleanup","id"}
//   {"t":"log","level","text"}  {"t":"done","ok"|"err"}  {"t":"head","status","headers"}
//   {"blob":n,"t":"part"}  {"t":"end"}  {"t":"more"}
// Everything big is built when it is first used: most runs are small queries, and a context is new
// each time.
(N) => {
  "use strict";
  const G = globalThis;
  const { stringify, parse } = JSON;
  const { defineProperty, defineProperties, hasOwn } = Object;
  const noop = () => {};
  const post = (m) => N.post(stringify(m));
  const define = (o, k, value, enumerable = false) => defineProperty(o, k, { value, writable: true, configurable: true, enumerable });

  // Internal names. They stay right when an app replaces a global.
  const L = {};
  const provide = (names, make) => {
    let made;
    for (const k of names) {
      const get = () => {
        made ??= make();
        define(L, k, made[k]);
        return made[k];
      };
      defineProperty(L, k, { get, configurable: true });
    }
  };
  const tag = (C, name = C.name) => defineProperty(C.prototype, Symbol.toStringTag, { value: name, configurable: true });
  const need = (n, got, method, on) => {
    if (got < n) throw new TypeError(`Failed to execute '${method}' on '${on}': ${n} argument${n > 1 ? "s" : ""} required, but only ${got} present.`);
  };

  // ---- The run -----------------------------------------------------------------------------------
  let init = {};
  let importing = false;
  let finished = false;
  let response = null;
  const pure = () => init.kind === "query" || init.kind === "mutation";
  const NODE = "Consider calling an action defined in Node.js instead (https://docs.convex.dev/functions/actions).";
  const ACTION = "in queries and mutations. Please consider using an action. See https://docs.convex.dev/functions/actions for more details.";

  // ---- Errors ------------------------------------------------------------------------------------
  // Frames are kept beside the error, so that a frozen error, or one whose stack was replaced, has none.
  const FRAMES = Symbol("frames");
  const IMPL = /\/convex\/src\/server\/impl\//;
  const frame = (s) => {
    const all = s.isPromiseAll?.() ? "all" : s.isPromiseAny?.() ? "any" : null;
    if (all) return `async Promise.${all} (index ${s.getPromiseIndex()})`;
    const file = s.getFileName();
    if (file === "opencvx:runtime") return null;
    let where = "<anonymous>";
    if (file && !s.isNative()) {
      const at = N.map(file, s.getLineNumber(), s.getColumnNumber());
      if (!at) return null;
      where = `${at[0]}:${at[1]}:${at[2]}`;
    }
    const fn = s.getFunctionName(), found = s.getMethodName();
    // The reference's engine finds a method only under the function's own name, or the end of one that it made
    // up, such as `e.invoke`.
    const method = fn?.replace(/^([gs]et |.*\.)/, "") === found ? found : null;
    const what = s.isConstructor() ? `new ${fn || "<anonymous>"}` : s.isToplevel() ? fn || "<anonymous>" : fn ? (method && !fn.endsWith("<computed>") ? `${fn} [as ${method}]` : fn) : "<anonymous>";
    return `${s.isAsync() ? "async " : ""}${what} (${where})`;
  };
  // `queryStream` returns before the server has looked at the query. If the query is wrong, the next
  // read says so, and convex/server makes a new error of that. It gets the frames that it would have
  // if `queryStream` had failed: message -> frames.
  const broken = new Map();
  const stack = (error, sites) => {
    // What the engine calls on behalf of this file is as invisible as the file.
    const ours = (s) => !s || s.getFileName() === "opencvx:runtime";
    const lines = sites.map((s, i) => (!s.getFileName() && !s.isAsync() && ours(sites[i + 1]) ? null : frame(s))).filter((x) => x !== null);
    while (lines.length && IMPL.test(lines[0])) lines.shift();
    while (lines.length && IMPL.test(lines[lines.length - 1])) lines.pop();
    const early = broken.size ? broken.get(Object.getOwnPropertyDescriptor(error, "message")?.value) : undefined;
    const text = early ?? lines.map((x) => `    at ${x}`).join("\n");
    try {
      defineProperty(error, FRAMES, { value: text, configurable: true });
    } catch {}
    return text;
  };
  const framesOf = (e) => {
    try {
      void e.stack;
      const f = e[FRAMES];
      return typeof f === "string" && f ? f + "\n" : "";
    } catch {
      return "";
    }
  };
  const MAX_MESSAGE = 65536;
  const wordError = (e) => {
    let name = "Error", message = "";
    try {
      name = e.name === undefined ? "Error" : String(e.name);
      message = e.message === undefined ? "" : String(e.message);
    } catch {}
    // An import that failed names the module that asked, not an error.
    if (/^convex:\/\S+:\d+:\d+: Couldn't find JavaScript module '/.test(message)) return message;
    // The error of a function this one called has been worded already.
    if (message.startsWith(`Uncaught ${name}: `)) return message;
    return "Uncaught " + (name && message ? `${name}: ${message}` : name || message);
  };
  const describe = (e) => {
    const isError = e instanceof Error;
    let text = isError ? wordError(e) : String(N.thrown(e));
    if (text.length > MAX_MESSAGE) text = text.slice(0, MAX_MESSAGE);
    const err = { text, frames: isError ? framesOf(e) : "" };
    try {
      if (isError && Symbol.for("ConvexError") in e) err.data = typeof e.data === "string" ? e.data : (stringify(e.data) ?? "null");
    } catch {}
    return err;
  };
  // Ends the run with an error that `catch` does not see.
  const fatal = (text) => {
    const e = {};
    Error.captureStackTrace(e, fatal);
    N.fatal(stringify({ text, frames: framesOf(e) }));
    // The end comes at the next interrupt check.
    for (;;);
  };
  const unsupported = (what) => fatal(`Not implemented: ${what}. ${NODE}`);

  // ---- Showing values in logs --------------------------------------------------------------------
  const ESCAPES = { 8: "b", 9: "t", 10: "n", 12: "f", 13: "r" };
  const quote = (s) => {
    const body = s.replace(/['\\]/g, "\\$&").replace(/[\x00-\x1f]/g, (c) => {
      const n = c.charCodeAt(0);
      return "\\" + (ESCAPES[n] ?? "x" + n.toString(16).toUpperCase().padStart(2, "0"));
    });
    return `'${body}'`;
  };
  const MAX_SHOWN = 5;
  const show = (v, depth = 0, seen = [], lines = true) => {
    if (v === null) return "null";
    switch (typeof v) {
      case "string": return quote(v);
      case "number": return Object.is(v, -0) ? "-0" : String(v);
      case "bigint": return `${v}n`;
      case "undefined": case "boolean": case "symbol": return String(v);
    }
    if (v === env) return "[process.env]";
    if (typeof v === "object" && depth >= MAX_SHOWN) return Array.isArray(v) ? "[Array]" : "[Object]";
    if (seen.includes(v)) return "[Circular]";
    const inside = [...seen, v];
    const sub = (x, flat) => show(x, depth + 1, inside, lines && !flat);
    const pad = "  ".repeat(depth);
    const block = (xs) => (xs.length ? `\n${pad}  ${xs.join(`,\n${pad}  `)}\n${pad}` : "");
    const props = () => {
      const isArray = Array.isArray(v);
      const xs = [];
      if (isArray) for (let i = 0; i < v.length; i++) xs.push(hasOwn(v, i) ? sub(v[i]) : "");
      for (const k in v) {
        if (!hasOwn(v, k) || (isArray && String(Number(k)) === k && k < v.length)) continue;
        xs.push(`${/[^\w$]/.test(k) ? quote(k) : k}: ${sub(v[k])}`);
      }
      for (const k of Object.getOwnPropertySymbols(v)) if (Object.prototype.propertyIsEnumerable.call(v, k)) xs.push(`[${String(k)}]: ${sub(v[k])}`);
      return xs;
    };
    if (typeof v === "function") {
      const xs = props();
      return `[Function${v.name ? `: ${v.name}` : " (anonymous)"}]${xs.length ? ` { ${xs.join(", ")} }` : ""}`;
    }
    if (Array.isArray(v)) {
      const xs = props();
      if (!xs.length) return "[]";
      return lines && xs.some((x) => x.includes("\n")) ? `[${block(xs)}]` : `[ ${xs.join(", ")} ]`;
    }
    if (v instanceof Error) {
      const xs = props();
      if (hasOwn(v, "cause") && !Object.prototype.propertyIsEnumerable.call(v, "cause")) xs.unshift(`[cause]: ${sub(v.cause)}`);
      return xs.length ? `{ [${String(v)}] ${xs.join(", ")} }` : `[${String(v)}]`;
    }
    if (typeof v.inspect === "function") return String(v.inspect());
    const kind = Object.prototype.toString.call(v);
    const group = (name, xs) => `${name} (${v.size}) {${lines ? block(xs) : xs.join(", ")}}`;
    if (v instanceof Map) return group("Map", Array.from(v, ([k, x]) => `${sub(k, true)} => ${sub(x)}`));
    if (v instanceof Set) return group("Set", Array.from(v, (x) => sub(x)));
    if (v instanceof WeakMap) return "WeakMap { ? }";
    if (v instanceof WeakSet) return "WeakSet { ? }";
    if (v instanceof Number || v instanceof Boolean || v instanceof String || v instanceof BigInt || v instanceof Symbol) return `Object(${show(v.valueOf())})`;
    if (v === G) return "{ [object globalThis] }";
    if (kind === "[object Date]" || kind === "[object RegExp]") return String(v);
    const xs = props();
    const proto = Object.getPrototypeOf(v);
    const plain = proto === Object.prototype;
    const bare = v instanceof Object ? "" : "null prototype";
    const label = !plain && Symbol.toStringTag in v ? kind.slice(8, -1) : bare ? "Object" : "";
    const own = !plain && typeof v.constructor === "function" && v.constructor.name ? v.constructor.name + " " : "";
    const head = own + (label || bare ? `[${[label, bare].filter(Boolean).join(": ")}] ` : "");
    if (!xs.length) return `${head}{}`;
    return lines ? `${head}{${block(xs)}}` : `${head}{ ${xs.join(", ")} }`;
  };

  // ---- Console -----------------------------------------------------------------------------------
  const MAX_LINE = 32768;
  let lines = 0;
  // `parts` are the arguments as text. A line that is too long ends within one of them.
  const log = (level, parts) => {
    // A query keeps 256 lines; the server says so in the last one.
    if (pure() && ++lines > 300) return;
    let text = parts.join(" "), cut;
    if (text.length * 3 > MAX_LINE) {
      let room = MAX_LINE;
      for (let i = 0; i < parts.length && !cut; i++) {
        if (i > 0 && room-- === 0) {
          parts = parts.slice(0, i);
          cut = true;
          break;
        }
        const bytes = N.utf8Encode(parts[i]);
        if (bytes.length > room) {
          const some = bytes.subarray(0, room);
          parts = [...parts.slice(0, i), N.utf8Decode(some.subarray(0, N.utf8Valid(some)))];
          cut = true;
        } else room -= bytes.length;
      }
      if (cut) text = parts.join(" ") + " (truncated due to length)";
    }
    post({ t: "log", level, text, parts, cut });
  };
  const words = (args) => args.map((a) => show(a));
  const clocks = new Map();
  const lap = (label, rest, last) => {
    label = String(label);
    const from = clocks.get(label);
    if (from === undefined) return log("WARN", [`Timer '${label}' does not exist`]);
    if (last) clocks.delete(label);
    log("INFO", [`${label}: ${uptime() - from}ms`, ...words(rest)]);
  };
  const console = {
    debug: (...a) => log("DEBUG", words(a)),
    error: (...a) => log("ERROR", words(a)),
    info: (...a) => log("INFO", words(a)),
    log: (...a) => log("LOG", words(a)),
    warn: (...a) => log("WARN", words(a)),
    trace: (...a) => {
      const e = {};
      Error.captureStackTrace(e);
      log("LOG", [...words(a), "\n" + framesOf(e)]);
    },
    time: (label = "default") => {
      label = String(label);
      if (clocks.has(label)) log("WARN", [`Timer '${label}' already exists`]);
      else clocks.set(label, uptime());
    },
    timeLog: (label = "default", ...a) => lap(label, a, false),
    timeEnd: (label = "default") => lap(label, [], true),
  };

  // ---- Environment and time ----------------------------------------------------------------------
  let vars = {};
  // What an app assigns to a variable is kept, but never read back.
  // The server counts the variables a query has asked for, so its next message names the new ones.
  const known = new Set();
  let asked = [];
  const env = new Proxy({}, {
    get: (own, k) => {
      if (typeof k !== "string") return own[k];
      if (!known.has(k) && known.size < 5000) {
        known.add(k);
        asked.push(k);
      }
      return hasOwn(vars, k) ? vars[k] : undefined;
    },
  });
  const askedFor = () => {
    if (!asked.length) return undefined;
    const vars = asked;
    asked = [];
    return vars;
  };
  const process = { env };
  const now = Date.now;
  let began = 0;
  // Milliseconds since the run began. It stands still in queries, like the clock does.
  const uptime = () => Math.max(0, now() - began);
  // The clock itself is set in native code, for Date, Temporal and Intl alike.
  defineProperty(Date, "length", { value: 0, configurable: true });
  const pool = new Uint32Array(64);
  let left = 0;
  const random = () => {
    if (left < 2) {
      N.random(pool);
      left = pool.length;
    }
    const high = pool[--left] >>> 6, low = pool[--left] >>> 5;
    return (high * 134217728 + low) / 9007199254740992;
  };
  defineProperty(random, "name", { value: "random" });
  define(Math, "random", random);

  // ---- Timers ------------------------------------------------------------------------------------
  const timers = new Map();
  let timerId = 0;
  const setTimer = (name, every) =>
    ({
      [name](f, ms, ...args) {
        if (typeof f === "string") unsupported(`code string argument for ${name}`);
        if (pure()) fatal(`Uncaught Error: Can't use ${name} ${ACTION}`);
        const id = ++timerId;
        const wait = Number(ms) || 0;
        timers.set(id, { f, wait, args, every, context: N.getContext() });
        N.timer(id, wait);
        return id;
      },
    })[name];
  const clearTimer = (name) =>
    ({
      [name](id) {
        if (timers.delete(id)) N.clearTimer(id);
      },
    })[name];
  const timerFired = (id) => {
    const t = timers.get(id);
    if (!t) return;
    if (t.every) N.timer(id, t.wait);
    else timers.delete(id);
    N.setContext(t.context);
    try {
      t.f.apply(G, t.args);
    } finally {
      N.setContext(undefined);
    }
  };
  const sleep = (ms) =>
    new Promise((resolve) => {
      const id = ++timerId;
      timers.set(id, { f: resolve, wait: ms, args: [], every: false });
      N.timer(id, ms);
    });

  // ---- Events ------------------------------------------------------------------------------------
  // Nothing is an event before there is that class.
  let eventState = () => undefined;
  provide(["Event"], () => {
    class Event {
      #s;
      static {
        eventState = (e) => (typeof e === "object" && e !== null && #s in e ? e.#s : undefined);
      }
      constructor(type, options = {}) {
        this.#s = {
          type: String(type), bubbles: !!options?.bubbles, cancelable: !!options?.cancelable, composed: !!options?.composed,
          target: null, current: null, phase: 0, prevented: false, stopped: false, halted: false, time: now(),
        };
        defineProperty(this, "isTrusted", { value: false, enumerable: true });
      }
      get type() { return this.#s.type; }
      get target() { return this.#s.target; }
      get srcElement() { return this.#s.target; }
      get currentTarget() { return this.#s.current; }
      get eventPhase() { return this.#s.phase; }
      get bubbles() { return this.#s.bubbles; }
      get cancelable() { return this.#s.cancelable; }
      get composed() { return this.#s.composed; }
      get defaultPrevented() { return this.#s.prevented; }
      get returnValue() { return !this.#s.prevented; }
      get cancelBubble() { return this.#s.stopped; }
      get initialized() { return true; }
      get timeStamp() { return this.#s.time; }
      composedPath() { return this.#s.current ? [this.#s.current] : []; }
      preventDefault() { if (this.#s.cancelable) this.#s.prevented = true; }
      stopPropagation() { this.#s.stopped = true; }
      stopImmediatePropagation() { this.#s.stopped = this.#s.halted = true; }
    }
    defineProperties(Event, { NONE: { value: 0 }, CAPTURING_PHASE: { value: 1 }, AT_TARGET: { value: 2 }, BUBBLING_PHASE: { value: 3 } });
    tag(Event);
    return { Event };
  });

  const listeners = new WeakMap();
  class EventTarget {
    addEventListener(type, f, options) {
      need(2, arguments.length, "addEventListener", "EventTarget");
      if (f === null || f === undefined) return;
      const self = this ?? G;
      if (!listeners.has(self)) listeners.set(self, []);
      const all = listeners.get(self);
      const capture = typeof options === "object" ? !!options?.capture : !!options;
      type = String(type);
      if (!all.some((x) => x.type === type && x.f === f && x.capture === capture)) all.push({ type, f, capture, once: !!options?.once });
      options?.signal?.addEventListener?.("abort", () => self.removeEventListener(type, f, options), { once: true });
    }
    removeEventListener(type, f, options) {
      need(2, arguments.length, "removeEventListener", "EventTarget");
      const all = listeners.get(this ?? G);
      const capture = typeof options === "object" ? !!options?.capture : !!options;
      const at = all ? all.findIndex((x) => x.type === String(type) && x.f === f && x.capture === capture) : -1;
      if (at >= 0) all.splice(at, 1);
    }
    dispatchEvent(event) {
      need(1, arguments.length, "dispatchEvent", "EventTarget");
      const self = this ?? G;
      const s = eventState(event);
      if (!s) throw new TypeError("Cannot set properties of undefined (setting 'target')");
      Object.assign(s, { target: self, current: self, phase: 2 });
      for (const x of [...(listeners.get(self) ?? [])]) {
        if (x.type !== s.type || !listeners.get(self).includes(x)) continue;
        if (x.once) listeners.get(self).splice(listeners.get(self).indexOf(x), 1);
        if (typeof x.f === "function") x.f.call(self, event);
        else x.f.handleEvent?.(event);
        if (s.halted) break;
      }
      Object.assign(s, { current: null, phase: 0, stopped: false, halted: false });
      return !s.prevented;
    }
    getParent() { return null; }
  }
  tag(EventTarget);
  class Window extends EventTarget {}
  tag(Window);

  provide(["DOMException", "QuotaExceededError"], () => {
    // Not a real Error underneath, so that cloning one gives a plain object.
    const CODES = {
      IndexSizeError: 1, HierarchyRequestError: 3, WrongDocumentError: 4, InvalidCharacterError: 5, NoModificationAllowedError: 7, NotFoundError: 8,
      NotSupportedError: 9, InUseAttributeError: 10, InvalidStateError: 11, SyntaxError: 12, InvalidModificationError: 13, NamespaceError: 14,
      InvalidAccessError: 15, TypeMismatchError: 17, SecurityError: 18, NetworkError: 19, AbortError: 20, URLMismatchError: 21, QuotaExceededError: 22,
      TimeoutError: 23, InvalidNodeTypeError: 24, DataCloneError: 25,
    };
    class DOMException {
      #name;
      #message;
      constructor(message = "", options = "Error") {
        this.#message = String(message);
        this.#name = typeof options === "object" && options !== null ? String(options.name ?? "Error") : String(options);
        if (typeof options === "object" && options !== null && "cause" in options) define(this, "cause", options.cause);
        Error.captureStackTrace(this, new.target);
      }
      get name() { return this.#name; }
      get message() { return this.#message; }
      get code() { return CODES[this.#name] ?? 0; }
    }
    Object.setPrototypeOf(DOMException.prototype, Error.prototype);
    tag(DOMException);
    // Spelled out, because a regular expression here would give every isolate native code.
    const CONSTANTS = "INDEX_SIZE:1 HIERARCHY_REQUEST:3 WRONG_DOCUMENT:4 INVALID_CHARACTER:5 NO_MODIFICATION_ALLOWED:7 NOT_FOUND:8 NOT_SUPPORTED:9 IN_USE_ATTRIBUTE:10 INVALID_STATE:11 SYNTAX:12 INVALID_MODIFICATION:13 NAMESPACE:14 INVALID_ACCESS:15 TYPE_MISMATCH:17 SECURITY:18 NETWORK:19 ABORT:20 URL_MISMATCH:21 QUOTA_EXCEEDED:22 TIMEOUT:23 INVALID_NODE_TYPE:24 DATA_CLONE:25 DOMSTRING_SIZE:2 NO_DATA_ALLOWED:6 VALIDATION:16";
    for (const x of CONSTANTS.split(" ")) {
      const [k, code] = x.split(":");
      for (const o of [DOMException, DOMException.prototype]) defineProperty(o, k + "_ERR", { value: +code, enumerable: true });
    }
    class QuotaExceededError extends DOMException {
      #quota;
      #requested;
      constructor(message = "", options = {}) {
        super(message, "QuotaExceededError");
        this.#quota = options?.quota ?? null;
        this.#requested = options?.requested ?? null;
      }
      get quota() { return this.#quota; }
      get requested() { return this.#requested; }
    }
    tag(QuotaExceededError);
    return { DOMException, QuotaExceededError };
  });

  provide(["AbortSignal", "AbortController"], () => {
    class AbortSignal extends EventTarget {
      constructor() {
        super();
        for (const [k, v] of [["aborted", false], ["reason", undefined], ["onabort", null]]) define(this, k, v);
      }
      static timeout(ms) {
        const s = new AbortSignal();
        void sleep(ms).then(() => signalAbort(s, new L.DOMException("The operation timed out.", "TimeoutError")));
        return s;
      }
      static any(signals) {
        const s = new AbortSignal();
        for (const x of signals) {
          if (x.aborted) {
            signalAbort(s, x.reason);
            return s;
          }
        }
        for (const x of signals) x.addEventListener("abort", () => s.aborted || signalAbort(s, x.reason), { once: true });
        return s;
      }
      dispatchEvent(event) {
        if (event.type === "abort" && typeof this.onabort === "function") this.onabort.call(this, event);
        return super.dispatchEvent(event);
      }
      throwIfAborted() {
        if (this.aborted) throw this.reason;
      }
      toString() { return "[object AbortSignal]"; }
    }
    tag(AbortSignal);
    const signalAbort = (s, reason) => {
      s.aborted = true;
      s.reason = reason;
      s.dispatchEvent(new L.Event("abort"));
    };
    class AbortController {
      constructor() { this.signal = new AbortSignal(); }
      abort(reason) { signalAbort(this.signal, reason === undefined ? new L.DOMException("This operation was aborted", "AbortError") : reason); }
      toString() { return "[object AbortController]"; }
    }
    tag(AbortController);
    return { AbortSignal, AbortController };
  });

  // ---- Bytes and text ----------------------------------------------------------------------------
  const isBuffer = (v) => v instanceof ArrayBuffer || v instanceof SharedArrayBuffer;
  const isBytes = (v) => ArrayBuffer.isView(v) || isBuffer(v);
  // A view of the same bytes.
  const view = (v) => (isBuffer(v) ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  const join = (list) => {
    if (list.length === 1) return list[0];
    const out = new Uint8Array(list.reduce((n, x) => n + x.length, 0));
    let at = 0;
    for (const x of list) {
      out.set(x, at);
      at += x.length;
    }
    return out;
  };
  // What serde says when JavaScript hands native code the wrong thing.
  const wrongType = (expected, got) => {
    const kind = got === null ? "null" : Array.isArray(got) ? "array" : typeof got;
    return new Error(`serde_v8 error: invalid type; expected: ${expected}, got: ${kind}`);
  };
  const bytesOf = (v) => {
    if (!isBytes(v)) throw wrongType("buffer", v);
    return view(v);
  };

  const encode64 = (bytes) => N.base64(bytes);
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let digits;
  const btoa = (input) => {
    if (input === undefined) throw new TypeError('The "input" argument must be specified');
    const s = String(input);
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c > 255) throw new L.DOMException("Failed to execute 'btoa': The string to be encoded contains characters outside of the Latin1 range.", "InvalidCharacterError");
      bytes[i] = c;
    }
    return encode64(bytes);
  };
  const latin1 = (bytes) => {
    let out = "";
    for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return out;
  };
  const decode64 = (s) => {
    digits ??= new Map(Array.from(ALPHABET, (c, i) => [c.charCodeAt(0), i]));
    const bad = (why) => new L.DOMException(`Failed to execute 'atob': ${why}`, "InvalidCharacterError");
    s = s.replace(/[\t\n\f\r ]/g, "");
    if (s.length % 4 === 0) s = s.replace(/={1,2}$/, "");
    else if (s.length % 4 === 3) s = s.replace(/=$/, "");
    if (s.length % 4 === 1) throw bad("Encoded text cannot have a 6-bit remainder.");
    const out = new Uint8Array(Math.floor((s.length * 3) / 4));
    let acc = 0, bits = 0, n = 0;
    for (let i = 0; i < s.length; i++) {
      const d = digits.get(s.charCodeAt(i));
      if (d === undefined) throw bad(`Invalid byte ${N.utf8Encode(s[i])[0]}, offset ${i}.`);
      acc = ((acc << 6) | d) & 0xffff;
      bits += 6;
      if (bits >= 8) out[n++] = acc >> (bits -= 8);
    }
    return out;
  };
  const atob = (input) => {
    if (input === undefined) throw new TypeError('The "input" argument must be specified');
    return latin1(decode64(String(input)));
  };

  provide(["TextEncoder", "TextDecoder", "TextEncoderStream", "TextDecoderStream"], () => {
    // name, how iconv calls it, labels
    const TABLE = [
      ["utf-8", "", "unicode-1-1-utf-8 unicode11utf8 unicode20utf8 utf-8 utf8 x-unicode20utf8"],
      ["ibm866", "CP866", "866 cp866 csibm866 ibm866"],
      ["iso-8859-2", "ISO-8859-2", "csisolatin2 iso-8859-2 iso-ir-101 iso8859-2 iso88592 iso_8859-2 iso_8859-2:1987 l2 latin2"],
      ["iso-8859-3", "ISO-8859-3", "csisolatin3 iso-8859-3 iso-ir-109 iso8859-3 iso88593 iso_8859-3 iso_8859-3:1988 l3 latin3"],
      ["iso-8859-4", "ISO-8859-4", "csisolatin4 iso-8859-4 iso-ir-110 iso8859-4 iso88594 iso_8859-4 iso_8859-4:1988 l4 latin4"],
      ["iso-8859-5", "ISO-8859-5", "csisolatincyrillic cyrillic iso-8859-5 iso-ir-144 iso8859-5 iso88595 iso_8859-5 iso_8859-5:1988"],
      ["iso-8859-6", "ISO-8859-6", "arabic asmo-708 csiso88596e csiso88596i csisolatinarabic ecma-114 iso-8859-6 iso-8859-6-e iso-8859-6-i iso-ir-127 iso8859-6 iso88596 iso_8859-6 iso_8859-6:1987"],
      ["iso-8859-7", "ISO-8859-7", "csisolatingreek ecma-118 elot_928 greek greek8 iso-8859-7 iso-ir-126 iso8859-7 iso88597 iso_8859-7 iso_8859-7:1987 sun_eu_greek"],
      ["iso-8859-8", "ISO-8859-8", "csiso88598e csisolatinhebrew hebrew iso-8859-8 iso-8859-8-e iso-ir-138 iso8859-8 iso88598 iso_8859-8 iso_8859-8:1988 visual"],
      ["iso-8859-8-i", "ISO-8859-8", "csiso88598i iso-8859-8-i logical"],
      ["iso-8859-10", "ISO-8859-10", "csisolatin6 iso-8859-10 iso-ir-157 iso8859-10 iso885910 l6 latin6"],
      ["iso-8859-13", "ISO-8859-13", "iso-8859-13 iso8859-13 iso885913"],
      ["iso-8859-14", "ISO-8859-14", "iso-8859-14 iso8859-14 iso885914"],
      ["iso-8859-15", "ISO-8859-15", "csisolatin9 iso-8859-15 iso8859-15 iso885915 iso_8859-15 l9"],
      ["iso-8859-16", "ISO-8859-16", "iso-8859-16"],
      ["koi8-r", "KOI8-R", "cskoi8r koi koi8 koi8-r koi8_r"],
      ["koi8-u", "KOI8-RU", "koi8-ru koi8-u"],
      ["macintosh", "MACINTOSH", "csmacintosh mac macintosh x-mac-roman"],
      ["windows-874", "CP874", "dos-874 iso-8859-11 iso8859-11 iso885911 tis-620 windows-874"],
      ["windows-1250", "CP1250", "cp1250 windows-1250 x-cp1250"],
      ["windows-1251", "CP1251", "cp1251 windows-1251 x-cp1251"],
      ["windows-1252", "CP1252", "ansi_x3.4-1968 ascii cp1252 cp819 csisolatin1 ibm819 iso-8859-1 iso-ir-100 iso8859-1 iso88591 iso_8859-1 iso_8859-1:1987 l1 latin1 us-ascii windows-1252 x-cp1252"],
      ["windows-1253", "CP1253", "cp1253 windows-1253 x-cp1253"],
      ["windows-1254", "CP1254", "cp1254 csisolatin5 iso-8859-9 iso-ir-148 iso8859-9 iso88599 iso_8859-9 iso_8859-9:1989 l5 latin5 windows-1254 x-cp1254"],
      ["windows-1255", "CP1255", "cp1255 windows-1255 x-cp1255"],
      ["windows-1256", "CP1256", "cp1256 windows-1256 x-cp1256"],
      ["windows-1257", "CP1257", "cp1257 windows-1257 x-cp1257"],
      ["windows-1258", "CP1258", "cp1258 windows-1258 x-cp1258"],
      ["x-mac-cyrillic", "MACCYRILLIC", "x-mac-cyrillic x-mac-ukrainian"],
      ["gbk", "GB18030", "chinese csgb2312 csiso58gb231280 gb2312 gb_2312 gb_2312-80 gbk iso-ir-58 x-gbk"],
      ["gb18030", "GB18030", "gb18030"],
      ["big5", "BIG5-HKSCS", "big5 big5-hkscs cn-big5 csbig5 x-x-big5"],
      ["euc-jp", "EUC-JP", "cseucpkdfmtjapanese euc-jp x-euc-jp"],
      ["iso-2022-jp", "ISO-2022-JP", "csiso2022jp iso-2022-jp"],
      ["shift_jis", "CP932", "csshiftjis ms932 ms_kanji shift-jis shift_jis sjis windows-31j x-sjis"],
      ["euc-kr", "CP949", "cseuckr csksc56011987 euc-kr iso-ir-149 korean ks_c_5601-1987 ks_c_5601-1989 ksc5601 ksc_5601 windows-949"],
      ["utf-16be", "UTF-16BE", "unicodefffe utf-16be"],
      ["utf-16le", "UTF-16LE", "csunicode iso-10646-ucs-2 ucs-2 unicode unicodefeff utf-16 utf-16le"],
      ["x-user-defined", "", "x-user-defined"],
    ];
    const byLabel = (label) => TABLE.find((x) => x[2].split(" ").includes(label));

    class TextEncoder {
      get encoding() { return "utf-8"; }
      encode(input = "") { return N.utf8Encode(input.toString()); }
      encodeInto(input, into) {
        const bytes = N.utf8Encode(String(input));
        const cut = bytes.subarray(0, into.byteLength);
        const written = cut.length === bytes.length ? cut.length : N.utf8Valid(cut);
        view(into).set(cut.subarray(0, written));
        return { read: N.utf8Decode(cut.subarray(0, written)).length, written };
      }
    }
    tag(TextEncoder);

    class TextDecoder {
      #kind;
      #fatal;
      #keepBom;
      #rest = new Uint8Array(0);
      #begun = false;
      constructor(label = "utf-8", options = {}) {
        this.#kind = byLabel(String(label).trim().toLowerCase());
        if (!this.#kind) throw new RangeError(`The encoding label provided ('${label}') is invalid.`);
        this.#fatal = !!options?.fatal;
        this.#keepBom = !!options?.ignoreBOM;
      }
      get encoding() { return this.#kind[0]; }
      get fatal() { return this.#fatal; }
      get ignoreBOM() { return this.#keepBom; }
      decode(input, options = {}) {
        // Even the end of a stream is missed this way: what was cut short stays, and is not reported.
        if (input === undefined) return "";
        const more = !!options?.stream;
        // Anything that is not bytes has a length of undefined, and counts as empty.
        const fresh = input.byteLength ? view(input) : new Uint8Array(0);
        let bytes = this.#rest.length ? join([this.#rest, fresh]) : fresh;
        this.#rest = new Uint8Array(0);
        let text, bad = false;
        const [name, iconv] = this.#kind;
        if (name === "utf-8") {
          const good = N.utf8Valid(bytes);
          if (more && bytes.length - good < 4 && this.#cutShort(bytes.subarray(good))) {
            this.#rest = bytes.slice(good);
            bytes = bytes.subarray(0, good);
          } else bad = good < bytes.length;
          if (!(bad && this.#fatal)) text = N.utf8Decode(bytes);
        } else if (name === "x-user-defined") text = Array.from(bytes, (b) => String.fromCharCode(b < 128 ? b : 0xf700 + b)).join("");
        else {
          let used;
          [text, used, bad] = N.legacyDecode(iconv, bytes, !more);
          this.#rest = bytes.slice(used);
        }
        if (bad && this.#fatal) throw new TypeError("The encoded data is not valid");
        if (!this.#begun && text && !this.#keepBom && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        this.#begun = more && (this.#begun || text !== "");
        return text;
      }
      // Whether these bytes are the start of a character whose end may still come.
      #cutShort(b) {
        const width = b[0] >= 0xf0 && b[0] < 0xf5 ? 4 : b[0] >= 0xe0 ? 3 : b[0] >= 0xc2 ? 2 : 0;
        if (!b.length || b[0] >= 0xf5 || b.length >= width) return false;
        const second = b[1];
        if (b.length > 1 && (second < (b[0] === 0xe0 ? 0xa0 : b[0] === 0xf0 ? 0x90 : 0x80) || second > (b[0] === 0xed ? 0x9f : b[0] === 0xf4 ? 0x8f : 0xbf))) return false;
        return b.length < 3 || (b[2] & 0xc0) === 0x80;
      }
    }
    tag(TextDecoder);

    class TextEncoderStream {
      #pair;
      constructor() {
        let high = "";
        this.#pair = new L.TransformStream({
          transform: (chunk, c) => {
            let s = high + String(chunk);
            high = "";
            if (/[\ud800-\udbff]$/.test(s)) {
              high = s.slice(-1);
              s = s.slice(0, -1);
            }
            if (s) c.enqueue(N.utf8Encode(s));
          },
          flush: (c) => {
            if (high) c.enqueue(new Uint8Array([0xef, 0xbf, 0xbd]));
          },
        });
      }
      get encoding() { return "utf-8"; }
      get readable() { return this.#pair.readable; }
      get writable() { return this.#pair.writable; }
    }
    tag(TextEncoderStream);

    class TextDecoderStream {
      #pair;
      #decoder;
      constructor(label, options) {
        const d = (this.#decoder = new TextDecoder(label, options));
        const pass = (text, c) => {
          if (text) c.enqueue(text);
        };
        this.#pair = new L.TransformStream({
          transform: (chunk, c) => pass(d.decode(chunk, { stream: true }), c),
          flush: (c) => pass(d.decode(), c),
        });
      }
      get encoding() { return this.#decoder.encoding; }
      get fatal() { return this.#decoder.fatal; }
      get ignoreBOM() { return this.#decoder.ignoreBOM; }
      get readable() { return this.#pair.readable; }
      get writable() { return this.#pair.writable; }
    }
    tag(TextDecoderStream);
    return { TextEncoder, TextDecoder, TextEncoderStream, TextDecoderStream };
  });

  // ---- URL ---------------------------------------------------------------------------------------
  provide(["URL", "URLSearchParams"], () => {
    const PORTS = { "http:": 80, "https:": 443, "ws:": 80, "wss:": 443, "ftp:": 21, "file:": null };
    const special = (u) => hasOwn(PORTS, u.protocol);
    const ESCAPED = {
      fragment: ' "<>`', query: ' "#<>', specialQuery: ' "#<>\'', path: ' "#<>?^`{}', user: ' "#<>?^`{}/:;=@[\\]|', control: "",
    };
    const escape = (s, set) => {
      let out = "";
      for (const c of s) {
        const n = c.codePointAt(0);
        if (n > 0x1f && n < 0x7f && !ESCAPED[set].includes(c)) out += c;
        else for (const b of N.utf8Encode(c)) out += "%" + (b < 16 ? "0" : "") + b.toString(16).toUpperCase();
      }
      return out;
    };
    const unescapeBytes = (s) => {
      const bytes = N.utf8Encode(s);
      const out = [];
      for (let i = 0; i < bytes.length; i++) {
        const hex = bytes[i] === 37 && i + 2 < bytes.length ? String.fromCharCode(bytes[i + 1], bytes[i + 2]) : "";
        if (/^[0-9a-f]{2}$/i.test(hex)) {
          out.push(parseInt(hex, 16));
          i += 2;
        } else out.push(bytes[i]);
      }
      return new Uint8Array(out);
    };

    const punycode = (label) => {
      const points = Array.from(label, (c) => c.codePointAt(0));
      let out = points.filter((p) => p < 128).map((p) => String.fromCharCode(p)).join("");
      const basic = out.length;
      let done = basic, n = 128, delta = 0, bias = 72;
      if (basic) out += "-";
      while (done < points.length) {
        const next = Math.min(...points.filter((p) => p >= n));
        delta += (next - n) * (done + 1);
        n = next;
        for (const p of points) {
          if (p < n) delta++;
          if (p !== n) continue;
          let q = delta;
          for (let k = 36; ; k += 36) {
            const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
            const digit = q < t ? q : t + ((q - t) % (36 - t));
            out += String.fromCharCode(digit < 26 ? digit + 97 : digit + 22);
            if (q < t) break;
            q = Math.floor((q - t) / (36 - t));
          }
          let d = done === basic ? Math.floor(delta / 700) : delta >> 1, k = 0;
          for (d += Math.floor(d / (done + 1)); d > 455; k += 36) d = Math.floor(d / 35);
          bias = k + Math.floor((36 * d) / (d + 38));
          delta = 0;
          done++;
        }
        delta++;
        n++;
      }
      return "xn--" + out;
    };
    const ipv4 = (host) => {
      const parts = host.split(".");
      if (parts.length > 1 && parts.at(-1) === "") parts.pop();
      if (!/^(\d+|0x[0-9a-f]*)$/i.test(parts.at(-1))) return host;
      if (parts.length > 4) return null;
      const numbers = parts.map((p) => {
        const [digits, base] = /^0x/i.test(p) ? [p.slice(2), 16] : p.length > 1 && p[0] === "0" ? [p.slice(1), 8] : [p, 10];
        if (p === "" || !(base === 16 ? /^[0-9a-f]*$/i : base === 8 ? /^[0-7]*$/ : /^\d*$/).test(digits)) return NaN;
        return digits === "" ? 0 : parseInt(digits, base);
      });
      const last = numbers.pop();
      if (numbers.some((x) => !(x <= 255)) || !(last < 256 ** (4 - numbers.length))) return null;
      const n = numbers.reduce((sum, x, i) => sum + x * 256 ** (3 - i), last);
      return [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".");
    };
    const ipv6 = (s) => {
      let tail = [];
      const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
      if (dotted) {
        const b = dotted.slice(2).map(Number);
        if (b.some((x, i) => x > 255 || String(x) !== dotted[i + 2])) return null;
        tail = [b[0] * 256 + b[1], b[2] * 256 + b[3]];
        s = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
      }
      const halves = s.split("::");
      if (halves.length > 2) return null;
      const read = (h) => (h === "" ? [] : h.split(":").map((x) => (/^[0-9a-f]{1,4}$/i.test(x) ? parseInt(x, 16) : NaN)));
      const a = read(halves[0]), b = halves.length > 1 ? [...read(halves[1]), ...tail] : [];
      if (halves.length === 1) a.push(...tail);
      if ([...a, ...b].some(Number.isNaN) || (halves.length === 1 ? a.length !== 8 : a.length + b.length > 7)) return null;
      const all = [...a, ...Array(8 - a.length - b.length).fill(0), ...b];
      // The longest run of zeros is left out.
      let best = [0, 1];
      for (let i = 0; i < 8; i++) {
        let n = 0;
        while (i + n < 8 && all[i + n] === 0) n++;
        if (n > best[1]) best = [i, n];
      }
      const hex = (list) => list.map((x) => x.toString(16)).join(":");
      return `[${best[1] > 1 ? `${hex(all.slice(0, best[0]))}::${hex(all.slice(best[0] + best[1]))}` : hex(all)}]`;
    };
    // The host as it is written back, or null if it is not one.
    const readHost = (raw, isSpecial) => {
      if (raw[0] === "[") return raw.endsWith("]") ? ipv6(raw.slice(1, -1)) : null;
      if (!isSpecial) return /[\x00\t\n\r #/:<>?@[\\\]^|]/.test(raw) ? null : escape(raw, "control");
      const bytes = unescapeBytes(raw);
      if (N.utf8Valid(bytes) !== bytes.length) return null;
      let host = N.utf8Decode(bytes).replace(/[\u00ad\u200b\u2060\ufeff\ufe00-\ufe0f]/g, "").replace(/[\u3002\uff0e\uff61]/g, ".");
      if (/[^\x00-\x7f]/.test(host)) host = host.toLowerCase().normalize("NFKC").toLowerCase().normalize("NFC");
      host = host.toLowerCase().split(".").map((l) => (/[^\x00-\x7f]/.test(l) ? punycode(l) : l)).join(".");
      if (host === "" || /[\x00-\x20"#%/:<>?@[\\\]^`{|}\x7f]/.test(host)) return null;
      return ipv4(host);
    };
    const drive = (s) => /^[a-z][:|]$/i.test(s);
    const readPath = (u, s) => {
      const isSpecial = special(u);
      const path = u.path;
      const parts = s.split(isSpecial ? /[/\\]/ : "/");
      parts.forEach((p, i) => {
        const last = i === parts.length - 1;
        const bare = p.replace(/%2e/gi, ".");
        if (bare === "..") {
          if (!(u.protocol === "file:" && path.length === 1 && /^[a-z]:$/i.test(path[0]))) path.pop();
          if (last) path.push("");
        } else if (bare === ".") {
          if (last) path.push("");
        } else {
          if (u.protocol === "file:" && !path.length && drive(p)) p = p[0] + ":";
          path.push(escape(p, "path"));
        }
      });
    };
    const readAuthority = (u, s) => {
      const at = s.lastIndexOf("@");
      if (at >= 0) {
        const [, user, , pass] = /^([^:]*)(:([^]*))?$/.exec(s.slice(0, at));
        u.username = escape(user, "user");
        u.password = escape(pass ?? "", "user");
        s = s.slice(at + 1);
        if (s === "") return false;
      }
      return readHostPort(u, s);
    };
    const readHostPort = (u, s) => {
      const [, host, , port] = /^(\[[^\]]*\]|[^:]*)(:([^]*))?$/.exec(s) ?? [];
      if (host === undefined || (host === "" && (special(u) || port !== undefined))) return false;
      const read = host === "" ? "" : readHost(host, special(u));
      if (read === null) return false;
      if (port && !/^\d+$/.test(port)) return false;
      if (Number(port ?? 0) > 65535) return false;
      u.host = read;
      u.port = port && Number(port) !== PORTS[u.protocol] ? String(Number(port)) : "";
      return true;
    };
    // The parts of an address, or null when it is not valid.
    const read = (input, base) => {
      let s = String(input).toWellFormed().replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "").replace(/[\t\n\r]/g, "");
      const u = { protocol: "", username: "", password: "", host: null, port: "", path: [], opaque: null, query: null, hash: null };
      const hash = s.indexOf("#");
      if (hash >= 0) {
        u.hash = escape(s.slice(hash + 1), "fragment");
        s = s.slice(0, hash);
      }
      const scheme = /^([a-z][a-z0-9+\-.]*):/i.exec(s);
      let rest = s, relative = !scheme;
      if (scheme) {
        u.protocol = scheme[1].toLowerCase() + ":";
        rest = s.slice(scheme[0].length);
        if (special(u) && base?.protocol === u.protocol && !/^[/\\]{2}/.test(rest) && u.protocol !== "file:") relative = true;
      } else {
        if (!base) return null;
        if (base.opaque !== null && s !== "") return null;
        u.protocol = base.protocol;
        if (base.opaque !== null) return hash < 0 ? null : { ...base, path: [], hash: u.hash };
      }
      const slashes = special(u) ? /^[/\\]/ : /^\//;
      const q = rest.indexOf("?");
      let query = null;
      if (q >= 0) {
        query = escape(rest.slice(q + 1), special(u) ? "specialQuery" : "query");
        rest = rest.slice(0, q);
      }
      u.query = query;
      if (u.protocol === "file:") {
        const from = base?.protocol === "file:" ? base : null;
        u.host = "";
        if (/^[/\\]{2}/.test(rest)) {
          const [, host, path] = /^([^/\\]*)([^]*)$/.exec(rest.slice(2));
          if (drive(host)) readPath(u, host + path);
          else {
            const name = host === "" ? "" : readHost(host, true);
            if (name === null) return null;
            u.host = name === "localhost" ? "" : name;
            readPath(u, path.replace(/^[/\\]/, ""));
          }
        } else if (slashes.test(rest)) {
          u.host = from?.host ?? "";
          if (from && /^[a-z]:$/i.test(from.path[0] ?? "") && !/^[a-z][:|]([/\\]|$)/i.test(rest.slice(1))) u.path = [from.path[0]];
          readPath(u, rest.slice(1));
        } else if (from) {
          u.host = from.host;
          u.path = [...from.path];
          if (rest === "") u.query = q >= 0 ? query : from.query;
          else {
            if (/^[a-z][:|]([/\\]|$)/i.test(rest)) u.path = [];
            else u.path.pop();
            readPath(u, rest);
          }
        } else readPath(u, rest);
        return u;
      }
      if (relative && !/^[/\\]{2}/.test(special(u) ? rest : rest.startsWith("//") ? rest : "")) {
        Object.assign(u, { username: base.username, password: base.password, host: base.host, port: base.port });
        if (slashes.test(rest)) readPath(u, rest.slice(1));
        else {
          u.path = [...base.path];
          if (rest === "") u.query = q >= 0 ? query : base.query;
          else {
            u.path.pop();
            readPath(u, rest);
          }
        }
        return u;
      }
      if (special(u)) rest = rest.replace(/^[/\\]*/, "");
      else if (rest.startsWith("//")) rest = rest.slice(2);
      else if (rest.startsWith("/")) {
        readPath(u, rest.slice(1));
        return u;
      } else {
        u.opaque = escape(rest, "control").replace(/ $/, "");
        return u;
      }
      const [, authority, path] = (special(u) ? /^([^/\\]*)([^]*)$/ : /^([^/]*)([^]*)$/).exec(rest);
      if (!readAuthority(u, authority)) return null;
      if (path || special(u)) readPath(u, path.slice(1));
      return u;
    };
    const pathOf = (u) => u.opaque ?? (u.path.length ? "/" + u.path.join("/") : "");
    const write = (u) => {
      let s = u.protocol;
      if (u.host !== null) {
        s += "//";
        if (u.username || u.password) s += u.username + (u.password ? ":" + u.password : "") + "@";
        s += u.host + (u.port ? ":" + u.port : "");
      } else if (u.opaque === null && u.path.length > 1 && u.path[0] === "") s += "/.";
      return s + pathOf(u) + (u.query === null ? "" : "?" + u.query) + (u.hash === null ? "" : "#" + u.hash);
    };

    const form = (s) => {
      let out = "";
      for (const b of N.utf8Encode(s)) {
        const c = String.fromCharCode(b);
        out += b === 32 ? "+" : /[A-Za-z0-9*\-._]/.test(c) ? c : "%" + b.toString(16).toUpperCase().padStart(2, "0");
      }
      return out;
    };
    const unform = (s) => N.utf8Decode(unescapeBytes(s.replaceAll("+", " ")));
    const readForm = (s) =>
      s.split("&").filter(Boolean).map((pair) => {
        const at = pair.indexOf("=");
        return at < 0 ? [unform(pair), ""] : [unform(pair.slice(0, at)), unform(pair.slice(at + 1))];
      });

    let listOf, tie;
    class URLSearchParams {
      #list = [];
      #changed = noop;
      static {
        listOf = (p, list) => (list ? (p.#list = list) : p.#list);
        tie = (p, f) => (p.#changed = f);
      }
      constructor(from = "") {
        const PRE = "Failed to construct 'URLSearchParams': ";
        if (typeof from === "string") this.#list = readForm(from.replace(/^\?/, "").toWellFormed());
        else if (from !== null && (typeof from === "object" || typeof from === "function") && typeof from[Symbol.iterator] === "function") {
          this.#list = Array.from(from, (pair) => {
            const p = Array.from(pair);
            if (p.length !== 2) throw new TypeError(PRE + PRE + "Sequence initializer must only contain pair elements");
            return [String(p[0]), String(p[1])];
          });
        } else this.#list = Reflect.ownKeys(from).filter((k) => typeof k === "string").map((k) => [k, String(from[k])]);
      }
      append(k, v) {
        this.#list.push([String(k), String(v)]);
        this.#changed();
      }
      delete(k, v) {
        this.#list = this.#list.filter((x) => x[0] !== String(k) || (v !== undefined && x[1] !== String(v)));
        this.#changed();
      }
      get(k) { return this.#list.find((x) => x[0] === String(k))?.[1] ?? null; }
      getAll(k) { return this.#list.filter((x) => x[0] === String(k)).map((x) => x[1]); }
      has(k, v) { return this.#list.some((x) => x[0] === String(k) && (v === undefined || x[1] === String(v))); }
      set(k, v) {
        const at = this.#list.findIndex((x) => x[0] === String(k));
        if (at < 0) this.#list.push([String(k), String(v)]);
        else {
          this.#list[at] = [String(k), String(v)];
          this.#list = this.#list.filter((x, i) => i <= at || x[0] !== String(k));
        }
        this.#changed();
      }
      sort() {
        this.#list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        this.#changed();
      }
      get size() { return this.#list.length; }
      forEach(f, self) { for (const [k, v] of this.#list) f.call(self, v, k, this); }
      *entries() { for (let i = 0; i < this.#list.length; i++) yield [...this.#list[i]]; }
      *keys() { for (let i = 0; i < this.#list.length; i++) yield this.#list[i][0]; }
      *values() { for (let i = 0; i < this.#list.length; i++) yield this.#list[i][1]; }
      [Symbol.iterator]() { return this.entries(); }
      toString() { return this.#list.map(([k, v]) => `${form(k)}=${form(v)}`).join("&"); }
      toJSON() { return this.toString(); }
      inspect() { return `URLSearchParams {${this.#list.length ? ` ${this.#list.map(([k, v]) => `${quote(k)} => ${quote(v)}`).join(", ")} ` : ""}}`; }
    }
    tag(URLSearchParams);

    class URL {
      #u;
      #params;
      static canParse(url, base) {
        try {
          return !!new URL(url, base);
        } catch {
          return false;
        }
      }
      static parse(url, base) {
        try {
          return new URL(url, base);
        } catch {
          return null;
        }
      }
      constructor(url, base) {
        let from = null;
        if (base !== undefined) {
          from = read(base, null);
          if (!from) throw new TypeError(`Invalid URL: '${base}'`);
        }
        this.#u = read(url, from);
        if (!this.#u) throw new TypeError(`Invalid URL: '${url}'`);
      }
      get href() { return write(this.#u); }
      set href(v) {
        const u = read(v, null);
        if (!u) throw new TypeError(`Invalid URL: '${v}'`);
        this.#u = u;
        this.#reread();
      }
      get origin() {
        const u = this.#u;
        if (u.protocol === "blob:") {
          const inner = read(u.opaque ?? "", null);
          return inner && /^https?:$/.test(inner.protocol) ? new URL(u.opaque).origin : "null";
        }
        return special(u) && u.protocol !== "file:" ? `${u.protocol}//${this.host}` : "null";
      }
      get protocol() { return this.#u.protocol; }
      set protocol(v) {
        const m = /^([a-z][a-z0-9+\-.]*)(:|$)/i.exec(String(v));
        if (!m) return;
        const next = { protocol: m[1].toLowerCase() + ":" };
        const u = this.#u;
        if (special(next) !== special(u) || (next.protocol === "file:" && (u.username || u.password || u.port)) || (u.protocol === "file:" && !u.host)) return;
        u.protocol = next.protocol;
        if (Number(u.port) === PORTS[u.protocol]) u.port = "";
      }
      get username() { return this.#u.username; }
      set username(v) { if (this.#u.host && this.#u.protocol !== "file:") this.#u.username = escape(String(v), "user"); }
      get password() { return this.#u.password; }
      set password(v) { if (this.#u.host && this.#u.protocol !== "file:") this.#u.password = escape(String(v), "user"); }
      get host() { return (this.#u.host ?? "") + (this.#u.port ? ":" + this.#u.port : ""); }
      set host(v) { this.#setHost(String(v), true); }
      get hostname() { return this.#u.host ?? ""; }
      set hostname(v) { this.#setHost(String(v), false); }
      #setHost(v, withPort) {
        const u = this.#u;
        if (u.opaque !== null) return;
        v = v.replace(/[\t\n\r]/g, "").split(special(u) ? /[/\\?#]/ : /[/?#]/)[0];
        const m = /^(\[[^\]]*\]|[^:]*)(:(\d*))?/.exec(v);
        if (!m || (!withPort && m[2] !== undefined)) return;
        const next = { ...u };
        if (!readHostPort(next, m[1])) return;
        u.host = next.host;
        if (m[3] && Number(m[3]) <= 65535) u.port = Number(m[3]) === PORTS[u.protocol] ? "" : String(Number(m[3]));
      }
      get port() { return this.#u.port; }
      set port(v) {
        const u = this.#u;
        if (!u.host || u.protocol === "file:") return;
        v = String(v).replace(/[\t\n\r]/g, "");
        if (v === "") u.port = "";
        const n = /^\d+/.exec(v);
        if (n && Number(n[0]) <= 65535) u.port = Number(n[0]) === PORTS[u.protocol] ? "" : String(Number(n[0]));
      }
      get pathname() { return pathOf(this.#u); }
      set pathname(v) {
        const u = this.#u;
        if (u.opaque !== null) return;
        u.path = [];
        readPath(u, String(v).replace(/[\t\n\r]/g, "").replace(special(u) ? /^[/\\]/ : /^\//, ""));
      }
      get search() { return this.#u.query ? "?" + this.#u.query : ""; }
      set search(v) {
        v = String(v).replace(/[\t\n\r]/g, "");
        this.#u.query = v === "" ? null : escape(v.replace(/^\?/, ""), special(this.#u) ? "specialQuery" : "query");
        this.#reread();
      }
      get hash() { return this.#u.hash ? "#" + this.#u.hash : ""; }
      set hash(v) {
        v = String(v).replace(/[\t\n\r]/g, "");
        this.#u.hash = v === "" ? null : escape(v.replace(/^#/, ""), "fragment");
      }
      get searchParams() {
        if (!this.#params) {
          this.#params = new URLSearchParams(this.#u.query ?? "");
          tie(this.#params, () => {
            const s = this.#params.toString();
            this.#u.query = s === "" ? null : s;
          });
        }
        return this.#params;
      }
      #reread() { if (this.#params) listOf(this.#params, readForm(this.#u.query ?? "")); }
      toString() { return this.href; }
      toJSON() { return this.href; }
      inspect() {
        const keys = ["href", "origin", "protocol", "username", "password", "host", "hostname", "port", "pathname", "hash", "search"];
        return `URL { ${keys.map((k) => `${k}: ${quote(this[k])}`).join(", ")} }`;
      }
    }
    tag(URL);
    return { URL, URLSearchParams };
  });

  // ---- Streams -----------------------------------------------------------------------------------
  // The algorithms of the Streams standard. State lives in plain records; the classes only hold one.
  const STREAMS = [
    "ReadableStream", "ReadableStreamDefaultController", "ReadableByteStreamController", "ReadableStreamBYOBRequest", "ReadableStreamDefaultReader",
    "ReadableStreamBYOBReader", "WritableStream", "WritableStreamDefaultController", "WritableStreamDefaultWriter", "ByteLengthQueuingStrategy",
    "CountQueuingStrategy", "TransformStream", "TransformStreamDefaultController",
  ];
  provide(STREAMS, () => {
    const LOCKED = "This stream has already been locked for exclusive reading by another reader";
    const later = () => {
      const p = Promise.withResolvers();
      p.promise.catch(noop);
      return p;
    };
    const attempt = (f, ...args) => {
      try {
        return Promise.resolve(f(...args));
      } catch (e) {
        return Promise.reject(e);
      }
    };
    const method = (o, k, what) => {
      const f = o[k];
      if (f === undefined) return undefined;
      if (typeof f !== "function") throw new TypeError(`${what} has member '${k}' that is not a function.`);
      return (...a) => f.apply(o, a);
    };
    const highWater = (strategy, otherwise) => {
      const n = strategy?.highWaterMark;
      if (n === undefined) return otherwise;
      if (!(Number(n) >= 0)) throw new RangeError("Invalid highWaterMark");
      return Number(n);
    };
    const sizeOf = (strategy) => {
      const f = strategy?.size;
      if (f === undefined) return () => 1;
      if (typeof f !== "function") throw new TypeError("Second parameter has member 'size' that is not a function.");
      return (x) => f(x);
    };
    // Constructors that only this file may call are given this.
    const OURS = Symbol("ours");
    const internal = (key) => {
      if (key !== OURS) throw new TypeError("Illegal constructor");
    };
    const isObject = (v) => (typeof v === "object" && v !== null) || typeof v === "function";

    // -- Readable --
    // s: { state, error, reader, disturbed, ctl }; reader: { stream, closed, waiting, byob }
    let S, R, W;
    const make = (ctl) => ({ state: "readable", error: undefined, reader: null, disturbed: false, ctl });
    const closeStream = (s) => {
      s.state = "closed";
      const r = s.reader;
      if (!r) return;
      r.closed.resolve();
      if (!r.byob) for (const w of r.waiting.splice(0)) w.close();
    };
    const errorStream = (s, e) => {
      s.state = "errored";
      s.error = e;
      const r = s.reader;
      if (!r) return;
      r.closed.reject(e);
      for (const w of r.waiting.splice(0)) w.error(e);
    };
    const cancelStream = (s, why) => {
      s.disturbed = true;
      if (s.state === "closed") return Promise.resolve();
      if (s.state === "errored") return Promise.reject(s.error);
      const r = s.reader;
      closeStream(s);
      if (r?.byob) for (const w of r.waiting.splice(0)) w.close(undefined);
      return s.ctl.onCancel(why).then(noop);
    };
    const newReader = (s, byob) => {
      if (s.reader) throw new TypeError(LOCKED);
      const r = { stream: s, closed: later(), waiting: [], byob };
      s.reader = r;
      if (s.state === "closed") r.closed.resolve();
      if (s.state === "errored") r.closed.reject(s.error);
      return r;
    };
    const release = (r) => {
      const s = r.stream;
      if (!s) return;
      const e = new TypeError("Reader was released and can no longer be used to monitor the stream's closedness");
      if (s.state === "readable") r.closed.reject(e);
      else {
        r.closed = later();
        r.closed.reject(e);
      }
      s.ctl.onRelease();
      s.reader = null;
      r.stream = null;
      for (const w of r.waiting.splice(0)) w.error(new TypeError("Releasing Default reader"));
    };
    const pullFrom = (s, w) => {
      s.disturbed = true;
      if (s.state === "closed") w.close();
      else if (s.state === "errored") w.error(s.error);
      else s.ctl.onPull(w);
    };
    const readOnce = (r) =>
      new Promise((resolve, reject) => {
        if (!r.stream) return reject(new TypeError("Cannot read from a stream using a released reader"));
        pullFrom(r.stream, { chunk: (value) => resolve({ value, done: false }), close: () => resolve({ value: undefined, done: true }), error: reject });
      });

    // What both controllers share. `c` is their record.
    const mayPull = (c) => {
      const s = c.stream;
      if (s.state !== "readable" || c.closing || !c.started) return false;
      return (s.reader && s.reader.waiting.length > 0) || c.high - c.size > 0;
    };
    const pullIfNeeded = (c) => {
      if (!mayPull(c)) return;
      if (c.pulling) return void (c.again = true);
      c.pulling = true;
      attempt(c.pull).then(
        () => {
          c.pulling = false;
          if (c.again) {
            c.again = false;
            pullIfNeeded(c);
          }
        },
        (e) => c.fail(e),
      );
    };
    const begin = (c, start, api) => {
      const r = start?.(api);
      Promise.resolve(r).then(
        () => {
          c.started = true;
          pullIfNeeded(c);
        },
        (e) => c.fail(e),
      );
    };
    const drop = (c) => {
      c.pull = c.cancel = noop;
      c.measure = () => 1;
    };
    const desired = (c) => (c.stream.state === "errored" ? null : c.stream.state === "closed" ? 0 : c.high - c.size);

    class ReadableStreamDefaultController {
      #c;
      constructor(key, c) {
        internal(key);
        this.#c = c;
      }
      get desiredSize() { return desired(this.#c); }
      close() {
        const c = this.#c;
        if (c.closing || c.stream.state !== "readable") throw new TypeError("The stream is not in a state that permits close");
        c.closing = true;
        if (!c.queue.length) {
          drop(c);
          closeStream(c.stream);
        }
      }
      enqueue(chunk) {
        const c = this.#c;
        if (c.closing || c.stream.state !== "readable") throw new TypeError("The stream is not in a state that permits enqueue");
        const r = c.stream.reader;
        if (r?.waiting.length) r.waiting.shift().chunk(chunk);
        else {
          let size;
          try {
            size = Number(c.measure(chunk));
            if (!(size >= 0) || size === Infinity) throw new RangeError("Size must be a finite, non-NaN, non-negative number.");
          } catch (e) {
            c.fail(e);
            throw e;
          }
          c.queue.push({ chunk, size });
          c.size += size;
        }
        pullIfNeeded(c);
      }
      error(e) { this.#c.fail(e); }
    }
    tag(ReadableStreamDefaultController);
    const defaultSource = (s, start, pull, cancel, high, measure) => {
      const c = { stream: s, queue: [], size: 0, high, measure, pull: noop, cancel, started: false, closing: false, pulling: false, again: false };
      const api = new ReadableStreamDefaultController(OURS, c);
      c.pull = () => pull?.(api);
      c.fail = (e) => {
        if (s.state !== "readable") return;
        c.queue = [];
        c.size = 0;
        drop(c);
        errorStream(s, e);
      };
      c.onCancel = (why) => {
        c.queue = [];
        c.size = 0;
        const f = c.cancel;
        drop(c);
        return attempt(() => f?.(why));
      };
      c.onRelease = noop;
      c.onPull = (w) => {
        if (c.queue.length) {
          const x = c.queue.shift();
          c.size = c.queue.length ? c.size - x.size : 0;
          if (c.closing && !c.queue.length) {
            drop(c);
            closeStream(s);
          } else pullIfNeeded(c);
          w.chunk(x.chunk);
        } else {
          s.reader.waiting.push(w);
          pullIfNeeded(c);
        }
      };
      s.ctl = c;
      begin(c, start, api);
    };

    // -- Bytes --
    // `c.into` lists the views that readers of `byob` kind, or automatic allocation, want filled:
    // { buffer, offset, length, filled, min, size, make, w }
    const move = (buffer) => {
      if (buffer.detached || buffer.byteLength === undefined) throw new TypeError("The buffer has been detached");
      return buffer.transfer();
    };
    class ReadableStreamBYOBRequest {
      #c;
      #view;
      constructor(key, c, v) {
        internal(key);
        this.#c = c;
        this.#view = v;
      }
      get view() { return this.#c ? this.#view : null; }
      respond(n) {
        const c = this.#use();
        if (this.#view.buffer.detached) throw new TypeError("The BYOB request's buffer has been detached and so cannot be used as a response");
        n = Number(n);
        const d = c.into[0];
        if (!(n >= 0)) throw new RangeError("bytesWritten out of range");
        if (c.stream.state === "closed" ? n !== 0 : n === 0) throw new TypeError(n ? "bytesWritten must be 0 when calling respond() on a closed stream" : "bytesWritten must be greater than 0 when calling respond() on a readable stream");
        if (d.filled + n > d.length) throw new RangeError("bytesWritten out of range");
        d.buffer = move(d.buffer);
        respond(c, n);
      }
      respondWithNewView(v) {
        const c = this.#use();
        if (!ArrayBuffer.isView(v)) throw new TypeError("You can only respond with array buffer views");
        const d = c.into[0];
        if (c.stream.state === "closed" ? v.byteLength !== 0 : v.byteLength === 0) throw new TypeError("The view's length does not fit the state of the stream");
        if (d.offset + d.filled !== v.byteOffset) throw new RangeError("The region specified by view does not match byobRequest");
        if (d.filled + v.byteLength > d.length) throw new RangeError("The region specified by view is larger than byobRequest");
        const n = v.byteLength;
        d.buffer = move(v.buffer);
        respond(c, n);
      }
      #use() {
        if (!this.#c) throw new TypeError("This BYOB request has been invalidated");
        return this.#c;
      }
      static forget(q) { if (q) q.#c = null; }
    }
    const forgetRequest = ReadableStreamBYOBRequest.forget;
    delete ReadableStreamBYOBRequest.forget;
    tag(ReadableStreamBYOBRequest);
    const invalidate = (c) => {
      forgetRequest(c.request);
      c.request = null;
    };
    const viewOf = (d) => d.make(d.buffer, d.offset, Math.floor(d.filled / d.size));
    const finishInto = (c, d) => {
      const v = viewOf(d);
      if (c.stream.state === "closed") d.w.close(v);
      else d.w.chunk(v);
    };
    const fill = (c, d) => {
      let ready = false;
      let room = Math.min(c.size, d.length - d.filled);
      const total = d.filled + room;
      const whole = total - (total % d.size);
      if (total >= d.min) {
        room = whole - d.filled;
        ready = true;
      }
      const into = new Uint8Array(d.buffer);
      while (room > 0) {
        const head = c.queue[0];
        const n = Math.min(room, head.length);
        into.set(head.subarray(0, n), d.offset + d.filled);
        if (n === head.length) c.queue.shift();
        else c.queue[0] = head.subarray(n);
        c.size -= n;
        d.filled += n;
        room -= n;
      }
      return ready;
    };
    const fillAll = (c) => {
      while (c.into.length && c.size > 0) {
        const d = c.into[0];
        if (!fill(c, d)) return;
        c.into.shift();
        finishInto(c, d);
      }
    };
    const settleClose = (c) => {
      if (c.size === 0 && c.closing) {
        drop(c);
        closeStream(c.stream);
      } else pullIfNeeded(c);
    };
    const respond = (c, n) => {
      const d = c.into[0];
      invalidate(c);
      if (c.stream.state === "closed") {
        while (c.into.length && c.stream.reader?.byob) finishInto(c, c.into.shift());
      } else {
        d.filled += n;
        if (d.auto) {
          c.into.shift();
          const got = new Uint8Array(d.buffer, d.offset, d.filled);
          if (c.stream.reader?.waiting.length) c.stream.reader.waiting.shift().chunk(got);
          else {
            c.queue.push(got);
            c.size += got.length;
          }
          fillAll(c);
        } else if (d.filled >= d.min) {
          c.into.shift();
          const over = d.filled % d.size;
          if (over) {
            const end = d.offset + d.filled;
            c.queue.push(new Uint8Array(d.buffer.slice(end - over, end)));
            c.size += over;
          }
          d.filled -= over;
          finishInto(c, d);
          fillAll(c);
        }
      }
      pullIfNeeded(c);
    };
    class ReadableByteStreamController {
      #c;
      constructor(key, c) {
        internal(key);
        this.#c = c;
      }
      get byobRequest() {
        const c = this.#c;
        if (!c.request && c.into.length) {
          const d = c.into[0];
          c.request = new ReadableStreamBYOBRequest(OURS, c, new Uint8Array(d.buffer, d.offset + d.filled, d.length - d.filled));
        }
        return c.request;
      }
      get desiredSize() { return desired(this.#c); }
      close() {
        const c = this.#c;
        if (c.closing) throw new TypeError("The stream has already been closed; do not close it again!");
        if (c.stream.state !== "readable") throw new TypeError(`The stream (in ${c.stream.state} state) is not in the readable state and cannot be closed`);
        c.closing = true;
        if (c.size > 0) return;
        if (c.into.length && c.into[0].filled % c.into[0].size) {
          const e = new TypeError("Insufficient bytes to fill elements in the given buffer");
          c.fail(e);
          throw e;
        }
        drop(c);
        closeStream(c.stream);
      }
      enqueue(chunk) {
        const c = this.#c;
        if (!ArrayBuffer.isView(chunk)) throw new TypeError("chunk must be an array buffer view");
        if (chunk.byteLength === 0) throw new TypeError("chunk must have non-zero byteLength");
        if (c.closing) throw new TypeError("stream is closed or draining");
        if (c.stream.state !== "readable") throw new TypeError(`The stream (in ${c.stream.state} state) is not in the readable state and cannot be enqueued to`);
        const { byteOffset, byteLength } = chunk;
        const bytes = new Uint8Array(move(chunk.buffer), byteOffset, byteLength);
        if (c.into.length) {
          invalidate(c);
          c.into[0].buffer = move(c.into[0].buffer);
        }
        const r = c.stream.reader;
        if (r && !r.byob && r.waiting.length) {
          if (c.into[0]?.auto) c.into.shift();
          r.waiting.shift().chunk(bytes);
        } else {
          c.queue.push(bytes);
          c.size += bytes.length;
          if (r?.byob) fillAll(c);
        }
        pullIfNeeded(c);
      }
      error(e) { this.#c.fail(e); }
    }
    tag(ReadableByteStreamController);
    const byteSource = (s, start, pull, cancel, high, auto) => {
      const c = { stream: s, queue: [], size: 0, high, pull: noop, cancel, started: false, closing: false, pulling: false, again: false, into: [], request: null };
      const api = new ReadableByteStreamController(OURS, c);
      c.pull = () => pull?.(api);
      const clear = () => {
        invalidate(c);
        c.into = [];
        c.queue = [];
        c.size = 0;
      };
      c.fail = (e) => {
        if (s.state !== "readable") return;
        clear();
        drop(c);
        errorStream(s, e);
      };
      c.onCancel = (why) => {
        clear();
        const f = c.cancel;
        drop(c);
        return attempt(() => f?.(why));
      };
      c.onRelease = () => {
        if (c.into.length) c.into = [{ ...c.into[0], auto: true }];
      };
      c.onPull = (w) => {
        if (c.size > 0) {
          const x = c.queue.shift();
          c.size -= x.length;
          settleClose(c);
          return w.chunk(x);
        }
        if (auto) c.into.push({ buffer: new ArrayBuffer(auto), offset: 0, length: auto, filled: 0, min: 1, size: 1, auto: true });
        s.reader.waiting.push(w);
        pullIfNeeded(c);
      };
      c.readInto = (v, min, w) => {
        const size = v.BYTES_PER_ELEMENT ?? 1;
        const K = v.constructor;
        const { byteOffset, byteLength } = v;
        const make = (b, o, n) => new K(b, o, n);
        let buffer;
        try {
          buffer = move(v.buffer);
        } catch (e) {
          return w.error(e);
        }
        const d = { buffer, offset: byteOffset, length: byteLength, filled: 0, min: min * size, size, make, w };
        if (s.state === "closed") return w.close(make(buffer, byteOffset, 0));
        if (!c.into.length && c.size > 0) {
          if (fill(c, d)) {
            settleClose(c);
            return w.chunk(viewOf(d));
          }
          if (c.closing) {
            const e = new TypeError("Insufficient bytes to fill elements in the given buffer");
            c.fail(e);
            return w.error(e);
          }
        }
        c.into.push(d);
        s.reader.waiting.push(w);
        // A view that is served leaves the list of waiting readers too.
        const gone = () => {
          const at = s.reader?.waiting.indexOf(w) ?? -1;
          if (at >= 0) s.reader.waiting.splice(at, 1);
        };
        d.w = { chunk: (x) => (gone(), w.chunk(x)), close: (x) => (gone(), w.close(x)), error: w.error };
        pullIfNeeded(c);
      };
      s.ctl = c;
      begin(c, start, api);
    };

    class ReadableStreamDefaultReader {
      #r;
      constructor(stream) {
        const s = S(stream);
        if (!s) throw new TypeError("First parameter is not a ReadableStream.");
        this.#r = newReader(s, false);
      }
      get closed() { return this.#r.closed.promise; }
      cancel(why) { return this.#r.stream ? cancelStream(this.#r.stream, why) : Promise.reject(new TypeError("Cannot cancel a stream using a released reader")); }
      read() { return readOnce(this.#r); }
      releaseLock() { release(this.#r); }
    }
    tag(ReadableStreamDefaultReader);
    class ReadableStreamBYOBReader {
      #r;
      constructor(stream) {
        const s = S(stream);
        if (!s) throw new TypeError("First parameter is not a ReadableStream.");
        if (!s.ctl.readInto) throw new TypeError("Cannot construct a ReadableStreamBYOBReader for a stream not constructed with a byte source");
        this.#r = newReader(s, true);
      }
      get closed() { return this.#r.closed.promise; }
      cancel(why) { return this.#r.stream ? cancelStream(this.#r.stream, why) : Promise.reject(new TypeError("Cannot cancel a stream using a released reader")); }
      read(v, options = {}) {
        return new Promise((resolve, reject) => {
          if (!ArrayBuffer.isView(v)) throw new TypeError("view must be an array buffer view");
          if (v.byteLength === 0) throw new TypeError("view must have non-zero byteLength");
          const min = options?.min ?? 1;
          if (!(min > 0)) throw new TypeError("options.min must be greater than 0");
          if (min > (v.length ?? v.byteLength)) throw new RangeError("options.min must be less than or equal to view's length");
          const s = this.#r.stream;
          if (!s) throw new TypeError("Cannot read from a stream using a released reader");
          s.disturbed = true;
          const w = { chunk: (value) => resolve({ value, done: false }), close: (value) => resolve({ value, done: true }), error: reject };
          if (s.state === "errored") w.error(s.error);
          else s.ctl.readInto(v, min, w);
        });
      }
      releaseLock() { release(this.#r); }
    }
    tag(ReadableStreamBYOBReader);

    const Iterator = Object.getPrototypeOf(Object.getPrototypeOf((async function* () {})()));
    const iterate = (s, keep) => {
      const r = newReader(s, false);
      let last = Promise.resolve(), over = false;
      const queue = (f) => (last = last.then(f, f));
      return Object.setPrototypeOf(
        {
          next: () =>
            queue(async () => {
              if (over) return { value: undefined, done: true };
              try {
                const x = await readOnce(r);
                if (x.done) {
                  over = true;
                  release(r);
                }
                return x;
              } catch (e) {
                over = true;
                release(r);
                throw e;
              }
            }),
          return: (value) =>
            queue(async () => {
              if (!over) {
                over = true;
                const done = keep ? undefined : cancelStream(s, value);
                release(r);
                await done;
              }
              return { value, done: true };
            }),
        },
        Iterator,
      );
    };

    const tee = (s) => {
      const r = newReader(s, false);
      const bytes = !!s.ctl.readInto;
      let reading = false, again = false;
      const gone = [false, false], why = [];
      const cancelled = later();
      const ctl = [];
      const each = (f) => ctl.forEach((c, i) => gone[i] || f(c));
      const pull = () => {
        if (reading) return void (again = true);
        reading = true;
        pullFrom(s, {
          chunk: (x) =>
            queueTask(() => {
              again = false;
              // Before the first branch takes the bytes away.
              const copy = bytes ? x.slice() : x;
              ctl.forEach((c, i) => gone[i] || c.enqueue(i ? copy : x));
              reading = false;
              if (again) pull();
            }),
          close: () => {
            reading = false;
            each((c) => {
              c.close();
              c.byobRequest?.respond(0);
            });
            if (!gone[0] || !gone[1]) cancelled.resolve();
          },
          error: () => (reading = false),
        });
      };
      const branch = (i) =>
        new ReadableStream(
          {
            type: bytes ? "bytes" : undefined,
            start: (c) => void (ctl[i] = c),
            pull,
            cancel: (e) => {
              gone[i] = true;
              why[i] = e;
              if (gone[1 - i]) cancelled.resolve(cancelStream(s, why));
              return cancelled.promise;
            },
          },
          bytes ? { highWaterMark: 0 } : undefined,
        );
      const both = [branch(0), branch(1)];
      r.closed.promise.catch((e) => {
        ctl.forEach((c) => c.error(e));
        if (!gone[0] || !gone[1]) cancelled.resolve();
      });
      return both;
    };
    const queueTask = (f) => void Promise.resolve().then(f);

    const pipe = (s, w, options) => {
      const { preventClose = false, preventAbort = false, preventCancel = false, signal } = options ?? {};
      const r = newReader(s, false);
      const writer = newWriter(w);
      s.disturbed = true;
      return new Promise((resolve, reject) => {
        let over = false, current = Promise.resolve();
        const finish = async (act, failed, e) => {
          if (over) return;
          over = true;
          signal?.removeEventListener("abort", stop);
          // What has been read is written before the end is passed on.
          if (w.state === "writable" && !closing(w)) await current.catch(noop);
          try {
            await act?.();
          } catch (x) {
            [failed, e] = [true, x];
          }
          releaseWriter(writer);
          release(r);
          if (failed) reject(e);
          else resolve();
        };
        const stop = () => {
          const e = signal.reason === undefined ? new L.DOMException("This operation was aborted", "AbortError") : signal.reason;
          const acts = [];
          if (!preventAbort) acts.push(() => (w.state === "writable" ? abortStream(w, e) : undefined));
          if (!preventCancel) acts.push(() => (s.state === "readable" ? cancelStream(s, e) : undefined));
          void finish(() => Promise.all(acts.map((f) => f())), true, e);
        };
        if (signal) {
          if (signal.aborted) return stop();
          signal.addEventListener("abort", stop);
        }
        const sourceFailed = (e) => void finish(preventAbort ? null : () => abortStream(w, e), true, e);
        const targetFailed = (e) => void finish(preventCancel ? null : () => cancelStream(s, e), true, e);
        if (s.state === "errored") return sourceFailed(s.error);
        if (w.state === "errored" || w.state === "erroring") return targetFailed(w.error);
        if (closing(w) || w.state === "closed") {
          const e = new TypeError("the destination writable stream closed before all data could be piped to it");
          return void finish(preventCancel ? null : () => cancelStream(s, e), true, e);
        }
        writer.closed.promise.catch(targetFailed);
        const step = () => {
          if (over) return;
          writer.ready.promise.then(() => {
            if (over) return;
            pullFrom(s, {
              chunk: (x) => {
                current = writeTo(writer, x);
                current.catch(noop);
                queueTask(step);
              },
              close: () => void finish(preventClose ? null : () => closeWriter(writer), false),
              error: sourceFailed,
            });
          }, noop);
        };
        r.closed.promise.catch((e) => s.state === "errored" && sourceFailed(e));
        step();
      });
    };

    const TYPE = "First parameter has member 'type' that";
    class ReadableStream {
      #s;
      static {
        S = (x) => (isObject(x) && #s in x ? x.#s : undefined);
      }
      constructor(source, strategy = {}) {
        if (source === undefined) source = {};
        else if (!isObject(source)) throw new TypeError("First parameter is not an object.");
        if (!isObject(strategy)) throw new TypeError("Second parameter is not an object.");
        const auto = source.autoAllocateChunkSize;
        const [cancel, pull, start] = ["cancel", "pull", "start"].map((k) => method(source, k, "First parameter"));
        const s = (this.#s = make());
        const type = source.type;
        if (type !== undefined && String(type) !== "bytes") throw new TypeError(`${TYPE} '${type}' is not a valid enumeration value for ReadableStreamType`);
        if (type !== undefined) {
          if (strategy.size !== undefined) throw new RangeError("The strategy for a byte stream cannot have a size function");
          if (auto === 0) throw new TypeError("autoAllocateChunkSize must be greater than 0");
          byteSource(s, start, pull, cancel, highWater(strategy, 0), auto === undefined ? 0 : Number(auto));
        } else {
          const measure = sizeOf(strategy);
          defaultSource(s, start, pull, cancel, highWater(strategy, 1), measure);
        }
      }
      static from(source) {
        const it = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]();
        return new ReadableStream(
          {
            async pull(c) {
              const x = await it.next();
              if (!isObject(x)) throw new TypeError("The promise returned by the iterator.next() method must fulfill with an object");
              if (x.done) c.close();
              else c.enqueue(await x.value);
            },
            async cancel(why) { await it.return?.(why); },
          },
          { highWaterMark: 0 },
        );
      }
      get locked() { return this.#s.reader !== null; }
      cancel(why) { return this.locked ? Promise.reject(new TypeError("Cannot cancel a stream that already has a reader")) : cancelStream(this.#s, why); }
      getReader(options) {
        if (options?.mode === undefined) return new ReadableStreamDefaultReader(this);
        if (String(options.mode) !== "byob") throw new TypeError(`First parameter has member 'mode' that '${options.mode}' is not a valid enumeration value for ReadableStreamReaderMode`);
        return new ReadableStreamBYOBReader(this);
      }
      pipeThrough(pair, options) {
        if (this.locked) throw new TypeError("ReadableStream.prototype.pipeThrough cannot be used on a locked ReadableStream");
        const w = W(pair?.writable);
        if (!w) throw new TypeError("First parameter has member 'writable' that is not a WritableStream.");
        if (w.writer) throw new TypeError("ReadableStream.prototype.pipeThrough cannot be used on a locked WritableStream");
        pipe(this.#s, w, options).catch(noop);
        return pair.readable;
      }
      pipeTo(target, options) {
        const w = W(target);
        if (!w) return Promise.reject(new TypeError("ReadableStream.prototype.pipeTo's first argument must be a WritableStream"));
        if (this.locked) return Promise.reject(new TypeError("ReadableStream.prototype.pipeTo cannot be used on a locked ReadableStream"));
        if (w.writer) return Promise.reject(new TypeError("ReadableStream.prototype.pipeTo cannot be used on a locked WritableStream"));
        return pipe(this.#s, w, options);
      }
      tee() { return tee(this.#s); }
      values(options) { return iterate(this.#s, !!options?.preventCancel); }
      [Symbol.asyncIterator](options) { return this.values(options); }
    }
    tag(ReadableStream);

    // -- Writable --
    // w: { state, error, writer, queue, size, high, ... }; writer: { stream, closed, ready }
    const closing = (w) => w.closeAsked !== null || w.closeRunning;
    const pressure = (w) => w.high - w.size <= 0;
    const press = (w) => {
      const on = w.state === "writable" && !closing(w) && pressure(w);
      if (w.pressed === on) return;
      w.pressed = on;
      if (!w.writer) return;
      if (on) w.writer.ready = later();
      else w.writer.ready.resolve();
    };
    const newWriter = (w) => {
      if (w.writer) throw new TypeError("This stream has already been locked for exclusive writing by another writer");
      const r = { stream: w, closed: later(), ready: later() };
      w.writer = r;
      if (w.state === "errored" || w.state === "erroring") r.ready.reject(w.error);
      else if (!w.pressed) r.ready.resolve();
      if (w.state === "closed") r.closed.resolve();
      if (w.state === "errored") r.closed.reject(w.error);
      return r;
    };
    const rejectWith = (r, k, e) => {
      r[k].reject(e);
      if (k === "ready") {
        r.ready = later();
        r.ready.reject(e);
      }
    };
    const releaseWriter = (r) => {
      const w = r.stream;
      if (!w) return;
      const e = new TypeError("Writer was released and can no longer be used to monitor the stream's closedness");
      rejectWith(r, "ready", e);
      r.closed.reject(e);
      r.closed = later();
      r.closed.reject(e);
      w.writer = null;
      r.stream = null;
    };
    const startErroring = (w, e) => {
      w.state = "erroring";
      w.error = e;
      if (w.writer) rejectWith(w.writer, "ready", e);
      if (!w.running && w.started) finishErroring(w);
    };
    const finishErroring = (w) => {
      w.state = "errored";
      const e = w.error;
      for (const x of w.queue.splice(0)) x.done?.reject(e);
      w.size = 0;
      const aborted = w.abortAsked;
      w.abortAsked = null;
      const rest = () => {
        w.closeAsked?.reject(e);
        w.closeAsked = null;
        w.writer?.closed.reject(e);
      };
      if (!aborted) return rest();
      if (aborted.was) {
        aborted.done.reject(e);
        return rest();
      }
      const f = w.sink.abort;
      dropSink(w);
      attempt(() => f?.(aborted.why)).then(
        () => {
          aborted.done.resolve();
          rest();
        },
        (x) => {
          aborted.done.reject(x);
          rest();
        },
      );
    };
    const dropSink = (w) => (w.sink = {});
    const failed = (w, e) => {
      if (w.state === "writable") startErroring(w, e);
      else if (w.state === "erroring") finishErroring(w);
    };
    const advance = (w) => {
      if (!w.started || w.running) return;
      if (w.state === "erroring") return finishErroring(w);
      const x = w.queue[0];
      if (!x) return;
      w.running = true;
      if (x.close) {
        w.queue.shift();
        const done = w.closeAsked;
        w.closeAsked = null;
        w.closeRunning = true;
        const f = w.sink.close;
        dropSink(w);
        attempt(() => f?.()).then(
          () => {
            w.running = w.closeRunning = false;
            done.resolve();
            if (w.state === "erroring") {
              w.error = undefined;
              w.abortAsked?.done.resolve();
              w.abortAsked = null;
            }
            w.state = "closed";
            w.writer?.closed.resolve();
          },
          (e) => {
            w.running = w.closeRunning = false;
            done.reject(e);
            w.abortAsked?.done.reject(e);
            w.abortAsked = null;
            failed(w, e);
          },
        );
        return;
      }
      attempt(() => w.sink.write?.(x.chunk, w.api)).then(
        () => {
          w.running = false;
          x.done.resolve();
          w.queue.shift();
          w.size = w.queue.length ? w.size - x.size : 0;
          press(w);
          advance(w);
        },
        (e) => {
          w.running = false;
          w.queue.shift();
          x.done.reject(e);
          failed(w, e);
        },
      );
    };
    const writeTo = (r, chunk) => {
      const w = r.stream;
      if (!w) return Promise.reject(new TypeError("Cannot write to a stream using a released writer"));
      let size = 1;
      try {
        size = Number(w.measure(chunk));
        if (!(size >= 0) || size === Infinity) throw new RangeError("Size must be a finite, non-NaN, non-negative number.");
      } catch (e) {
        if (w.state === "writable") startErroring(w, e);
      }
      if (w.state === "errored" || w.state === "erroring") return Promise.reject(w.error);
      if (closing(w) || w.state === "closed") return Promise.reject(new TypeError("The stream is closing or closed and cannot be written to"));
      const done = Promise.withResolvers();
      w.queue.push({ chunk, size, done });
      w.size += size;
      press(w);
      advance(w);
      return done.promise;
    };
    const closeStreamW = (w) => {
      if (w.state === "closed" || w.state === "errored") return Promise.reject(new TypeError(`The stream (in ${w.state} state) is not in the writable state and cannot be closed`));
      if (closing(w)) return Promise.reject(new TypeError("Cannot close an already-closing stream"));
      w.closeAsked = later();
      const p = w.closeAsked.promise;
      if (w.writer && w.pressed && w.state === "writable") w.writer.ready.resolve();
      w.pressed = false;
      w.queue.push({ close: true });
      advance(w);
      return p;
    };
    const closeWriter = (r) => {
      const w = r.stream;
      if (closing(w) || w.state === "closed") return Promise.resolve();
      return w.state === "errored" ? Promise.reject(w.error) : closeStreamW(w);
    };
    const abortStream = (w, why) => {
      if (w.state === "closed" || w.state === "errored") return Promise.resolve();
      w.controller.abort(why);
      if (w.state === "closed" || w.state === "errored") return Promise.resolve();
      if (w.abortAsked) return w.abortAsked.done.promise;
      const was = w.state === "erroring";
      w.abortAsked = { done: later(), why: was ? undefined : why, was };
      const p = w.abortAsked.done.promise;
      if (!was) startErroring(w, why);
      return p;
    };

    class WritableStreamDefaultController {
      #w;
      constructor(key, w) {
        internal(key);
        this.#w = w;
      }
      get signal() { return this.#w.controller.signal; }
      get abortReason() { return this.#w.abortAsked?.why; }
      error(e) { if (this.#w.state === "writable") startErroring(this.#w, e); }
    }
    tag(WritableStreamDefaultController);
    class WritableStream {
      #w;
      static {
        W = (x) => (isObject(x) && #w in x ? x.#w : undefined);
      }
      constructor(sink = {}, strategy = {}) {
        if (sink === null) sink = {};
        if (!isObject(sink)) throw new TypeError("First parameter is not an object.");
        if (sink.type !== undefined) throw new RangeError("Invalid type is specified");
        const fs = Object.fromEntries(["abort", "close", "start", "write"].map((k) => [k, method(sink, k, "First parameter")]));
        const w = (this.#w = {
          state: "writable", error: undefined, writer: null, queue: [], size: 0, high: highWater(strategy, 1), measure: sizeOf(strategy), sink: fs,
          started: false, running: false, pressed: false, closeAsked: null, closeRunning: false, abortAsked: null, controller: new L.AbortController(),
        });
        w.api = new WritableStreamDefaultController(OURS, w);
        press(w);
        const r = fs.start?.(w.api);
        Promise.resolve(r).then(
          () => {
            w.started = true;
            advance(w);
          },
          (e) => {
            w.started = true;
            failed(w, e);
          },
        );
      }
      get locked() { return this.#w.writer !== null; }
      abort(why) { return this.locked ? Promise.reject(new TypeError("Cannot abort a stream that already has a writer")) : abortStream(this.#w, why); }
      close() { return this.locked ? Promise.reject(new TypeError("Cannot close a stream that already has a writer")) : closeStreamW(this.#w); }
      getWriter() { return new WritableStreamDefaultWriter(this); }
    }
    tag(WritableStream);
    class WritableStreamDefaultWriter {
      #r;
      constructor(stream) {
        const w = W(stream);
        if (!w) throw new TypeError("First parameter is not a WritableStream.");
        this.#r = newWriter(w);
      }
      get closed() { return this.#r.closed.promise; }
      get ready() { return this.#r.ready.promise; }
      get desiredSize() {
        const w = this.#r.stream;
        if (!w) throw new TypeError("Cannot desiredSize a stream using a released writer");
        return w.state === "errored" || w.state === "erroring" ? null : w.state === "closed" ? 0 : w.high - w.size;
      }
      abort(why) { return this.#r.stream ? abortStream(this.#r.stream, why) : Promise.reject(new TypeError("Cannot abort a stream using a released writer")); }
      close() { return this.#r.stream ? closeStreamW(this.#r.stream) : Promise.reject(new TypeError("Cannot close a stream using a released writer")); }
      releaseLock() { releaseWriter(this.#r); }
      write(chunk) { return writeTo(this.#r, chunk); }
    }
    tag(WritableStreamDefaultWriter);

    // -- Transform --
    class TransformStreamDefaultController {
      #t;
      constructor(key, t) {
        internal(key);
        this.#t = t;
      }
      get desiredSize() { return this.#t.out.desiredSize; }
      enqueue(chunk) {
        const t = this.#t;
        try {
          t.out.enqueue(chunk);
        } catch (e) {
          t.fail(e);
          throw S(t.readable).error ?? e;
        }
        if (t.out.desiredSize <= 0) t.hold();
      }
      error(e) { this.#t.fail(e); }
      terminate() {
        const t = this.#t;
        if (S(t.readable).state === "readable" && !S(t.readable).ctl.closing) t.out.close();
        t.stop(new TypeError("TransformStream terminated"));
      }
    }
    tag(TransformStreamDefaultController);
    class TransformStream {
      #t;
      constructor(transformer = {}, writeStrategy = {}, readStrategy = {}) {
        if (transformer === null) transformer = {};
        const { readableType, writableType } = transformer;
        if (readableType !== undefined) throw new RangeError("Invalid readableType specified");
        if (writableType !== undefined) throw new RangeError("Invalid writableType specified");
        const [start, transform, flush, cancel] = ["start", "transform", "flush", "cancel"].map((k) => method(transformer, k, "First parameter"));
        const t = (this.#t = { out: null });
        // Writes wait here until the readable side wants more.
        let gate = later(), held = true, ended = null;
        const api = new TransformStreamDefaultController(OURS, t);
        const begun = Promise.withResolvers();
        let controller;
        t.hold = () => {
          if (!held) gate = later();
          held = true;
        };
        const open = () => {
          held = false;
          gate.resolve();
        };
        t.stop = (e) => {
          controller.error(e);
          open();
        };
        t.fail = (e) => {
          t.out.error(e);
          t.stop(e);
        };
        const w = (t.writable = new WritableStream(
          {
            start: (c) => {
              controller = c;
              return begun.promise;
            },
            async write(chunk) {
              while (held) {
                await gate.promise;
                const x = W(w);
                if (x.state === "erroring") throw x.error;
              }
              try {
                await (transform ? transform(chunk, api) : api.enqueue(chunk));
              } catch (e) {
                t.fail(e);
                throw e;
              }
            },
            abort: (why) =>
              (ended ??= (async () => {
                try {
                  await cancel?.(why);
                } catch (e) {
                  t.out.error(e);
                  throw e;
                }
                t.out.error(why);
              })()),
            close: () =>
              (ended ??= (async () => {
                try {
                  await flush?.(api);
                } catch (e) {
                  t.out.error(e);
                  throw e;
                }
                const s = S(t.readable);
                if (s.state === "errored") throw s.error;
                if (!s.ctl.closing && s.state === "readable") t.out.close();
              })()),
          },
          { highWaterMark: highWater(writeStrategy, 1), size: writeStrategy?.size },
        ));
        t.readable = new ReadableStream(
          {
            start: (c) => {
              t.out = c;
              return begun.promise;
            },
            pull: () => {
              open();
            },
            cancel: (why) =>
              (ended ??= (async () => {
                try {
                  await cancel?.(why);
                } catch (e) {
                  t.stop(e);
                  throw e;
                }
                t.stop(why);
              })()),
          },
          { highWaterMark: highWater(readStrategy, 0), size: readStrategy?.size },
        );
        begun.resolve(start?.(api));
      }
      get readable() { return this.#t.readable; }
      get writable() { return this.#t.writable; }
    }
    tag(TransformStream);

    const strategy = (name, size) => {
      const C = {
        [name]: class {
          #high;
          constructor(options) {
            if (!isObject(options)) throw new TypeError("First parameter is not an object.");
            if (!("highWaterMark" in options)) throw new TypeError("First parameter has member 'highWaterMark' that is required in 'QueuingStrategyInit'.");
            this.#high = Number(options.highWaterMark);
          }
          get highWaterMark() { return this.#high; }
          get size() { return size; }
        },
      }[name];
      tag(C, name);
      return C;
    };
    const ByteLengthQueuingStrategy = strategy("ByteLengthQueuingStrategy", function size(x) { return x.byteLength; });
    const CountQueuingStrategy = strategy("CountQueuingStrategy", function size() { return 1; });
    return {
      ReadableStream, ReadableStreamDefaultController, ReadableByteStreamController, ReadableStreamBYOBRequest, ReadableStreamDefaultReader,
      ReadableStreamBYOBReader, WritableStream, WritableStreamDefaultController, WritableStreamDefaultWriter, ByteLengthQueuingStrategy,
      CountQueuingStrategy, TransformStream, TransformStreamDefaultController,
    };
  });

  // ---- Bodies ------------------------------------------------------------------------------------
  const BODIES = ["Blob", "File", "FormData", "Headers", "Request", "Response"];
  // What the rest of this file needs of the classes below: headersOf, bodyOf, streamFrom, ...
  let inner;
  provide([...BODIES, "$bodies"], () => {
    const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
    let headersOf;
    class Headers {
      #list = [];
      static { headersOf = (h) => h.#list; }
      constructor(from) {
        if (from === null || from === undefined) return;
        if (from instanceof Headers) this.#list = from.#list.map((x) => [...x]);
        else if (typeof from === "object" && typeof from[Symbol.iterator] === "function") {
          for (const pair of from) {
            if (pair?.length !== 2) throw new TypeError("Failed to construct 'Headers': Invalid value");
            this.append(pair[0], pair[1]);
          }
        } else for (const [k, v] of Object.entries(from)) this.append(k, v);
      }
      #name(k, method) {
        if (k === undefined) throw wrongType("string", k);
        k = String(k);
        if (!TOKEN.test(k)) throw new TypeError(`Failed to execute '${method}' on 'Headers: Invalid name`);
        return k.toLowerCase();
      }
      append(k, v) { this.#list.push([this.#name(k, "append"), String(v)]); }
      delete(k) {
        k = this.#name(k, "delete");
        this.#list = this.#list.filter((x) => x[0] !== k);
      }
      get(k) {
        k = this.#name(k, "get");
        const all = this.#list.filter((x) => x[0] === k);
        return all.length ? all.map((x) => x[1]).join(", ") : null;
      }
      getSetCookie() { return this.#list.filter((x) => x[0] === "set-cookie").map((x) => x[1]); }
      has(k) {
        k = this.#name(k, "has");
        return this.#list.some((x) => x[0] === k);
      }
      set(k, v) {
        k = this.#name(k, "set");
        this.#list = this.#list.filter((x) => x[0] !== k);
        this.#list.push([k, String(v)]);
      }
      forEach(f, self) { for (const [k, v] of this.#list) f.call(self, v, k, this); }
      *entries() { for (let i = 0; i < this.#list.length; i++) yield [...this.#list[i]]; }
      *keys() { for (let i = 0; i < this.#list.length; i++) yield this.#list[i][0]; }
      *values() { for (let i = 0; i < this.#list.length; i++) yield this.#list[i][1]; }
      [Symbol.iterator]() { return this.entries(); }
      inspect() { return `Headers {${this.#list.length ? ` ${this.#list.map(([k, v]) => `${/[^\w$]/.test(k) ? quote(k) : k}: ${quote(v)}`).join(", ")} ` : ""}}`; }
    }
    tag(Headers);

    let blobBytes;
    class Blob {
      #bytes;
      #type;
      static { blobBytes = (b) => b.#bytes; }
      constructor(parts = [], options = {}) {
        if (typeof parts !== "object" || parts === null || typeof parts[Symbol.iterator] !== "function") throw new TypeError("Blob parts must be a sequence");
        this.#bytes = join(Array.from(parts, (p) => (p instanceof Blob ? p.#bytes : isBytes(p) ? view(p).slice() : N.utf8Encode(String(p)))).concat(new Uint8Array(0)));
        const type = String(options?.type ?? "");
        this.#type = /^[\x20-\x7e]*$/.test(type) ? type.toLowerCase() : "";
      }
      get size() { return this.#bytes.length; }
      get type() { return this.#type; }
      async arrayBuffer() { return this.#bytes.slice().buffer; }
      async text() { return withoutBom(N.utf8Decode(this.#bytes)); }
      stream() { return streamFrom(this.#bytes); }
      slice(from = 0, to = this.size, type = "") {
        const b = new Blob([], { type });
        b.#bytes = this.#bytes.slice(Number(from), Number(to));
        return b;
      }
      inspect() { return `${this.constructor.name} { size: ${this.size}, type: "${this.#type}" }`; }
    }
    tag(Blob);
    class File extends Blob {
      #name;
      #modified;
      constructor(parts, name, options = {}) {
        super(parts, options);
        this.#name = String(name);
        this.#modified = options?.lastModified === undefined ? now() : Number(options.lastModified);
      }
      get name() { return this.#name; }
      get lastModified() { return this.#modified; }
    }
    tag(File);

    class FormData {
      #list = [];
      #entry(k, v, name) {
        if (v instanceof Blob) v = v instanceof File && name === undefined ? v : new File([v], name ?? "blob", { type: v.type });
        return [String(k), v instanceof Blob ? v : String(v)];
      }
      append(k, v, name) { this.#list.push(this.#entry(k, v, name)); }
      addValue(k, v, name) { this.append(k, v, name); }
      delete(k) { this.#list = this.#list.filter((x) => x[0] !== String(k)); }
      get(k) { return this.#list.find((x) => x[0] === String(k))?.[1] ?? null; }
      getAll(k) { return this.#list.filter((x) => x[0] === String(k)).map((x) => x[1]); }
      has(k) { return this.#list.some((x) => x[0] === String(k)); }
      set(k, v, name) {
        const at = this.#list.findIndex((x) => x[0] === String(k));
        const entry = this.#entry(k, v, name);
        if (at < 0) this.#list.push(entry);
        else this.#list = [...this.#list.slice(0, at), entry, ...this.#list.slice(at + 1).filter((x) => x[0] !== entry[0])];
      }
      forEach(f, self) { for (const [k, v] of this.#list) f.call(self, v, k, this); }
      *entries() { for (let i = 0; i < this.#list.length; i++) yield [...this.#list[i]]; }
      *keys() { for (let i = 0; i < this.#list.length; i++) yield this.#list[i][0]; }
      *values() { for (let i = 0; i < this.#list.length; i++) yield this.#list[i][1]; }
      [Symbol.iterator]() { return this.entries(); }
    }
    tag(FormData);

    const withoutBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
    const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    const writeForm = (form) => {
      const id = new Uint8Array(16);
      N.random(id);
      const boundary = "----opencvx" + hex(id);
      const name = (s) => s.replace(/\r\n?|\n/g, "%0D%0A").replaceAll('"', "%22");
      const out = [];
      for (const [k, v] of form) {
        let head = `--${boundary}\r\nContent-Disposition: form-data; name="${name(k)}"`;
        if (typeof v === "string") out.push(N.utf8Encode(`${head}\r\n\r\n${v.replace(/\r\n?|\n/g, "\r\n")}\r\n`));
        else out.push(N.utf8Encode(`${head}; filename="${name(v.name)}"\r\nContent-Type: ${v.type || "application/octet-stream"}\r\n\r\n`), blobBytes(v), N.utf8Encode("\r\n"));
      }
      out.push(N.utf8Encode(`--${boundary}--`));
      return [join(out), `multipart/form-data; boundary=${boundary}`];
    };
    const find = (bytes, what, from) => {
      for (let i = bytes.indexOf(what[0], from); i >= 0; i = bytes.indexOf(what[0], i + 1)) {
        let k = 1;
        while (k < what.length && bytes[i + k] === what[k]) k++;
        if (k === what.length) return i;
      }
      return -1;
    };
    const readForm = (bytes, boundary) => {
      const broken = () => new Error("invalid multi-part form: 'incomplete multipart stream'");
      const form = new FormData();
      const mark = N.utf8Encode("--" + boundary), next = N.utf8Encode("\r\n--" + boundary), blank = N.utf8Encode("\r\n\r\n");
      let at = find(bytes, mark, 0);
      if (at < 0) throw broken();
      at += mark.length;
      for (;;) {
        if (bytes[at] === 45 && bytes[at + 1] === 45) return form;
        const start = find(bytes, blank, at);
        const end = start < 0 ? -1 : find(bytes, next, start + 2);
        if (end < 0) throw broken();
        const head = N.utf8Decode(bytes.subarray(at, start));
        const about = /^content-disposition:(.*)$/im.exec(head)?.[1] ?? "";
        const name = /;\s*name="([^"]*)"/i.exec(about)?.[1] ?? /;\s*name=([^;\s]*)/i.exec(about)?.[1];
        const file = /;\s*filename="([^"]*)"/i.exec(about)?.[1] ?? /;\s*filename=([^;\s]*)/i.exec(about)?.[1];
        const content = bytes.subarray(start + 4, Math.max(end, start + 4));
        if (name !== undefined) {
          if (file === undefined) form.append(name, N.utf8Decode(content));
          else form.append(name, new File([content], file, { type: /^content-type:\s*(.*?)\s*$/im.exec(head)?.[1] ?? "" }));
        }
        at = end + next.length;
      }
    };

    // A body: `bytes` when it is known, else a `stream`, else nothing.
    const streamFrom = (bytes) =>
      new L.ReadableStream({
        type: "bytes",
        pull(c) {
          if (bytes.length) c.enqueue(bytes.slice());
          c.close();
          c.byobRequest?.respond(0);
        },
      });
    const wrap = (v) => {
      if (v === null || v === undefined) return [{ bytes: null, stream: null, used: false }, null];
      if (v instanceof L.ReadableStream) return [{ bytes: null, stream: v, used: false }, null];
      let bytes, type = null;
      if (v instanceof Blob) [bytes, type] = [blobBytes(v), v.type || null];
      else if (isBytes(v)) bytes = view(v).slice();
      else if (v instanceof FormData) [bytes, type] = writeForm(v);
      else if (v instanceof L.URLSearchParams) [bytes, type] = [N.utf8Encode(v.toString()), "application/x-www-form-urlencoded;charset=UTF-8"];
      else [bytes, type] = [N.utf8Encode(String(v)), "text/plain;charset=UTF-8"];
      return [{ bytes, stream: null, used: false }, type];
    };
    const streamOf = (b) => {
      if (!b.stream && b.bytes) b.stream = streamFrom(b.bytes);
      return b.stream;
    };
    const readAll = async (stream) => {
      const reader = stream.getReader();
      const out = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return out.length ? join(out) : new Uint8Array(0);
        out.push(typeof value === "string" ? N.utf8Encode(value) : bytesOf(value));
      }
    };
    const consume = async (b, method, on) => {
      if (!b.bytes && !b.stream) return new Uint8Array(0);
      if (b.used) throw new TypeError(`Failed to execute '${method}' on '${on}': body stream already read`);
      if (b.stream?.locked) b.stream.getReader();
      b.used = true;
      return b.stream ? readAll(b.stream) : b.bytes;
    };
    // Two bodies where there was one.
    const split = (b) => {
      if (b.used) return { bytes: b.bytes || b.stream ? new Uint8Array(0) : null, stream: null, used: false };
      if (!b.stream) return { ...b };
      const [mine, other] = b.stream.tee();
      b.stream = mine;
      b.bytes = null;
      return { bytes: null, stream: other, used: false };
    };

    let bodyOf;
    // The members that Request and Response share.
    const withBody = (C, on) => {
      const o = {
        get body() { return streamOf(bodyOf(this)); },
        get bodyUsed() { return bodyOf(this).used; },
        async arrayBuffer() {
          const x = await consume(bodyOf(this), "arrayBuffer", on);
          return x.byteLength === x.buffer.byteLength && bodyOf(this).bytes !== x ? x.buffer : x.slice().buffer;
        },
        async blob() { return new Blob([await consume(bodyOf(this), "blob", on)], { type: this.headers.get("content-type") ?? "" }); },
        async text() { return withoutBom(N.utf8Decode(await consume(bodyOf(this), "text", on))); },
        async json() { return parse(withoutBom(N.utf8Decode(await consume(bodyOf(this), "json", on)))); },
        async formData() {
          const body = bodyOf(this);
          const early = body.stream ? await consume(body, "formData", on) : null;
          const read = async () => early ?? consume(body, "formData", on);
          const type = this.headers.get("content-type");
          if (type === null) throw new TypeError("Body cannot be decoded as form data");
          const kind = /^\s*([^/;\s]+\/[^/;\s]+)\s*(;.*)?$/.exec(type);
          if (!kind) throw new TypeError("Invalid content type");
          switch (kind[1].toLowerCase()) {
            case "application/x-www-form-urlencoded": {
              const form = new FormData();
              for (const [k, v] of new L.URLSearchParams(N.utf8Decode(await read()))) form.append(k, v);
              return form;
            }
            case "multipart/form-data": {
              const m = /;\s*boundary=(?:"([^"]*)"|([^;\s]*))/i.exec(type);
              if (!m) throw new TypeError("Missing boundary parameter in mime type of multipart formdata.");
              if (pure()) throw new Error(`Can't use formData() ${ACTION}`);
              const bytes = await read();
              // Nobody is named as the caller of what goes wrong in there.
              return new Promise((resolve) => resolve()).then(() => readForm(bytes, m[1] ?? m[2]));
            }
          }
          throw new TypeError("Body cannot be decoded as form data");
        },
      };
      const all = Object.getOwnPropertyDescriptors(o);
      for (const k of Object.keys(all)) defineProperty(C.prototype, k, { ...all[k], enumerable: false });
      tag(C, on);
    };

    const normal = (m) => {
      const up = m.toUpperCase();
      return ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"].includes(up) ? up : m;
    };
    let requestState, responseState;
    class Request {
      #s;
      static {
        requestState = (r) => (typeof r === "object" && r !== null && #s in r ? r.#s : undefined);
      }
      constructor(input, options = {}) {
        options ??= {};
        const from = requestState(input);
        if (input === undefined) throw new TypeError("Request URL is undefined");
        const url = from ? from.url : new L.URL(input);
        if (!/^https?:$/.test(url.protocol)) throw new TypeError(`Unsupported URL scheme -- http and https are supported (scheme was ${url.protocol.slice(0, -1)})`);
        const method = options.method === undefined ? (from?.method ?? "GET") : normal(String(options.method));
        const headers = new Headers(options.headers ?? from?.headers);
        let body;
        if (options.body !== undefined && options.body !== null) {
          if (method === "GET" || method === "HEAD") throw new TypeError("Failed to construct 'Request': Request with GET/HEAD method cannot have body.");
          let type;
          [body, type] = wrap(options.body);
          if (type && !headers.has("content-type")) headers.append("content-type", type);
        } else if (from && (from.body.bytes || from.body.stream)) {
          if (from.body.used) throw new TypeError("Failed to execute 'new Request()' on 'Request': body stream already read");
          body = { ...from.body };
          from.body.used = true;
        } else [body] = wrap(null);
        this.#s = {
          url, method, headers, body, signal: options.signal ?? from?.signal ?? new L.AbortSignal(), redirect: options.redirect ?? from?.redirect ?? "follow",
          keepalive: !!(options.keepalive ?? from?.keepalive), referrer: options.referrer ?? from?.referrer ?? "about:client", policy: options.referrerPolicy ?? from?.policy ?? "",
        };
      }
      get method() { return this.#s.method; }
      get url() { return this.#s.url.href; }
      get headers() { return this.#s.headers; }
      get signal() { return this.#s.signal; }
      get redirect() { return this.#s.redirect; }
      get keepalive() { return this.#s.keepalive; }
      get referrer() { return this.#s.referrer; }
      get referrerPolicy() { return this.#s.policy; }
      get destination() { return unsupported("get destination for Request"); }
      get mode() { return unsupported("get mode for Request"); }
      get credentials() { return unsupported("get credentials for Request"); }
      get cache() { return unsupported("get cache for Request"); }
      get integrity() { return unsupported("get integrity for Request"); }
      get isReloadNavigation() { return unsupported("get isReloadNavigation for Request"); }
      get isHistoryNavigation() { return unsupported("get isHistoryNavigation for Request"); }
      get duplex() { return unsupported("get duplex for Request"); }
      clone() {
        const r = new Request(this.#s.url);
        r.#s = { ...this.#s, headers: new Headers(this.#s.headers), body: split(this.#s.body) };
        return r;
      }
      toJSON() { return {}; }
      inspect() { return `Request { method: ${quote(this.method)}, url: ${quote(this.url)}, headers: ${this.headers.inspect()} }`; }
    }
    withBody(Request, "Request");

    const NULL_BODY = [101, 204, 205, 304];
    class Response {
      #s;
      static {
        responseState = (r) => (typeof r === "object" && r !== null && #s in r ? r.#s : undefined);
      }
      constructor(body = null, options = {}) {
        const status = options?.status === undefined ? 200 : Number(options.status);
        if (!(Number.isInteger(status) && status >= 200 && status <= 599)) throw new RangeError("Failed to construct 'Response': The status provided is outside the range [200, 599].");
        const headers = new Headers(options?.headers);
        const [b, type] = wrap(body);
        if (body !== null && body !== undefined && NULL_BODY.includes(status)) throw new TypeError("Response with null body status cannot have body");
        if (type && !headers.has("content-type")) headers.append("content-type", type);
        this.#s = { status, text: options?.statusText === undefined ? "" : String(options.statusText), headers, body: b, url: "", redirected: false, type: "default" };
      }
      static error() { return new Response(null, { status: 500 }); }
      static json(data, options = {}) {
        let text, bad = data === undefined;
        try {
          text = stringify(data);
        } catch {
          bad = true;
        }
        if (bad) throw new TypeError("Failed to execute 'json' on 'Response': The data is not JSON serializable");
        const headers = new Headers(options?.headers);
        if (!headers.has("content-type")) headers.append("content-type", "application/json");
        return new Response(text, { ...options, headers });
      }
      static redirect(url, status = 302) { return new Response(null, { status, headers: { location: String(url) } }); }
      get status() { return this.#s.status; }
      get statusText() { return this.#s.text; }
      get ok() { return this.#s.status >= 200 && this.#s.status < 300; }
      get headers() { return this.#s.headers; }
      get url() { return this.#s.url; }
      get redirected() { return this.#s.redirected; }
      get type() { return this.#s.type; }
      clone() {
        const r = new Response();
        r.#s = { ...this.#s, headers: new Headers(this.#s.headers), body: split(this.#s.body) };
        return r;
      }
      toJSON() { return {}; }
      inspect() { return `Response { status: ${this.status}, statusText: ${quote(this.statusText)}, headers: ${this.headers.inspect()}, url: ${quote(this.url)} }`; }
    }
    withBody(Response, "Response");
    bodyOf = (x) => {
      const s = requestState(x) ?? responseState(x);
      if (!s) throw new TypeError("Illegal invocation");
      return s.body;
    };
    inner = { blobBytes, headersOf, requestState, responseState };
    return { Blob, File, FormData, Headers, Request, Response, $bodies: inner };
  });

  // ---- Operations --------------------------------------------------------------------------------
  // An action may have this many calls and fetches under way. More wait for their turn.
  const MAX_OPS = 8;
  let running = 0;
  const line = [];
  const turn = () => {
    if (pure() || running < MAX_OPS) {
      running++;
      return undefined;
    }
    return new Promise((resolve) => line.push(resolve));
  };
  const leave = () => {
    const next = line.shift();
    if (next) next();
    else running--;
  };

  // ---- fetch -------------------------------------------------------------------------------------
  let fetchId = 0;
  // What an event about a fetch is for: { head, body }
  const fetches = new Map();
  const aborted = () => new L.DOMException("The signal has been aborted", "AbortError");
  const sendBody = async (id, stream) => {
    const reader = stream.getReader();
    const f = fetches.get(id);
    for (;;) {
      const { done, value } = await reader.read();
      if (!fetches.has(id)) return void reader.cancel().catch(noop);
      if (N.fetchWrite(id, done ? null : bytesOf(value))) await new Promise((resolve) => (f.drained = resolve));
      if (done) return;
    }
  };
  // One request and its answer, without following it anywhere.
  const exchange = async (url, method, headers, body, signal) => {
    const id = ++fetchId;
    const f = {};
    fetches.set(id, f);
    const drop = () => {
      fetches.delete(id);
      N.fetchDrop(id);
    };
    const answer = new Promise((resolve, reject) => {
      f.head = resolve;
      f.refuse = (why) => resolve({ why });
      f.fail = reject;
    });
    const failure = (why) => new TypeError(`error sending request for url (${url}): ${why}`);
    let controller = null;
    const stop = () => {
      drop();
      const e = aborted();
      f.fail(e);
      try {
        controller?.error(e);
      } catch {}
      f.wake?.();
    };
    signal?.addEventListener?.("abort", stop, { once: true });
    N.fetch(id, method, url, headers, body.stream ? true : body.bytes);
    // An error in the app's own stream is nobody's to catch.
    if (body.stream) void sendBody(id, body.stream);
    let text;
    try {
      text = await answer;
    } catch (e) {
      drop();
      throw e;
    }
    // Made here, where the engine still knows who awaits this fetch, the error names their line.
    if (typeof text === "object") {
      drop();
      throw failure(text.why);
    }
    const [status, ...rest] = text.split("\n");
    rest.pop();
    const list = [];
    for (let i = 0; i + 1 < rest.length; i += 2) list.push([rest[i], rest[i + 1]]);
    const over = () => {
      signal?.removeEventListener?.("abort", stop);
      drop();
    };
    const stream = () =>
      new L.ReadableStream({
        type: "bytes",
        start(c) { controller = c; },
        async pull(c) {
          let got = N.fetchRead(id);
          if (got === undefined) {
            got = await new Promise((resolve) => {
              f.body = resolve;
              f.wake = () => resolve(undefined);
            });
          }
          if (got === undefined) return;
          if (typeof got === "string") {
            over();
            throw failure(got);
          }
          if (got === null) {
            over();
            c.close();
            c.byobRequest?.respond(0);
          } else if (got.byteLength) c.enqueue(new Uint8Array(got));
        },
        cancel: over,
      });
    return { status: Number(status), list, stream, over };
  };
  const STATUS = {
    200: "OK", 201: "Created", 202: "Accepted", 203: "Non Authoritative Information", 204: "No Content", 205: "Reset Content", 206: "Partial Content", 207: "Multi-Status", 208: "Already Reported",
    226: "IM Used", 300: "Multiple Choices", 301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified", 305: "Use Proxy", 307: "Temporary Redirect", 308: "Permanent Redirect",
    400: "Bad Request", 401: "Unauthorized", 402: "Payment Required", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 406: "Not Acceptable", 407: "Proxy Authentication Required",
    408: "Request Timeout", 409: "Conflict", 410: "Gone", 411: "Length Required", 412: "Precondition Failed", 413: "Payload Too Large", 414: "URI Too Long", 415: "Unsupported Media Type",
    416: "Range Not Satisfiable", 417: "Expectation Failed", 418: "I'm a teapot", 421: "Misdirected Request", 422: "Unprocessable Entity", 423: "Locked", 424: "Failed Dependency", 425: "Too Early",
    426: "Upgrade Required", 428: "Precondition Required", 429: "Too Many Requests", 431: "Request Header Fields Too Large", 451: "Unavailable For Legal Reasons", 500: "Internal Server Error",
    501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout", 505: "HTTP Version Not Supported", 506: "Variant Also Negotiates", 507: "Insufficient Storage",
    508: "Loop Detected", 510: "Not Extended", 511: "Network Authentication Required",
  };
  const MAX_REDIRECTS = 20;
  async function fetch(input, options) {
    const never = importing;
    const request = new L.Request(input, options);
    const { requestState, responseState, headersOf } = L.$bodies;
    const { signal, redirect } = requestState(request);
    let { url, method, body, headers } = requestState(request);
    // Whatever goes wrong from here on is not the calling line's doing.
    await undefined;
    if (never) return new Promise(noop);
    const refuse = (why) => new TypeError(`fetch to ${url.href} failed: ${why}`);
    if (pure()) throw refuse(`Can't use fetch() ${ACTION}`);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method)) throw refuse("Invalid arguments for `fetch`: invalid HTTP method");
    for (const [k, v] of headersOf(headers)) if (/[\x00-\x08\x0a-\x1f\x7f]/.test(v)) throw refuse(`Invalid arguments for \`fetch\`: Header \`${k}\` has an invalid value`);
    if (body.used) throw new TypeError("Failed to execute 'fetch': body stream already read");
    body.used = true;
    headers = new L.Headers(headers);
    if (!headers.has("user-agent")) headers.append("user-agent", "Convex/1.0");
    if (init.requestId) headers.set("convex-request-id", init.requestId);
    await turn();
    try {
      for (let hops = 0; ; hops++) {
        const to = new L.URL(url);
        to.hash = "";
        const r = await exchange(to.href, method, headersOf(headers).flat(), body, signal);
        const location = r.list.find((x) => x[0] === "location")?.[1];
        if ([301, 302, 303, 307, 308].includes(r.status) && location !== undefined && redirect !== "manual") {
          r.over();
          if (redirect === "error") throw new TypeError("fetch attempted redirect");
          if (hops >= MAX_REDIRECTS) throw new TypeError("fetch too many redirects");
          const next = new L.URL(location, url);
          if (!/^https?:$/.test(next.protocol)) throw new TypeError(`Unsupported URL scheme -- http and https are supported (scheme was ${next.protocol.slice(0, -1)})`);
          if (r.status === 303 ? method !== "GET" && method !== "HEAD" : r.status < 303 && method === "POST") {
            method = "GET";
            body = { bytes: null, stream: null };
            for (const k of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) headers.delete(k);
          } else if (body.stream) throw new TypeError("fetch cannot redirect with streamed body");
          // Credentials are for the origin they were given to.
          if (next.origin !== url.origin) for (const k of ["authorization", "cookie", "proxy-authorization"]) headers.delete(k);
          url = next;
          continue;
        }
        const empty = method === "HEAD" || [204, 205, 304].includes(r.status);
        if (empty) r.over();
        const status = r.status >= 200 && r.status <= 599 ? r.status : 599;
        const out = new L.Response(empty ? null : r.stream(), { status, statusText: STATUS[r.status] ?? "", headers: r.list });
        Object.assign(responseState(out), { url: to.href, redirected: hops > 0, type: "basic" });
        return out;
      }
    } finally {
      leave();
    }
  }
  const HEAD = 2, BODY = 3, END = 4, FAIL = 5, DRAIN = 6;
  const fetched = (kind, id, text, bytes) => {
    const f = fetches.get(id);
    if (!f) return;
    if (kind === HEAD) return f.head(text);
    if (kind === DRAIN) return f.drained?.();
    if (kind === FAIL) f.refuse(text);
    const body = f.body;
    f.body = null;
    body?.(kind === BODY ? bytes : kind === END ? null : text);
  };

  // ---- Cryptography ------------------------------------------------------------------------------
  // The natives hold the primitives. Keys are kept as DER, or as plain bytes when they are secret.
  provide(["Crypto", "SubtleCrypto", "CryptoKey", "crypto"], () => {
    const dom = (name) => (why) => new L.DOMException(why, name);
    const operation = dom("OperationError"), data = dom("DataError"), access = dom("InvalidAccessError"), syntax = dom("SyntaxError"), unknown = dom("NotSupportedError");
    const bare = (o) => Object.assign(Object.create(null), o);
    const noRandom = () => {
      if (pure()) throw new Error(`Can't use cryptographic randomness ${ACTION}`);
    };

    // -- Reading arguments, with the words of the decoder on the other side of the official runtime --
    const HASHES = ["SHA-1", "SHA-256", "SHA-384", "SHA-512"];
    const CURVES = ["P-256", "P-384", "P-521"];
    const USAGES = ["encrypt", "decrypt", "sign", "verify", "deriveKey", "deriveBits", "wrapKey", "unwrapKey", "encapsulateKey", "encapsulateBits", "decapsulateKey", "decapsulateBits"];
    const FORMATS = ["raw", "pkcs8", "spki", "jwk", "raw-public", "raw-seed"];
    const oneOf = (v, list) => {
      if (typeof v !== "string") throw wrongType("string", v);
      if (!list.includes(v)) throw new Error(`unknown variant \`${v}\`, expected ${list.length > 1 ? "one of " : ""}${list.map((x) => `\`${x}\``).join(", ")}`);
      return v;
    };
    const field = (o, k) => {
      if (typeof o !== "object" || o === null) throw wrongType("object", o);
      if (o[k] === undefined) throw new Error(`missing field \`${k}\``);
      return o[k];
    };
    const count = (o, k) => {
      const n = field(o, k);
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0) throw wrongType("u32", n);
      return n;
    };
    const buffer = (o, k) => bytesOf(field(o, k));
    const optional = (o, k) => (o[k] === undefined || o[k] === null ? null : bytesOf(o[k]));
    const hashOf = (o) => {
      const h = field(o, "hash");
      return oneOf(typeof h === "object" && h !== null ? field(h, "name") : h, HASHES);
    };
    const NAMES = [
      "HMAC", "AES-GCM", "AES-CBC", "AES-CTR", "AES-KW", "PBKDF2", "HKDF", "ECDSA", "ECDH", "Ed25519", "X25519", "RSASSA-PKCS1-v1_5", "RSA-PSS", "RSA-OAEP",
      "ML-KEM-512", "ML-KEM-768", "ML-KEM-1024", "ML-DSA-44", "ML-DSA-65", "ML-DSA-87", "MLKEM768-P256", "MLKEM768-X25519", "MLKEM1024-P384", ...HASHES,
    ];
    // The algorithm's canonical name, which has to be one of `kinds`.
    const nameOf = (alg, kinds) => {
      let name = alg;
      if (typeof alg === "object" && alg !== null) {
        if (!("name" in alg)) throw new TypeError("'name' missing in algorithm");
        name = alg.name;
      }
      if (typeof name !== "string") throw unknown("Unrecognized or invalid algorithm");
      const low = name.toLowerCase();
      const found = NAMES.find((x) => x.toLowerCase() === low);
      if (!found || !kinds.includes(found)) throw unknown(`Unrecognized or invalid algorithm ${low}`);
      return found;
    };
    const RSA = ["RSASSA-PKCS1-v1_5", "RSA-PSS", "RSA-OAEP"];
    const EC = ["ECDSA", "ECDH"];
    const AES = ["AES-GCM", "AES-CBC", "AES-CTR"];
    const DSA = ["ML-DSA-44", "ML-DSA-65", "ML-DSA-87"];
    const KEM = ["ML-KEM-512", "ML-KEM-768", "ML-KEM-1024"];
    // Two key agreements in one: the sizes of the ML-KEM half, the other half, and what names the pair.
    const HYBRID = {
      "MLKEM768-P256": { pq: "ML-KEM-768", curve: "P-256", pub: 1184, ct: 1088, element: 65, seed: 128, scalar: 32, label: "MLKEM768-P256" },
      "MLKEM768-X25519": { pq: "ML-KEM-768", curve: "X25519", pub: 1184, ct: 1088, element: 32, seed: 32, scalar: 32, label: "\\.//^\\" },
      "MLKEM1024-P384": { pq: "ML-KEM-1024", curve: "P-384", pub: 1568, ct: 1568, element: 97, seed: 48, scalar: 48, label: "MLKEM1024-P384" },
    };
    const PAIRS = [...KEM, ...Object.keys(HYBRID)];

    // -- Keys --
    const materials = new WeakMap();
    class CryptoKey {
      constructor() { throw new TypeError("Illegal constructor"); }
    }
    const newKey = (type, extractable, algorithm, usages, material) => {
      const k = Object.create(CryptoKey.prototype);
      materials.set(k, material);
      for (const [name, value] of Object.entries({ type, extractable, algorithm, usages })) defineProperty(k, name, { value, enumerable: true });
      return k;
    };
    const materialOf = (k) => {
      const m = typeof k === "object" && k !== null ? materials.get(k) : undefined;
      if (m === undefined) throw new TypeError("not of type CryptoKey");
      return m;
    };
    tag(CryptoKey);
    const usagesOf = (list) => [...new Set(Array.from(list, (u) => oneOf(u, USAGES)))];
    const allow = (usages, allowed) => {
      if (usages.some((u) => !allowed.includes(u))) throw syntax("invalid key_usages");
    };
    const useful = (k) => {
      const key = k.privateKey ?? k;
      if (key.type !== "public" && !key.usages.length) throw syntax("invalid key usages");
      return k;
    };
    const url64 = (bytes) => encode64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const un64 = (s) => {
      if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
      return decode64(s.replaceAll("-", "+").replaceAll("_", "/"));
    };
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    const checkJwk = (jwk, { kty, crv, algs, use }, extractable, usages) => {
      if (jwk.kty !== kty) throw data(`JWK "kty" must be "${kty}"`);
      if (crv && jwk.crv !== crv) throw data(`JWK "crv" must be "${crv}"`);
      if (extractable && jwk.ext === false) throw data('JWK "ext" must be true');
      if (use && usages.length && jwk.use !== undefined && jwk.use !== use) throw data(`JWK "use" must be "${use}"`);
      if (jwk.key_ops !== undefined) {
        const ops = Array.from(jwk.key_ops);
        if (new Set(ops).size !== ops.length) throw data('JWK "key_ops" must not contain duplicates');
        for (const u of usages) if (!ops.includes(u)) throw data(`JWK "key_ops" does not contain "${u}"`);
      }
      if (algs && jwk.alg !== undefined && !algs.includes(jwk.alg)) throw data(`JWK "alg" must be ${algs.map((a) => `"${a}"`).join(" or ")}`);
    };

    // Each family says how to generate, import and export. `halves` splits usages between two keys.
    const halves = (alg, usages, extractable, [pub, priv], forPublic) => ({
      publicKey: newKey("public", true, alg, usages.filter((u) => forPublic.includes(u)), new Uint8Array(pub)),
      privateKey: newKey("private", extractable, alg, usages.filter((u) => !forPublic.includes(u)), new Uint8Array(priv)),
    });
    const BLOCK = { "SHA-1": 512, "SHA-256": 512, "SHA-384": 1024, "SHA-512": 1024 };
    const randomKey = (n) => {
      const k = new Uint8Array(n);
      N.random(k);
      return k;
    };
    const hmacKey = (hash, bytes, extractable, usages) => newKey("secret", extractable, bare({ name: "HMAC", hash: bare({ name: hash }), length: bytes.length * 8 }), usages, bytes);
    const hmac = {
      generate(alg, _, extractable, usages) {
        const hash = hashOf(alg);
        noRandom();
        allow(usages, ["sign", "verify"]);
        const length = alg.length === undefined ? BLOCK[hash] : count(alg, "length");
        if (!length) throw operation("length must not be zero");
        return hmacKey(hash, randomKey(Math.ceil(length / 8)), extractable, usages);
      },
      import(format, input, alg, _, extractable, usages) {
        const hash = hashOf(alg);
        allow(usages, ["sign", "verify"]);
        let bytes = input;
        if (format === "jwk") {
          checkJwk(input, { kty: "oct", algs: [`HS${hash.slice(4)}`], use: "sig" }, extractable, usages);
          bytes = un64(input.k);
          if (!bytes) throw data("invalid key data");
        } else if (format !== "raw") throw unknown("unsupported import format");
        if (!bytes.length) throw data("provided HMAC key is empty");
        if (alg.length !== undefined) {
          const length = count(alg, "length");
          if (!length) throw data("length must not be zero");
          if (length > bytes.length * 8) throw data("provided HMAC key is shorter than requested length");
          if (length <= bytes.length * 8 - 8) throw data("provided HMAC key is longer than requested length");
        }
        return hmacKey(hash, bytes.slice(), extractable, usages);
      },
      export: (format, key, bytes) => secret(format, key, bytes, `HS${key.algorithm.hash.name.slice(4)}`),
    };
    const secret = (format, key, bytes, alg) => {
      if (format === "raw") return bytes.slice().buffer;
      if (format === "jwk") return bare({ kty: "oct", key_ops: [...key.usages], alg, ext: key.extractable, k: url64(bytes) });
      throw unknown("unsupported export format");
    };
    const CIPHER = ["encrypt", "decrypt", "wrapKey", "unwrapKey"];
    const aes = {
      generate(alg, name, extractable, usages) {
        const length = count(alg, "length");
        noRandom();
        allow(usages, CIPHER);
        if (![128, 192, 256].includes(length)) throw operation("AES key length must be 128, 192, or 256 bits");
        return newKey("secret", extractable, bare({ name, length }), usages, randomKey(length / 8));
      },
      import(format, input, _, name, extractable, usages) {
        allow(usages, CIPHER);
        let bytes = input;
        if (format === "jwk") {
          bytes = un64(input.k);
          checkJwk(input, { kty: "oct", algs: bytes ? [`A${bytes.length * 8}${name.slice(4)}`] : null, use: "enc" }, extractable, usages);
          if (!bytes) throw data("invalid key data");
        } else if (format !== "raw") throw unknown("unsupported import format");
        if (![16, 24, 32].includes(bytes.length)) throw data("invalid key length");
        return newKey("secret", extractable, bare({ name, length: bytes.length * 8 }), usages, bytes.slice());
      },
      export: (format, key, bytes) => secret(format, key, bytes, `A${bytes.length * 8}${key.algorithm.name.slice(4)}`),
    };
    const password = {
      import(format, input, _, name, extractable, usages) {
        allow(usages, ["deriveBits", "deriveKey"]);
        if (format !== "raw") throw unknown("unsupported input format");
        if (extractable) throw syntax(`${name} keys cannot be extractable`);
        return newKey("secret", false, bare({ name }), usages, input.slice());
      },
    };

    const EC_USES = { ECDSA: [["verify"], ["sign"]], ECDH: [[], ["deriveKey", "deriveBits"]] };
    const WIDTH = { "P-256": 32, "P-384": 48, "P-521": 66 };
    const ec = {
      generate(alg, name, extractable, usages) {
        const curve = oneOf(field(alg, "namedCurve"), CURVES);
        noRandom();
        allow(usages, EC_USES[name].flat());
        return halves(bare({ name, namedCurve: curve }), usages, extractable, N.keygen("EC", curve), EC_USES[name][0]);
      },
      import(format, input, alg, name, extractable, usages) {
        const curve = oneOf(field(alg, "namedCurve"), CURVES);
        const priv = format === "pkcs8" || (format === "jwk" && input.d !== undefined);
        const type = priv ? "private" : "public";
        allow(usages, EC_USES[name][priv ? 1 : 0]);
        let der;
        if (format === "jwk") {
          checkJwk(input, { kty: "EC", use: name === "ECDSA" ? "sig" : "enc" }, extractable, usages);
          if (input.crv !== curve) throw data("EC curve mismatch");
          const [x, y] = [un64(input.x), un64(input.y)];
          const w = WIDTH[curve];
          if (x?.length !== w || y?.length !== w) throw data("invalid EC public key coordinates");
          const point = join([new Uint8Array([4]), x, y]);
          if (!priv) der = N.keyFrom(curve, false, point);
          else {
            const d = un64(input.d);
            der = d?.length === w ? N.keyFrom(curve, true, point, d) : null;
          }
          if (!der) throw data(`invalid EC ${type} key${priv ? "" : " coordinates"}`);
        } else if (format === "raw" || format === "raw-public") {
          der = N.keyFrom(curve, false, input);
          if (!der) throw data("invalid EC public key");
        } else if (format === "spki" || format === "pkcs8") {
          const kind = N.keyForm(input, priv, "kind");
          if (!kind) throw data(priv ? "invalid PublicKeyInfo" : "invalid SubjectPublicKeyInfo document");
          if (!CURVES.includes(kind)) throw data(priv ? "not an EC key" : "algorithm oid is not id-ecPublicKey");
          if (kind !== curve) throw data("EC curve mismatch");
          der = N.keyForm(input, priv, "der");
        } else throw unknown("unsupported import format");
        return newKey(type, priv ? extractable : true, bare({ name, namedCurve: curve }), usages, new Uint8Array(der));
      },
      export(format, key, der) {
        const priv = key.type === "private";
        if (format === "jwk") {
          const [x, y, d] = N.keyParts(der, priv).map((p) => url64(new Uint8Array(p)));
          return bare({ kty: "EC", key_ops: [...key.usages], ext: key.extractable, crv: key.algorithm.namedCurve, x, y, ...(priv ? { d } : {}) });
        }
        if (priv ? format === "pkcs8" : format === "spki") return der.slice().buffer;
        if (!priv && (format === "raw" || format === "raw-public")) return N.keyForm(der, false, "raw");
        if (["raw", "raw-public", "spki", "pkcs8"].includes(format)) throw access(`invalid export format for EC ${key.type} key`);
        throw unknown("unsupported export format");
      },
    };

    const OKP_USES = { Ed25519: [["verify"], ["sign"]], X25519: [[], ["deriveKey", "deriveBits"]] };
    const okp = {
      generate(_, name, extractable, usages) {
        noRandom();
        allow(usages, OKP_USES[name].flat());
        return halves(bare({ name }), usages, extractable, N.keygen(name), OKP_USES[name][0]);
      },
      import(format, input, _, name, extractable, usages) {
        const priv = format === "pkcs8" || (format === "jwk" && input.d !== undefined);
        allow(usages, OKP_USES[name][priv ? 1 : 0]);
        let der;
        if (format === "jwk") {
          checkJwk(input, { kty: "OKP", crv: name, algs: name === "Ed25519" ? ["Ed25519", "EdDSA"] : null, use: name === "Ed25519" ? "sig" : "enc" }, extractable, usages);
          const x = un64(input.x);
          if (x?.length !== 32) throw data("invalid key `x`");
          if (!priv) der = N.keyFrom(name, false, x);
          else {
            const d = un64(input.d);
            der = d?.length === 32 ? N.keyFrom(name, true, d) : null;
            if (!der) throw data("invalid key `d`");
            if (!same(new Uint8Array(N.keyForm(der, true, "raw")), x)) throw data("JWT `d` and `x` do not match");
          }
        } else if (format === "raw" || format === "raw-public") {
          if (input.length !== 32) throw data(`${name} public key must be 256 bits`);
          der = N.keyFrom(name, false, input);
        } else if (format === "spki" || format === "pkcs8") {
          const kind = N.keyForm(input, priv, "kind");
          if (!kind) throw data(!priv ? "invalid SubjectPublicKeyInfo document" : name === "Ed25519" ? "Invalid Ed25519 private key" : "invalid X25519 PrivateKeyInfo");
          if (kind.toLowerCase() !== name.toLowerCase()) throw data(!priv ? `SubjectPublicKeyInfo algorithm is not id-${name}` : name === "Ed25519" ? "Invalid Ed25519 private key" : "PrivateKeyInfo algorithm is not id-X25519");
          der = N.keyForm(input, priv, "der");
        } else throw unknown("unsupported import format");
        return newKey(priv ? "private" : "public", priv ? extractable : true, bare({ name }), usages, new Uint8Array(der));
      },
      export(format, key, der) {
        const priv = key.type === "private";
        const { name } = key.algorithm;
        if (format === "jwk") {
          const raw = (what) => url64(new Uint8Array(N.keyForm(der, priv, what)));
          return bare({ kty: "OKP", key_ops: [...key.usages], ...(name === "Ed25519" ? { alg: name } : {}), ext: key.extractable, crv: name, x: raw("raw"), ...(priv ? { d: raw("secret") } : {}) });
        }
        if (priv ? format === "pkcs8" : format === "spki") return der.slice().buffer;
        if (!priv && (format === "raw" || format === "raw-public")) return N.keyForm(der, false, "raw");
        if (["raw", "raw-public", "spki", "pkcs8"].includes(format)) throw access(`invalid export format for ${name} ${key.type} key`);
        throw unknown("unsupported export format");
      },
    };

    const rsaUses = (name) => (name === "RSA-OAEP" ? [["encrypt", "wrapKey"], ["decrypt", "unwrapKey"]] : [["verify"], ["sign"]]);
    const rsaAlg = (name, hash) => {
      const n = hash.slice(4);
      return name === "RSA-OAEP" ? (n === "1" ? "RSA-OAEP" : `RSA-OAEP-${n}`) : `${name === "RSA-PSS" ? "PS" : "RS"}${n}`;
    };
    const rsaInfo = (name, hash, der, priv) => {
      const [n, e] = N.keyParts(der, priv).map((p) => new Uint8Array(p));
      return bare({ name, modulusLength: n.length * 8 - Math.clz32(n[0] ?? 0) + 24, publicExponent: e, hash: bare({ name: hash }) });
    };
    const RSA_PARTS = ["n", "e", "d", "p", "q", "dp", "dq", "qi"];
    const rsa = {
      generate(alg, name, extractable, usages) {
        const bits = count(alg, "modulusLength"), exponent = buffer(alg, "publicExponent"), hash = hashOf(alg);
        noRandom();
        const uses = rsaUses(name);
        allow(usages, uses.flat());
        if (![2048, 3072, 4096].includes(bits)) throw operation("unsupported RSA modulus length");
        if (!exponent.length || exponent.length > 8) throw operation("invalid RSA public exponent");
        const pair = N.keygen("RSA", bits, exponent);
        if (!pair) throw operation("failed to generate RSA key");
        return halves(rsaInfo(name, hash, pair[0], false), usages, extractable, pair, uses[0]);
      },
      import(format, input, alg, name, extractable, usages) {
        const hash = hashOf(alg);
        const priv = format === "pkcs8" || (format === "jwk" && input.d !== undefined);
        const uses = rsaUses(name);
        allow(usages, uses[priv ? 1 : 0]);
        let der;
        if (format === "jwk") {
          checkJwk(input, { kty: "RSA", algs: [rsaAlg(name, hash)], use: name === "RSA-OAEP" ? "enc" : "sig" }, extractable, usages);
          if (input.oth !== undefined) throw data("multi-prime RSA keys are not supported");
          const names = priv ? RSA_PARTS : RSA_PARTS.slice(0, 2);
          if (priv && names.slice(3).some((k) => input[k] === undefined)) throw data("incomplete RSA private key parameters");
          const parts = names.map((k) => un64(input[k]));
          if (parts.some((p) => !p?.length)) throw data("invalid RSA parameters");
          der = N.keyFrom("RSA", priv, ...parts);
          if (!der) throw data(priv ? "inconsistent RSA private key" : "invalid RSA parameters");
        } else if (format === "spki" || format === "pkcs8") {
          const kind = N.keyForm(input, priv, "kind");
          if (!kind) throw data(priv ? "invalid RSA PrivateKeyInfo" : "invalid RSA SubjectPublicKeyInfo");
          if (kind !== "RSA") throw data(`${priv ? "PrivateKeyInfo" : "SubjectPublicKeyInfo"} algorithm is not rsaEncryption`);
          der = N.keyForm(input, priv, "der");
        } else throw unknown("unsupported import format");
        der = new Uint8Array(der);
        return newKey(priv ? "private" : "public", priv ? extractable : true, rsaInfo(name, hash, der, priv), usages, der);
      },
      export(format, key, der) {
        const priv = key.type === "private";
        if (format === "jwk") {
          const parts = N.keyParts(der, priv).map((p, i) => [RSA_PARTS[i], url64(new Uint8Array(p))]);
          return bare({ kty: "RSA", key_ops: [...key.usages], alg: rsaAlg(key.algorithm.name, key.algorithm.hash.name), ext: key.extractable, ...Object.fromEntries(parts) });
        }
        if (priv ? format === "pkcs8" : format === "spki") return der.slice().buffer;
        if (format === "spki" || format === "pkcs8") throw access(`invalid export format for RSA ${key.type} key`);
        throw unknown("invalid export format for RSA");
      },
    };

    // The keys that quantum computers do not break: a public key, and the seed the private one grows from.
    const KEM_USES = [["encapsulateKey", "encapsulateBits"], ["decapsulateKey", "decapsulateBits"]];
    const lattice = (what, seedSize, uses) => ({
      generate(_, name, extractable, usages) {
        noRandom();
        allow(usages, uses.flat());
        const pair = N.keygen(name);
        return halves(bare({ name }), usages, extractable, pair, uses[0]);
      },
      import(format, input, _, name, extractable, usages) {
        const priv = format === "raw-seed" || format === "pkcs8" || (format === "jwk" && input.priv !== undefined);
        allow(usages, uses[priv ? 1 : 0]);
        const seeded = (seed) => {
          if (seed.length !== seedSize) throw data(`${what} seed must be ${seedSize * 8} bits`);
          return N.keyFrom(name, true, seed);
        };
        let der;
        if (format === "jwk") {
          checkJwk(input, { kty: "AKP", algs: [name], use: what === "ML-DSA" ? "sig" : "enc" }, extractable, usages);
          if (input.alg !== name) throw data(`JWK "alg" must be "${name}"`);
          const pub = un64(input.pub);
          if (!pub) throw data("invalid key `pub`");
          if (priv) {
            const seed = un64(input.priv);
            if (!seed) throw data("invalid key `priv`");
            der = seeded(seed);
            if (!same(new Uint8Array(N.keyForm(der, true, "raw")), pub)) throw data("JWK `priv` and `pub` do not match");
          } else der = N.keyFrom(name, false, pub);
          if (!der) throw data(`${what} public key has the wrong length`);
        } else if (format === "raw-public") {
          der = N.keyFrom(name, false, input);
          if (!der) throw data(`${what} public key has the wrong length`);
        } else if (format === "raw-seed") der = seeded(input);
        else if (format === "spki" || format === "pkcs8") {
          const kind = N.keyForm(input, priv, "kind");
          if (!kind) throw data(`invalid ${priv ? "PrivateKeyInfo" : "SubjectPublicKeyInfo"} document`);
          if (kind !== name) throw data(`${priv ? "PrivateKeyInfo" : "SubjectPublicKeyInfo"} algorithm does not match the ${what} parameter set`);
          if (priv && !N.keyForm(input, true, "seed")) throw unknown(`${what} private keys in the expandedKey format are not supported`);
          der = N.keyForm(input, priv, "der");
        } else throw unknown(`${what} keys do not support the "raw" format`);
        return newKey(priv ? "private" : "public", priv ? extractable : true, bare({ name }), usages, new Uint8Array(der));
      },
      export(format, key, der) {
        const priv = key.type === "private";
        const { name } = key.algorithm;
        const raw = (form) => new Uint8Array(N.keyForm(der, priv, form));
        if (format === "jwk") return bare({ kty: "AKP", key_ops: [...key.usages], alg: name, ext: key.extractable, pub: url64(raw("raw")), ...(priv ? { priv: url64(raw("seed")) } : {}) });
        if (format === "raw") throw unknown(`${what} keys do not support the "raw" format`);
        if (priv && format === "raw-seed") return raw("seed").buffer;
        if (priv && format === "pkcs8") {
          // Only the seed goes out: SEQUENCE { 0, { algorithm }, OCTET STRING { [0] seed } }.
          const id = 1 + ["ML-KEM-512", "ML-KEM-768", "ML-KEM-1024"].indexOf(name) || 17 + DSA.indexOf(name);
          const oid = [0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, what === "ML-KEM" ? 4 : 3, id];
          const seed = raw("seed");
          return new Uint8Array([0x30, 20 + seed.length, 2, 1, 0, 0x30, 11, 6, 9, ...oid, 4, seed.length + 2, 0x80, seed.length, ...seed]).buffer;
        }
        if (!priv && format === "raw-public") return raw("raw").buffer;
        if (!priv && format === "spki") return der.slice().buffer;
        throw access(`invalid export format for ${what} ${key.type} key`);
      },
    });

    // MLKEM768-X25519 and its relatives: both secrets are hashed into one, so either may fall.
    const sha3 = (...parts) => N.digest("SHA3-256", join(parts));
    const dhPublic = (h, scalar) => {
      const der = h.curve === "X25519" ? N.keyFrom("X25519", true, scalar) : N.keyFrom(h.curve, true, new Uint8Array(0), scalar);
      return der && [der, new Uint8Array(N.keyForm(der, true, "raw"))];
    };
    const grow = (h, seed) => {
      const all = new Uint8Array(N.digest(`SHAKE256-${64 + h.seed}`, seed));
      const pq = N.keyFrom(h.pq, true, all.slice(0, 64));
      for (let at = 64; at + h.scalar <= all.length; at += h.scalar) {
        const dh = dhPublic(h, all.slice(at, at + h.scalar));
        if (pq && dh) return { pq, dh: dh[0], pub: join([new Uint8Array(N.keyForm(pq, true, "raw")), dh[1]]) };
      }
      throw operation("seed does not contain an elliptic curve private key");
    };
    const agree = (h, dh, element) => {
      const peer = N.keyFrom(h.curve, false, element);
      const s = peer && N.agree(dh, peer);
      if (!s) throw operation(h.curve === "X25519" ? "X25519 element is a low-order point" : "invalid elliptic curve point");
      return new Uint8Array(s);
    };
    const HYBRID_ONLY = 'hybrid KEM keys only support the "raw-public", "raw-seed", and "jwk" formats';
    const hybrid = {
      generate(_, name, extractable, usages) {
        noRandom();
        allow(usages, KEM_USES.flat());
        const seed = randomKey(32);
        return halves(bare({ name }), usages, extractable, [grow(HYBRID[name], seed).pub, seed], KEM_USES[0]);
      },
      import(format, input, _, name, extractable, usages) {
        const h = HYBRID[name];
        const priv = format === "raw-seed" || (format === "jwk" && input.priv !== undefined);
        allow(usages, KEM_USES[priv ? 1 : 0]);
        let bytes = input;
        if (format === "jwk") {
          checkJwk(input, { kty: "AKP", use: "enc" }, extractable, usages);
          if (input.alg !== name) throw data(`JWK "alg" must be "${name}"`);
          const pub = un64(input.pub);
          if (!pub) throw data("invalid key `pub`");
          bytes = priv ? un64(input.priv) : pub;
          if (!bytes) throw data("invalid key `priv`");
          if (priv && bytes.length === 32 && !same(grow(h, bytes).pub, pub)) throw data("JWK `priv` and `pub` do not match");
        } else if (format !== "raw-seed" && format !== "raw-public") throw unknown(HYBRID_ONLY);
        if (priv && bytes.length !== 32) throw data("hybrid KEM seed must be 256 bits");
        if (!priv && bytes.length !== h.pub + h.element) throw data("hybrid KEM public key has the wrong length");
        return newKey(priv ? "private" : "public", priv ? extractable : true, bare({ name }), usages, bytes.slice());
      },
      export(format, key, bytes) {
        const priv = key.type === "private";
        const { name } = key.algorithm;
        if (format === "jwk") return bare({ kty: "AKP", key_ops: [...key.usages], alg: name, ext: key.extractable, pub: url64(priv ? grow(HYBRID[name], bytes).pub : bytes), ...(priv ? { priv: url64(bytes) } : {}) });
        if (format === (priv ? "raw-seed" : "raw-public")) return bytes.slice().buffer;
        if (format === "raw-seed" || format === "raw-public") throw access(`invalid export format for hybrid KEM ${key.type} key`);
        throw unknown(HYBRID_ONLY);
      },
      encapsulate(h, pub) {
        const pq = N.keyFrom(h.pq, false, pub.subarray(0, h.pub));
        const e = pq && N.encapsulate(pq);
        if (!e) throw operation("ML-KEM encapsulation key is invalid");
        const element = pub.subarray(h.pub);
        const [mine, own] = h.curve === "X25519" ? N.keygen("X25519").toReversed() : N.keygen("EC", h.curve).toReversed();
        const ct = new Uint8Array(N.keyForm(own, false, "raw"));
        const s = agree(h, mine, element);
        return [join([new Uint8Array(e[0]), ct]).buffer, sha3(new Uint8Array(e[1]), s, ct, element, N.utf8Encode(h.label))];
      },
      decapsulate(h, seed, c) {
        if (c.length !== h.ct + h.element) throw operation("hybrid KEM ciphertext has the wrong length");
        const key = grow(h, seed);
        const ct = c.subarray(h.ct);
        return sha3(new Uint8Array(N.decapsulate(key.pq, c.subarray(0, h.ct))), agree(h, key.dh, ct), ct, key.pub.subarray(h.pub), N.utf8Encode(h.label));
      },
    };
    const mlKem = lattice("ML-KEM", 64, KEM_USES), mlDsa = lattice("ML-DSA", 32, [["verify"], ["sign"]]);
    const family = (name) => {
      if (name === "HMAC") return hmac;
      if (AES.includes(name)) return aes;
      if (name === "PBKDF2" || name === "HKDF") return password;
      if (EC.includes(name)) return ec;
      if (name === "Ed25519" || name === "X25519") return okp;
      if (RSA.includes(name)) return rsa;
      if (KEM.includes(name)) return mlKem;
      if (DSA.includes(name)) return mlDsa;
      return hybrid;
    };

    // -- Operations --
    const use = (key, usage) => {
      if (!key.usages.includes(usage)) throw access(`CryptoKey does not have "${usage}" usage`);
    };
    const fits = (key, name, type) => {
      if (key.algorithm.name !== name || (type && key.type !== type)) throw access("invalid algorithm for key");
    };
    const derived = (secret, length) => {
      if (length === null) return secret;
      if (length % 8) throw operation("length must be a multiple of 8");
      const bits = secret.byteLength * 8;
      if (length > bits) throw operation(`requested length ${length} exceeds shared secret length ${bits}`);
      return secret.slice(0, length / 8);
    };
    const DERIVE = ["PBKDF2", "HKDF", "ECDH", "X25519"];
    const readDerive = (alg) => {
      const name = nameOf(alg, DERIVE);
      if (name === "PBKDF2") return { name, hash: hashOf(alg), salt: buffer(alg, "salt"), rounds: count(alg, "iterations") };
      if (name === "HKDF") return { name, hash: hashOf(alg), salt: buffer(alg, "salt"), info: buffer(alg, "info") };
      materialOf(alg.public);
      return { name, peer: alg.public };
    };
    const derive = (p, key, length) => {
      const k = materialOf(key);
      if (p.name === "PBKDF2" || p.name === "HKDF") {
        if (p.rounds === 0) throw operation("iterations cannot be zero");
        if (length === null) throw operation("length cannot be null");
        if (length % 8) throw operation("length must be a multiple of 8");
        if (p.name === "HKDF" && length > 255 * Number(p.hash === "SHA-1" ? 160 : p.hash.slice(4))) throw operation("requested length exceeds the maximum for HKDF");
        if (length > 8 * 1024 * 1024) throw operation(`cannot generate more than ${8 * 1024 * 1024} bits`);
        if (p.rounds > 2147483647) throw operation("too many iterations");
        return N.kdf(p.name, p.hash, k, p.salt, p.info ?? new Uint8Array(0), p.rounds ?? 0, length / 8);
      }
      const what = p.name === "ECDH" ? "an EC" : "an X25519";
      if (p.peer.type !== "public" || !(p.name === "ECDH" ? p.peer.algorithm.namedCurve : p.peer.algorithm.name === "X25519")) throw access(`Public key must be ${what} public key`);
      if (p.peer.algorithm.name !== p.name) throw access("Public key algorithm must be ECDH");
      const s = N.agree(k, materialOf(p.peer));
      if (!s) throw operation(`${p.name} key derivation failed`);
      return derived(s, length);
    };
    const keyLength = (alg) => {
      const name = nameOf(alg, ["HMAC", ...AES, "AES-KW", "HKDF", "PBKDF2"]);
      if (name === "AES-KW") unsupported("crypto.subtle.deriveKey for AES-KW");
      if (name === "HMAC") return alg.length === undefined ? BLOCK[hashOf(alg)] : count(alg, "length");
      if (!AES.includes(name)) return null;
      const n = count(alg, "length");
      if (![128, 192, 256].includes(n)) throw operation("AES key length must be 128, 192, or 256 bits");
      return n;
    };
    const cipher = (encrypt, alg, key, input) => {
      const name = nameOf(alg, [...AES, "RSA-OAEP"]);
      let p;
      if (name === "RSA-OAEP") p = { label: optional(alg, "label") ?? new Uint8Array(0) };
      else if (name === "AES-GCM") p = { iv: buffer(alg, "iv"), aad: optional(alg, "additionalData") ?? new Uint8Array(0), tag: alg.tagLength === undefined ? 128 : count(alg, "tagLength") };
      else if (name === "AES-CBC") p = { iv: buffer(alg, "iv") };
      else p = { iv: buffer(alg, "counter"), bits: count(alg, "length") };
      const k = materialOf(key);
      const bytes = bytesOf(input);
      use(key, encrypt ? "encrypt" : "decrypt");
      fits(key, name, name === "RSA-OAEP" ? (encrypt ? "public" : "private") : null);
      if (name === "RSA-OAEP") {
        if (encrypt) noRandom();
        const out = N.rsaCrypt(encrypt, k, key.algorithm.hash.name, p.label, bytes);
        if (!out) throw operation(`OAEP ${encrypt ? "encryption" : "decryption"} failed`);
        return out;
      }
      if (name === "AES-GCM") {
        const TAGS = [32, 64, 96, 104, 112, 120, 128];
        if (!TAGS.includes(p.tag)) throw operation(`tagLength must be one of [${TAGS.join(", ")}] bits`);
        if (!p.iv.length) throw operation("invalid AES-GCM IV length");
        if (!encrypt && bytes.length < p.tag / 8) throw operation("The provided data is too small.");
        const out = N.aes("GCM", encrypt, k, p.iv, bytes, p.aad, p.tag / 8);
        if (!out) throw operation("Decryption failed");
        return out;
      }
      if (name === "AES-CBC") {
        if (p.iv.length !== 16) throw operation("iv must be 16 bytes");
        const out = N.aes("CBC", encrypt, k, p.iv, bytes);
        if (!out) throw operation("invalid ciphertext");
        return out;
      }
      if (p.iv.length !== 16) throw operation("counter must be 16 bytes");
      if (p.bits < 1 || p.bits > 128) throw operation("invalid counter length");
      const blocks = Math.ceil(bytes.length / 16);
      if (p.bits < 32 && blocks > 2 ** p.bits) throw operation("too much data for counter length");
      return counter(k, p.iv, p.bits, bytes, blocks);
    };
    // OpenSSL counts in all 128 bits, WebCrypto only in the last `bits`: where those run over, the
    // work is done in two pieces.
    const counter = (k, iv, bits, bytes, blocks) => {
      const mask = (1n << BigInt(bits)) - 1n;
      const start = BigInt("0x" + Array.from(iv, (b) => b.toString(16).padStart(2, "0")).join(""));
      const until = Number(mask + 1n - (start & mask) > BigInt(blocks) ? BigInt(blocks) : mask + 1n - (start & mask));
      const first = N.aes("CTR", true, k, iv, bytes.subarray(0, until * 16));
      if (until >= blocks) return first;
      const wrapped = (start & ~mask).toString(16).padStart(32, "0");
      const again = new Uint8Array(wrapped.match(/../g).map((x) => parseInt(x, 16)));
      return join([new Uint8Array(first), new Uint8Array(N.aes("CTR", true, k, again, bytes.subarray(until * 16)))]).buffer;
    };
    const SIGN = ["HMAC", "ECDSA", "Ed25519", "RSASSA-PKCS1-v1_5", "RSA-PSS", ...DSA];
    const readSign = (alg) => {
      // Any other name is no algorithm of the key, whatever it is.
      const name = typeof alg === "string" && !NAMES.some((x) => x.toLowerCase() === alg.toLowerCase()) ? null : nameOf(alg, SIGN);
      const p = { name, hash: "", salt: -1, context: null };
      if (name === "ECDSA") p.hash = hashOf(alg);
      if (name === "RSA-PSS") p.salt = count(alg, "saltLength");
      if (DSA.includes(name) && typeof alg === "object") {
        p.context = optional(alg, "context");
        if (p.context?.length > 255) throw operation("ML-DSA context must be at most 255 bytes");
      }
      return p;
    };
    const signature = (p, key) => (RSA.includes(p.name) ? key.algorithm.hash.name : p.hash);
    const encapsulate = (alg, key) => {
      const name = nameOf(alg, PAIRS);
      const k = materialOf(key);
      return () => {
        fits(key, name, "public");
        noRandom();
        if (HYBRID[name]) return hybrid.encapsulate(HYBRID[name], k);
        const e = N.encapsulate(k);
        if (!e) throw operation("ML-KEM encapsulation key is invalid");
        return e;
      };
    };
    const decapsulate = (alg, key, c) => {
      const name = nameOf(alg, PAIRS);
      const k = materialOf(key);
      const bytes = bytesOf(c);
      return () => {
        fits(key, name, "private");
        if (HYBRID[name]) return hybrid.decapsulate(HYBRID[name], k, bytes);
        if (bytes.length !== { "ML-KEM-512": 768, "ML-KEM-768": 1088, "ML-KEM-1024": 1568 }[name]) throw operation("ML-KEM ciphertext has the wrong length");
        return N.decapsulate(k, bytes);
      };
    };
    const IMPORTABLE = NAMES.filter((n) => !HASHES.includes(n));
    const importKey = (format, input, alg, extractable, usages) => {
      const name = nameOf(alg, IMPORTABLE);
      if (name === "AES-KW") unsupported("crypto.subtle.importKey for AES-KW");
      oneOf(format, FORMATS);
      const raw = isBytes(input);
      if (!raw && (typeof input !== "object" || input === null)) throw wrongType("object", input);
      usages = usagesOf(usages);
      if ((format === "jwk") === raw) throw new TypeError(`wrong keyData for format ${format[0].toUpperCase()}${format.slice(1).replace("-public", "Public").replace("-seed", "Seed")}`);
      return useful(family(name).import(format, raw ? view(input) : input, alg, name, !!extractable, usages));
    };

    const OURS = Symbol("ours");
    class SubtleCrypto {
      constructor(key) {
        if (key !== OURS) fatal("Illegal constructor: SubtleCrypto");
      }
      async digest(alg, input) {
        need(2, arguments.length, "digest", "SubtleCrypto");
        return N.digest(nameOf(alg, HASHES), bytesOf(input));
      }
      async encrypt(alg, key, input) {
        need(3, arguments.length, "encrypt", "SubtleCrypto");
        return cipher(true, alg, key, input);
      }
      async decrypt(alg, key, input) {
        need(3, arguments.length, "decrypt", "SubtleCrypto");
        return cipher(false, alg, key, input);
      }
      async sign(alg, key, input) {
        need(3, arguments.length, "sign", "SubtleCrypto");
        const p = readSign(alg), k = materialOf(key), bytes = bytesOf(input);
        use(key, "sign");
        fits(key, p.name, null);
        if (p.name === "HMAC") return N.hmac(key.algorithm.hash.name, k, bytes);
        if (p.name !== "Ed25519" && p.name !== "RSASSA-PKCS1-v1_5") noRandom();
        const out = N.sign(k, signature(p, key), p.salt, p.context, bytes);
        if (!out) throw operation(p.name === "ECDSA" ? "ECDSA signing failed" : "RSA signing failed");
        return out;
      }
      async verify(alg, key, given, input) {
        need(4, arguments.length, "verify", "SubtleCrypto");
        const p = readSign(alg), k = materialOf(key), s = bytesOf(given), bytes = bytesOf(input);
        use(key, "verify");
        fits(key, p.name, null);
        if (p.name === "HMAC") {
          const mine = new Uint8Array(N.hmac(key.algorithm.hash.name, k, bytes));
          let wrong = mine.length ^ s.length;
          for (let i = 0; i < mine.length; i++) wrong |= mine[i] ^ s[i];
          return wrong === 0;
        }
        return N.verify(k, signature(p, key), p.salt, p.context, s, bytes);
      }
      async deriveBits(alg, key, length) {
        need(3, arguments.length, "deriveBits", "SubtleCrypto");
        const p = readDerive(alg);
        materialOf(key);
        fits(key, p.name, null);
        use(key, "deriveBits");
        return derive(p, key, length === null || length === undefined ? null : Number(length));
      }
      async deriveKey(alg, key, type, extractable, usages) {
        need(5, arguments.length, "deriveKey", "SubtleCrypto");
        const p = readDerive(alg);
        materialOf(key);
        const length = keyLength(type);
        fits(key, p.name, null);
        use(key, "deriveKey");
        return importKey("raw", derive(p, key, length), type, extractable, usages);
      }
      async generateKey(alg, extractable, usages) {
        need(3, arguments.length, "generateKey", "SubtleCrypto");
        const name = nameOf(alg, IMPORTABLE.filter((n) => n !== "PBKDF2" && n !== "HKDF"));
        if (name === "AES-KW") unsupported("crypto.subtle.generateKey for AES-KW");
        return useful(family(name).generate(alg, name, !!extractable, usagesOf(usages)));
      }
      async importKey(format, input, alg, extractable, usages) {
        need(5, arguments.length, "importKey", "SubtleCrypto");
        return importKey(format, input, alg, extractable, usages);
      }
      async exportKey(format, key) {
        need(2, arguments.length, "exportKey", "SubtleCrypto");
        oneOf(format, FORMATS);
        const k = materialOf(key);
        const { name } = key.algorithm;
        if (name === "PBKDF2" || name === "HKDF") throw unknown(`${name} keys are not exportable`);
        if (!key.extractable) throw access("key is not extractable");
        return family(name).export(format, key, k);
      }
      async encapsulateBits(alg, key) {
        need(2, arguments.length, "encapsulateBits", "SubtleCrypto");
        const run = encapsulate(alg, key);
        use(key, "encapsulateBits");
        const [ciphertext, sharedKey] = run();
        return { sharedKey, ciphertext };
      }
      async encapsulateKey(alg, key, type, extractable, usages) {
        need(5, arguments.length, "encapsulateKey", "SubtleCrypto");
        const run = encapsulate(alg, key);
        use(key, "encapsulateKey");
        const [ciphertext, bits] = run();
        return { sharedKey: importKey("raw", bits, type, extractable, usages), ciphertext };
      }
      async decapsulateBits(alg, key, c) {
        need(3, arguments.length, "decapsulateBits", "SubtleCrypto");
        const run = decapsulate(alg, key, c);
        use(key, "decapsulateBits");
        return run();
      }
      async decapsulateKey(alg, key, c, type, extractable, usages) {
        need(6, arguments.length, "decapsulateKey", "SubtleCrypto");
        const run = decapsulate(alg, key, c);
        use(key, "decapsulateKey");
        return importKey("raw", run(), type, extractable, usages);
      }
      wrapKey() { return unsupported("wrapKey for SubtleCrypto"); }
      unwrapKey() { return unsupported("unwrapKey for SubtleCrypto"); }
      inspect() { return "SubtleCrypto {}"; }
    }
    tag(SubtleCrypto);
    const subtle = new SubtleCrypto(OURS);
    class Crypto {
      constructor(key) {
        if (key !== OURS) fatal("Illegal constructor: Crypto");
      }
      get subtle() { return subtle; }
      getRandomValues(into) {
        need(1, arguments.length, "getRandomValues", "Crypto");
        const kind = ArrayBuffer.isView(into) ? into[Symbol.toStringTag] : undefined;
        if (!/^(Big)?(Int|Uint)\d+(Clamped)?Array$/.test(kind ?? "")) throw new L.DOMException("The provided ArrayBufferView is not an integer array type", "TypeMismatchError");
        if (into.byteLength > 65536) throw new QuotaExceededError(`Byte length (${into.byteLength}) exceeds the number of bytes of entropy available via this API (65536)`);
        N.random(into);
        return into;
      }
      randomUUID() {
        const b = new Uint8Array(16);
        N.random(b);
        b[6] = (b[6] & 15) | 64;
        b[8] = (b[8] & 63) | 128;
        const s = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
        return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
      }
      inspect() { return "Crypto {}"; }
    }
    tag(Crypto);
    return { Crypto, SubtleCrypto, CryptoKey, crypto: new Crypto(OURS) };
  });

  // ---- Performance -------------------------------------------------------------------------------
  provide(["Performance", "PerformanceEntry", "PerformanceMark", "PerformanceMeasure", "performance"], () => {
    let entries = [];
    class PerformanceEntry {
      #s;
      constructor(name, entryType, startTime, duration, detail) { this.#s = { name, entryType, startTime, duration, detail }; }
      get name() { return this.#s.name; }
      get entryType() { return this.#s.entryType; }
      get startTime() { return this.#s.startTime; }
      get duration() { return this.#s.duration; }
      toJSON() { return { name: this.name, entryType: this.entryType, startTime: this.startTime, duration: this.duration }; }
      static detail(e) { return e.#s.detail; }
    }
    const { detail } = PerformanceEntry;
    delete PerformanceEntry.detail;
    class PerformanceMark extends PerformanceEntry {
      constructor(name, options = {}) { super(String(name), "mark", options?.startTime ?? performance.now(), 0, options?.detail ?? null); }
      get detail() { return detail(this); }
    }
    class PerformanceMeasure extends PerformanceEntry {
      get detail() { return detail(this); }
    }
    const moment = (at, otherwise) => {
      if (at === undefined) return otherwise;
      if (typeof at === "number") return at;
      const mark = entries.findLast((e) => e.entryType === "mark" && e.name === String(at));
      if (!mark) throw new L.DOMException(`Cannot find mark: "${at}"`, "SyntaxError");
      return mark.startTime;
    };
    const drop = (type, name) => {
      entries = entries.filter((e) => e.entryType !== type || (name !== undefined && e.name !== String(name)));
    };
    class Performance extends EventTarget {
      now() { return Math.round(uptime() * 10) / 10; }
      get timeOrigin() { return began; }
      mark(name, options) {
        const m = new PerformanceMark(name, options);
        entries.push(m);
        return m;
      }
      measure(name, from, to) {
        const o = typeof from === "object" && from !== null ? from : { start: from, end: to };
        let end = o.end !== undefined || o.start === undefined || o.duration === undefined ? moment(o.end, this.now()) : moment(o.start) + o.duration;
        const start = o.start === undefined && o.duration !== undefined ? end - o.duration : moment(o.start, 0);
        const m = new PerformanceMeasure(String(name), "measure", start, end - start, o.detail ?? null);
        entries.push(m);
        return m;
      }
      getEntries() { return [...entries]; }
      getEntriesByName(name, type) { return entries.filter((e) => e.name === name && (type === undefined || e.entryType === type)); }
      getEntriesByType(type) { return entries.filter((e) => e.entryType === type); }
      clearMarks(name) { drop("mark", name); }
      clearMeasures(name) { drop("measure", name); }
      clearResourceTimings() {}
      setResourceTimingBufferSize() {}
      get eventCounts() { return unsupported("get eventCounts for Performance"); }
      get navigation() { return unsupported("get navigation for Performance"); }
      get timing() { return unsupported("get timing for Performance"); }
      toJSON() { return { timeOrigin: this.timeOrigin }; }
    }
    for (const C of [Performance, PerformanceEntry, PerformanceMark, PerformanceMeasure]) tag(C);
    const performance = new Performance();
    return { Performance, PerformanceEntry, PerformanceMark, PerformanceMeasure, performance };
  });

  // ---- Async context -----------------------------------------------------------------------------
  // The context is an immutable map from storages to what they hold.
  provide(["AsyncLocalStorage", "AsyncResource"], () => {
    const within = (context, f, self, args) => {
      const before = N.getContext();
      N.setContext(context);
      try {
        return f.apply(self, args);
      } finally {
        N.setContext(before);
      }
    };
    const plus = (storage, value) => new Map(N.getContext()).set(storage, value);
    class AsyncLocalStorage {
      static bind(f) { return AsyncResource.bind(f); }
      static snapshot() {
        const context = N.getContext();
        return (f, ...args) => within(context, f, undefined, args);
      }
      run(store, f, ...args) { return within(plus(this, store), f, undefined, args); }
      exit(f, ...args) { return this.run(undefined, f, ...args); }
      getStore() { return N.getContext()?.get(this); }
      enterWith(store) { N.setContext(plus(this, store)); }
      disable() { N.setContext(plus(this, undefined)); }
    }
    class AsyncResource {
      #context = N.getContext();
      constructor(type) { this.type = type; }
      runInAsyncScope(f, self, ...args) { return within(this.#context, f, self, args); }
      bind(f, self) {
        const resource = this;
        return function (...args) { return resource.runInAsyncScope(f, self === undefined ? this : self, ...args); };
      }
      static bind(f, type, self) { return new AsyncResource(type ?? (f.name || "bound-anonymous-fn")).bind(f, self); }
    }
    return { AsyncLocalStorage, AsyncResource };
  });

  // ---- Temporal ----------------------------------------------------------------------------------
  // Not every build of V8 has it. The substitute is big, so it waits for somebody to ask.
  if (!hasOwn(G, "Temporal")) {
    provide(["Temporal"], () => {
      delete Date.prototype.toTemporalInstant;
      // It looks for a real one first, which must not lead back here.
      define(G, "Temporal", undefined);
      N.temporal();
      return { Temporal: G.Temporal };
    });
    defineProperty(Date.prototype, "toTemporalInstant", { get: () => (void L.Temporal, Date.prototype.toTemporalInstant), set: (v) => define(Date.prototype, "toTemporalInstant", v), configurable: true });
  }

  const structuredClone = {
    structuredClone(value, options) {
      if (options?.transfer?.length) throw new L.DOMException("structuredClone with transfer not supported", "DataCloneError");
      return N.clone(value);
    },
  }.structuredClone;

  // ---- Calls to the server -----------------------------------------------------------------------
  // What waits for an answer: { op, resolve, reject }
  const calls = new Map();
  let callId = 0;
  const opName = (op) => String(op).replace("1.0/", "").replace("actions/", "").replace("shallowMerge", "patch").replace("queryPage", "paginate");
  const sys = (op, args) =>
    new Promise((resolve, reject) => {
      const id = ++callId;
      calls.set(id, { op, args, resolve, reject });
      post({ t: "sys", id, op, args, vars: askedFor() });
    });
  // The same for files, whose bytes do not go through JSON. The answer is [json, bytes].
  const sysWithBytes = (op, args, bytes) =>
    new Promise((resolve, reject) => {
      const id = ++callId;
      calls.set(id, { op, resolve, reject, withBytes: true });
      N.post(stringify({ t: "sys", id, op, args: stringify(args) }), bytes);
    });
  const fileOps = {
    async "storage/storeBlob"({ blob, options }) {
      if (!(blob instanceof L.Blob)) throw new Error("store() expects a Blob. If you are trying to store a Request, `await request.blob()` will give you the correct input.");
      const [id] = await sysWithBytes("storage/storeBlob", { type: blob.type, sha256: options?.sha256 }, L.$bodies.blobBytes(blob));
      return parse(id);
    },
    async "storage/getBlob"({ storageId }) {
      if (typeof storageId !== "string") throw new Error(`storage.get requires a string storageId but received ${stringify(storageId)}`);
      const [about, bytes] = await sysWithBytes("storage/getBlob", { id: storageId }, new Uint8Array(0));
      const file = parse(about);
      return file && new L.Blob([bytes ?? ""], { type: file.type ?? "" });
    },
  };
  // Convex's client code lists the fields of every object it is given with `Object.entries`. V8 does that several times
  // faster for objects of a shape whose fields somebody has listed with `Object.keys` before, and never does so by itself.
  // So for a query that brings many documents a few of them are gone through here, unseen: the 8th, the 16th, the 32nd...
  const { keys } = Object, { isArray } = Array;
  const listFields = (v) => {
    if (v === null || typeof v !== "object") return;
    if (isArray(v)) for (let i = 0; i < v.length; i++) listFields(v[i]);
    else for (let i = 0, all = keys(v); i < all.length; i++) listFields(v[all[i]]);
  };
  const taken = new Map();
  const tookDocument = (query, json) => {
    const n = (taken.get(query) ?? 0) + 1;
    taken.set(query, n);
    if (n >= 8 && (n & (n - 1)) === 0) listFields(parse(json));
  };
  const answered = (id, text, bytes) => {
    if (id === 0) {
      newTables = parse(text).tables;
      return;
    }
    const { message: why, data: more } = text[0] === "-" ? parse(text.slice(1)) : {};
    if (open.has(id)) {
      // The query could not be opened: `queryStream` failed, though nobody knew yet.
      broken.set(why, open.get(id).stack);
      return;
    }
    const c = calls.get(id);
    if (!c) return;
    calls.delete(id);
    if (text[0] === "+" && c.op === "1.0/queryStreamNext") tookDocument(c.args, text.slice(1));
    if (text[0] === "+") return c.resolve(c.withBytes ? [text.slice(1), bytes] : text.slice(1));
    const e = new Error(why);
    if (more !== undefined) e.data = more;
    c.reject(e);
  };

  const open = new Map();
  let newTables = {};
  const wrongJson = (kind) => {
    throw new Error(`Received invalid json: ${kind}`);
  };
  const readArgs = (text) => {
    try {
      return parse(text);
    } catch {}
    text = String(text);
    const last = text.split("\n");
    const end = `line ${last.length} column ${last.at(-1).length}`;
    if (!text.trim()) wrongJson(`EOF while parsing a value at ${end}`);
    if (/^\s*\{\s*[^\s"}]/.test(text)) wrongJson(`key must be a string at line 1 column ${/^\s*\{\s*/.exec(text)[0].length + 1}`);
    const word = /^[ \t\r]*([tfn])/.exec(text);
    if (word) {
      const want = { t: "true", f: "false", n: "null" }[word[1]], from = word[0].length - 1;
      for (let i = 1; i < want.length; i++) if (from + i < text.length && text[from + i] !== want[i]) wrongJson(`expected ident at line 1 column ${from + i + 1}`);
      if (text.length < from + want.length) wrongJson(`EOF while parsing a value at ${end}`);
      wrongJson(`trailing characters at line 1 column ${from + want.length + 1}`);
    }
    wrongJson(/^\s*[[{"\dtfn-]/.test(text) ? `EOF while parsing an object at ${end}` : "expected value at line 1 column 1");
  };
  const identifierError = (s) => {
    if (!s) return "Identifier cannot be empty";
    const size = N.utf8Encode(s).length;
    if (size > 64) return `Identifier is too long (${size} > maximum 64)`;
    const [first, ...rest] = s;
    if (!/[A-Za-z_]/.test(first)) return `Invalid first character '${first}' in ${s}: Identifiers must start with an alphabetic character or underscore`;
    const bad = rest.find((c) => !/[A-Za-z0-9_]/.test(c));
    if (bad) return `Identifier ${s} has invalid character '${bad}': Identifiers can only contain alphanumeric characters or underscores`;
    return /^_+$/.test(s) ? `Identifier ${s} cannot have exclusively underscores` : null;
  };
  // The table number inside a document ID, or null if it is not one. See src/id.blood.
  const tableNumber = (id) => {
    if (id.length < 31 || id.length > 37) return null;
    const bytes = [];
    let acc = 0, bits = 0;
    for (const c of id) {
      const d = "0123456789abcdefghjkmnpqrstvwxyz".indexOf(c);
      if (d < 0) return null;
      acc = ((acc << 5) | d) & 0xfff;
      bits += 5;
      if (bits >= 8) bytes.push((acc >> (bits -= 8)) & 255);
    }
    if (acc & ((1 << bits) - 1)) return null;
    let number = 0, at = 0;
    do number += (bytes[at] & 127) * 2 ** (7 * at);
    while (bytes[at++] > 127 && at < 5);
    if (bytes.length !== at + 18 || Math.ceil((bytes.length * 8) / 5) !== id.length) return null;
    let a = 0, b = 0;
    for (const x of bytes.slice(0, -2)) b = (b + (a = (a + x) & 255)) & 255;
    return bytes[at + 16] === a && bytes[at + 17] === b ? number : null;
  };
  const textField = (a, k, op) => {
    if (!(k in a)) throw new Error(`Invalid arguments for \`${op}\`: missing field \`${k}\``);
    const v = a[k];
    if (typeof v === "string") return v;
    const kind = Number.isInteger(v) ? `integer \`${v}\`` : v === null ? "null" : Array.isArray(v) ? "sequence" : typeof v === "object" ? "map" : typeof v === "number" ? `floating point \`${v}\`` : `boolean \`${v}\``;
    throw new Error(`Invalid arguments for \`${op}\`: invalid type: ${kind}, expected a string`);
  };
  const OPERATIONS = new Set(["Deploy", "ViewEnvironmentVariables", "WriteEnvironmentVariables", "PauseDeployment", "UnpauseDeployment", "ViewLogs", "ViewMetrics", "ViewIntegrations", "WriteIntegrations", "ViewData", "WriteData", "ViewBackups", "CreateBackups", "DownloadBackups", "DeleteBackups", "ImportBackups", "ActAsUser", "RunInternalQueries", "RunInternalMutations", "RunInternalActions", "RunTestQuery", "ViewAuditLog", "ViewUsageLimits", "WriteUsageLimits", "ViewUsage", "UseAiGateway", "ConfigurePeriodicBackups", "DisablePeriodicBackups", "CreateIntegrationIdentityToken"]);
  const syncOps = {
    "1.0/getSnapshotTs": () => ({ $integer: init.snapshot }),
    "1.0/requireOperation": (a) => {
      if (Array.isArray(a)) throw new Error("Invalid arguments for `requireOperation`: invalid length 0, expected struct RequireOperationArgs with 1 element");
      const operation = textField(a, "operation", "requireOperation");
      if (!OPERATIONS.has(operation)) throw new Error(`Invalid arguments for \`requireOperation\`: Unknown deployment operation: ${JSON.stringify(operation)}`);
      post({ t: "identity" });
      if (!init.admin) throw new Error("The provided deploy key was invalid for this deployment. Double check that the environment this key was generated for matches the desired deployment.");
      return {};
    },
    // The server says what is wrong with the query when its first row is asked for.
    "1.0/queryStream": (a, text) => {
      const queryId = ++callId;
      open.set(queryId, new Error());
      post({ t: "stream", id: queryId, args: text, vars: askedFor() });
      return { queryId };
    },
    "1.0/queryCleanup": (a) => {
      if (!("queryId" in a)) throw new Error("Invalid arguments for `queryCleanup`: missing field `queryId`");
      const was = open.delete(a.queryId);
      if (was) post({ t: "cleanup", id: a.queryId });
      return was;
    },
    "1.0/db/normalizeId": (a) => {
      const table = textField(a, "table", "db.normalizeId"), id = textField(a, "idString", "db.normalizeId");
      const bad = identifierError(table);
      if (bad) throw new Error(`Invalid argument \`table\` for \`db.normalizeId\`: ${bad}`);
      const number = hasOwn(newTables, table) ? newTables[table] : init.tables && hasOwn(init.tables, table) ? init.tables[table] : null;
      return { id: number !== null && tableNumber(id) === number ? id : null };
    },
  };
  const Convex = {
    syscall(op, args) {
      const a = readArgs(args);
      const f = pure() && hasOwn(syncOps, op) ? syncOps[op] : null;
      if (!f) throw new Error(`Unknown operation ${op}`);
      if (importing) throw new Error("Can't use database at import time");
      return stringify(f(a, args));
    },
    asyncSyscall(op, args) {
      readArgs(args);
      if (importing) throw new Error(pure() ? "Can't use database at import time" : `Syscall ${op} unsupported at import time`);
      if (pure()) return sys(op, args);
      return (async () => {
        await turn();
        try {
          return await sys(op, args);
        } finally {
          leave();
        }
      })();
    },
    jsSyscall(op, args) {
      if (op === "requestFromConvexJson") return requestFrom(args.convexJson);
      if (op === "convexJsonFromResponse") {
        if (!L.$bodies.responseState(args.response)) throw new Error("HTTP actions must return a Response");
        response = args.response;
        return {};
      }
      const f = pure() || !hasOwn(fileOps, op) ? null : fileOps[op];
      if (!f) return fatal(`Unknown JS syscall: ${op}`);
      if (importing) throw new Error(`Syscall ${op} unsupported at import time`);
      return (async () => {
        await turn();
        try {
          return await f(args);
        } finally {
          leave();
        }
      })();
    },
  };

  // ---- Answering an HTTP request -----------------------------------------------------------------
  // The request's body arrives when it is asked for.
  let arrived = null;
  const requestFrom = ({ url, method, headers, body }) => {
    const { requestState } = L.$bodies;
    const r = new L.Request(url, { method, headers });
    if (body) {
      requestState(r).body = {
        bytes: null, used: false,
        stream: new L.ReadableStream({
          type: "bytes",
          async pull(c) {
            const got = await new Promise((resolve) => {
              arrived = resolve;
              post({ t: "more" });
            });
            if (got) c.enqueue(new Uint8Array(got));
            else {
              c.close();
              c.byobRequest?.respond(0);
            }
          },
        }),
      };
    }
    return r;
  };
  const MAX_AHEAD = 1 << 20;
  let ahead = 0;
  let caughtUp = null;
  const part = async (bytes) => {
    if (!bytes.length) return;
    N.post('{"t":"part"}', bytes);
    ahead += bytes.length;
    if (ahead < MAX_AHEAD) return;
    post({ t: "full" });
    await new Promise((resolve) => (caughtUp = resolve));
    ahead = 0;
  };
  const respond = async () => {
    const { headersOf, responseState } = L.$bodies;
    const { status, headers, body } = responseState(response);
    const list = headersOf(headers);
    if (body.used) throw new TypeError("Body has already been used");
    const { bytes, stream } = body;
    post({ t: "head", status, headers: list, size: stream || !bytes ? null : bytes.length });
    if (stream) {
      const reader = stream.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!isBytes(value)) throw new Error(`serde_v8 error: invalid type; expected: buffer, got: ${value === null ? "null" : typeof value}`);
        await part(view(value));
      }
    } else if (bytes) for (let at = 0; at < bytes.length; at += MAX_AHEAD) await part(bytes.subarray(at, at + MAX_AHEAD));
    post({ t: "end" });
    return "null";
  };

  // ---- Globals -----------------------------------------------------------------------------------
  // In the order in which the official runtime lists them. Its own come after the language's.
  const eager = {
    Convex, Date, process, self: G, WeakRef: G.WeakRef, FinalizationRegistry: G.FinalizationRegistry, console, EventTarget, structuredClone,
    setTimeout: setTimer("setTimeout", false), setInterval: setTimer("setInterval", true), clearTimeout: clearTimer("clearTimeout"), clearInterval: clearTimer("clearInterval"),
    atob, btoa, fetch,
  };
  const VISIBLE = new Set(
    ("AbortController AbortSignal Blob Convex CryptoKey Date Event EventTarget File FormData Headers Request Response TextDecoder TextDecoderStream TextEncoder TextEncoderStream URL URLSearchParams " +
      "atob btoa clearInterval clearTimeout crypto fetch performance process self setInterval setTimeout structuredClone").split(" "),
  );
  const ORDER =
    "Convex CryptoKey ReadableStream ReadableStreamDefaultController ReadableByteStreamController ReadableStreamBYOBRequest ReadableStreamDefaultReader ReadableStreamBYOBReader WritableStream " +
    "WritableStreamDefaultController WritableStreamDefaultWriter ByteLengthQueuingStrategy CountQueuingStrategy TransformStream TransformStreamDefaultController Date process self WeakRef " +
    "FinalizationRegistry URL URLSearchParams Crypto SubtleCrypto crypto DOMException QuotaExceededError console Event EventTarget structuredClone setTimeout setInterval clearTimeout clearInterval " +
    "AbortController AbortSignal AsyncLocalStorage AsyncResource atob btoa TextEncoder TextDecoder TextDecoderStream TextEncoderStream Blob File Headers FormData Request Response fetch Performance " +
    "PerformanceEntry PerformanceMark PerformanceMeasure performance Temporal SuppressedError DisposableStack AsyncDisposableStack Float16Array SharedArrayBuffer WebAssembly";
  for (const k of ORDER.split(" ")) {
    const enumerable = VISIBLE.has(k);
    let d;
    if (hasOwn(eager, k)) d = { value: eager[k], writable: true };
    else if (hasOwn(L, k)) {
      d = {
        get() {
          const v = L[k];
          define(G, k, v, enumerable);
          return v;
        },
        set(v) { define(G, k, v, enumerable); },
      };
    } else d = Object.getOwnPropertyDescriptor(G, k);
    if (!d) continue;
    delete G[k];
    defineProperty(G, k, { ...d, configurable: true, enumerable });
  }
  delete G.Atomics;
  for (const k of ["input", "$_", "lastMatch", "$&", "lastParen", "$+", "leftContext", "$`", "rightContext", "$'", "$1", "$2", "$3", "$4", "$5", "$6", "$7", "$8", "$9"]) delete RegExp[k];
  Object.setPrototypeOf(G, Window.prototype);

  // ---- Running -----------------------------------------------------------------------------------
  const settle = (result) => {
    if (finished) return;
    finished = true;
    if (!pure()) {
      const names = [...Array.from(calls.values(), (c) => opName(c.op)), ...Array.from(fetches.values(), () => "fetch")];
      if (names.length)
        log("WARN", [`${names.length} unawaited operation${names.length > 1 ? "s" : ""}: [${[...new Set(names)].sort().join(", ")}]. Async operations should be awaited or they might not run. See https://docs.convex.dev/functions/actions#dangling-promises for more information.`]);
    }
    post({ t: "done", time: N.looked(), vars: askedFor(), ...result });
  };
  const failed = (e) => settle({ err: describe(e) });
  const invoke = {
    query: (m) => m[init.name].invokeQuery(init.args),
    mutation: (m) => m[init.name].invokeMutation(init.args),
    action: (m) => m[init.name].invokeAction(init.requestId, init.args),
    http: async (m) => {
      await m.default.runRequest(stringify(init.request), init.route);
      return respond();
    },
    // Ours: looks at code that is being pushed, before there is a database.
    analyze: (m) => m[init.name].invokeAction("", init.args),
  };
  // V8 adds this one only when a context comes to life, after all the others and so in its place.
  const tidyWebAssembly = () => {
    defineProperty(G, "WebAssembly", { enumerable: false });
    for (const k of ["SuspendError", "Suspending", "promising"]) delete WebAssembly[k];
  };
  // What the app does once its modules are there.
  const go = (module) => {
    N.clock(pure() ? init.now : null);
    N.seed(pure() ? init.seed : "");
    left = 0;
    N.mayImport(!pure());
    began = now();
    N.looked();
    Promise.resolve(invoke[init.kind](module)).then((ok) => settle({ ok: String(ok) }), failed);
  };
  // The variables that the modules have asked for while they were loaded. Later runs depend on them too.
  let loadedWith = [];
  // Every import of a module sees the same clock and the same randomness: those of its push.
  const load = () => {
    N.clock(init.pushed);
    N.seed(init.bundle);
    began = now();
    importing = true;
    const module = N.load(init.path);
    importing = false;
    loadedWith = [...asked];
    return module;
  };
  const start = (kind, id, text) => {
    tidyWebAssembly();
    init = parse(text);
    vars = init.env ?? {};
    N.setContext(undefined);
    try {
      if (init.kind !== "analyze") return go(load());
      N.mayImport(true);
      define(G, "__position", N.position);
      define(G, "__frames", framesOf);
      began = now();
      go(N.load(init.path));
    } catch (e) {
      failed(e);
    }
  };
  // Only queries and mutations come back, and only after one that went well. The app finds what it has left in its
  // modules and globals; what belongs to a run is new. Numbers of calls go on, so that those of old runs stay unknown.
  // The run may be of another module of the app, which then loads what the others have not.
  const again = (kind, id, text) => {
    init = parse(text);
    vars = init.env ?? {};
    N.setContext(undefined);
    finished = false;
    response = null;
    lines = 0;
    newTables = {};
    for (const m of [broken, clocks, calls, open, known, taken]) m.clear();
    for (const k of loadedWith) known.add(k);
    asked = [...loadedWith];
    try {
      go(load());
    } catch (e) {
      failed(e);
    }
  };
  const REPLY = 0, TIMER = 1, INPUT = 7, INPUT_END = 8;
  const event = (kind, id, text, bytes) => {
    if (finished) return;
    if (kind === REPLY) return answered(id, text, bytes);
    if (kind === INPUT || kind === INPUT_END) return arrived?.(kind === INPUT ? bytes : null);
    if (kind === DRAIN && id === 0) return caughtUp?.();
    if (kind !== TIMER) return fetched(kind, id, text, bytes);
    try {
      timerFired(id);
    } catch (e) {
      failed(e);
    }
  };
  // A rejection that nobody handled ends the run, even when it had an answer already.
  const unhandled = (value) => {
    finished = false;
    failed(value);
  };
  return { start, again, event, unhandled, stack };
};

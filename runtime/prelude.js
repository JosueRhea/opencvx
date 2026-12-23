// The JavaScript side of a function run. Runs once per fresh context, before any user module.
// `__native` comes from native/jsx.cpp. Everything the run needs from the server is a message:
//   out  {"t":"sys","id","op","args"} | {"t":"log","level","text"} | {"t":"done","ok"|"err"}
//   in   [{"id","ok":<json>} | {"id","err":"message","data":<json>}]
(() => {
  "use strict";
  const N = globalThis.__native;
  delete globalThis.__native;
  const G = globalThis;
  const post = (m) => N.post(JSON.stringify(m));
  const def = (o) => {
    for (const k of Object.keys(o)) Object.defineProperty(G, k, { value: o[k], writable: true, configurable: true, enumerable: false });
  };

  let init = null;
  let nextId = 1;
  const pending = new Map();
  const timers = new Map();
  const fetches = new Map();

  // ---- Calls to the server ---------------------------------------------------------------------
  const sys = (op, args) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      N.post(`{"t":"sys","id":${id},"op":${JSON.stringify(op)},"args":${args}}`);
    });

  const syncOps = {
    "1.0/queryStream": (a) => {
      const queryId = nextId++;
      N.post(`{"t":"stream","id":${queryId},"query":${JSON.stringify(a.query)}}`);
      return { queryId };
    },
    "1.0/queryCleanup": (a) => {
      post({ t: "cleanup", id: a.queryId });
      return null;
    },
  };

  const Convex = {
    syscall(op, args) {
      const f = syncOps[op];
      if (!f) throw new Error(`Unknown syscall ${op}`);
      return JSON.stringify(f(JSON.parse(args)));
    },
    asyncSyscall: (op, args) => sys(op, args).then((v) => JSON.stringify(v)),
    jsSyscall(op) {
      throw new Error(`Unknown JS syscall ${op}`);
    },
  };

  // ---- Console ---------------------------------------------------------------------------------
  const show = (v, depth = 0) => {
    if (typeof v === "string") return depth ? `'${v}'` : v;
    if (typeof v === "bigint") return `${v}n`;
    if (typeof v === "function") return `[Function: ${v.name || "(anonymous)"}]`;
    if (v === null || typeof v !== "object") return String(v);
    if (v instanceof Error) return v.stack || String(v);
    if (depth > 3) return Array.isArray(v) ? "[Array]" : "[Object]";
    if (Array.isArray(v)) return v.length ? `[ ${v.map((x) => show(x, depth + 1)).join(", ")} ]` : "[]";
    const ks = Object.keys(v);
    return ks.length ? `{ ${ks.map((k) => `${k}: ${show(v[k], depth + 1)}`).join(", ")} }` : "{}";
  };
  const console = {};
  for (const [name, level] of Object.entries({ log: "LOG", debug: "DEBUG", info: "INFO", warn: "WARN", error: "ERROR", trace: "LOG" }))
    console[name] = (...args) => post({ t: "log", level, text: args.map((a) => show(a)).join(" ") });

  // ---- Text and timers -------------------------------------------------------------------------
  class TextEncoder {
    get encoding() {
      return "utf-8";
    }
    encode(s = "") {
      return N.utf8Encode(String(s));
    }
  }
  class TextDecoder {
    get encoding() {
      return "utf-8";
    }
    decode(b = new Uint8Array()) {
      return N.utf8Decode(b);
    }
  }
  const setTimer = (f, ms, args, every) => {
    const id = nextId++;
    timers.set(id, { f, ms: Number(ms) || 0, args, every });
    N.timer(id, Number(ms) || 0);
    return id;
  };
  const clearTimer = (id) => {
    if (timers.delete(id)) N.clearTimer(id);
  };

  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const btoa = (s) => {
    s = String(s);
    let out = "";
    for (let i = 0; i < s.length; i += 3) {
      const c = [s.charCodeAt(i), s.charCodeAt(i + 1), s.charCodeAt(i + 2)];
      if (c.some((x) => x > 255)) throw new Error("The string to be encoded contains characters outside of the Latin1 range.");
      const n = (c[0] << 16) | ((c[1] || 0) << 8) | (c[2] || 0);
      out += B64[n >> 18] + B64[(n >> 12) & 63] + (i + 1 < s.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < s.length ? B64[n & 63] : "=");
    }
    return out;
  };
  const atob = (s) => {
    s = String(s).replace(/[\t\n\f\r ]/g, "").replace(/={1,2}$/, "");
    if (s.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(s)) throw new Error("Failed to decode base64");
    let out = "", acc = 0, bits = 0;
    for (const ch of s) {
      acc = ((acc << 6) | B64.indexOf(ch)) & 0xffff;
      bits += 6;
      if (bits >= 8) out += String.fromCharCode((acc >> (bits -= 8)) & 255);
    }
    return out;
  };

  def({
    Convex, console, TextEncoder, TextDecoder, btoa, atob,
    self: G,
    structuredClone: (v) => N.clone(v),
    queueMicrotask: (f) => void Promise.resolve().then(f),
    setTimeout: (f, ms, ...a) => setTimer(f, ms, a, false),
    setInterval: (f, ms, ...a) => setTimer(f, ms, a, true),
    clearTimeout: clearTimer,
    clearInterval: clearTimer,
    process: { env: {} },
  });

  // ---- Determinism -----------------------------------------------------------------------------
  // Queries and mutations may be rerun, so their clock stands still and their randomness is seeded.
  const freeze = (now, seed) => {
    const RealDate = Date;
    const FixedDate = class Date extends RealDate {
      constructor(...a) {
        if (a.length) super(...a);
        else super(now);
      }
      static now() {
        return now;
      }
    };
    def({ Date: FixedDate });
    let a = seed >>> 0;
    Math.random = () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  // ---- Running a function ----------------------------------------------------------------------
  const fail = (e) => {
    const err = { message: "", stack: "", name: "" };
    try {
      if (e instanceof Error) {
        err.name = String(e.name);
        err.message = String(e.message);
        err.stack = String(e.stack);
      } else err.message = show(e);
      if (e && typeof e === "object" && Symbol.for("ConvexError") in e) err.data = typeof e.data === "string" ? e.data : JSON.stringify(e.data);
    } catch {}
    post({ t: "done", err });
  };

  const userError = (code, message) => post({ t: "done", refused: { code, message } });

  const runUdf = async () => {
    const wants = { query: "isQuery", mutation: "isMutation", action: "isAction" }[init.kind];
    const mod = await import("./" + init.path);
    const f = mod[init.name];
    if (init.kind === "query") return post({ t: "done", ok: await f.invokeQuery(init.args) });
    if (init.kind === "mutation") return post({ t: "done", ok: await f.invokeMutation(init.args) });
    if (init.kind === "action") return post({ t: "done", ok: await f.invokeAction("", init.args) });
    userError("Unsupported", wants);
  };

  // Lists what a push contains. Runs with no database behind it.
  const analyze = async () => {
    const out = { modules: {} };
    for (const path of init.modules) {
      const mod = await import("./" + path);
      if (path === "schema.js") {
        out.schema = mod.default?.export?.() ?? null;
        continue;
      }
      const m = (out.modules[path] = { functions: [], httpRoutes: null, cronSpecs: null });
      for (const [name, f] of Object.entries(mod)) {
        if ((typeof f !== "function" && typeof f !== "object") || f === null) continue;
        const udfType = f.isQuery ? "Query" : f.isMutation ? "Mutation" : f.isAction ? "Action" : null;
        if (!udfType) continue;
        const kind = f.isInternal ? "internal" : "public";
        m.functions.push({ name, udfType, visibility: { kind }, args: f.exportArgs?.() ?? null, returns: f.exportReturns?.() ?? null });
      }
      if (path === "http.js" && mod.default?.isRouter)
        m.httpRoutes = mod.default.getRoutes().map(([path, method]) => ({ route: { path, method } }));
      if (path === "crons.js" && mod.default?.isCrons) m.cronSpecs = JSON.parse(mod.default.export());
    }
    post({ t: "done", ok: JSON.stringify(out) });
  };

  G.__blod = {
    start(s) {
      init = JSON.parse(s);
      G.process.env = init.env ?? {};
      if (init.kind === "query" || init.kind === "mutation") freeze(init.now, init.seed);
      (init.kind === "analyze" ? analyze() : runUdf()).catch(fail);
    },
    recv(s) {
      for (const m of JSON.parse(s)) {
        const p = pending.get(m.id);
        if (!p) continue;
        pending.delete(m.id);
        if (m.err === undefined) p.resolve(m.ok);
        else {
          const e = new Error(m.err);
          if (m.data !== undefined) e.data = m.data;
          p.reject(e);
        }
      }
    },
    timer(id) {
      id = Number(id);
      const t = timers.get(id);
      if (!t) return;
      if (t.every) N.timer(id, t.ms);
      else timers.delete(id);
      t.f(...t.args);
    },
    fetched(s) {
      const m = JSON.parse(s);
      const f = fetches.get(m.id);
      fetches.delete(m.id);
      f?.(m);
    },
  };
})();

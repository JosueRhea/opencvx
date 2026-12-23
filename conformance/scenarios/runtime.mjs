// The JavaScript runtime: Web APIs, errors, nested calls, actions, fetch and HTTP handlers.
const each = async (t, label, f) => {
  let r;
  try {
    r = await f();
  } catch (e) {
    return t.rec(label, { error: e?.message });
  }
  for (const [k, v] of Object.entries(r)) t.rec(`${label} ${k}`, v);
};

// Once an HTTP action has run in an isolate, the official backend adds the sizes of its request
// streams to this message. Which isolate a function gets is chance, so two official backends differ.
const limited = async (t, label, f) => {
  const tidy = (text) => text.replace(/: request stream size was 0 bytes(?=\n)/, "");
  try {
    const v = await f();
    t.rec(label, { ok: typeof v?.message === "string" ? { ...v, message: tidy(v.message) } : v });
  } catch (e) {
    t.rec(label, { error: { name: e?.name, message: tidy(e?.message ?? ""), data: e?.data } });
  }
};

export const scenarios = {
  async runtimeWeb(t) {
    for (const group of ["globals", "url", "text", "headers", "body", "streams", "events", "clone", "time"]) {
      await each(t, `${group} query`, () => t.http.query("runtimeWeb:q", { group }));
      await each(t, `${group} action`, () => t.http.action("runtimeWeb:act", { group }));
    }
    await each(t, "globals mutation", () => t.http.mutation("runtimeWeb:m", { group: "globals" }));
    await each(t, "time mutation", () => t.http.mutation("runtimeWeb:m", { group: "time" }));
  },
  async runtimeCrypto(t) {
    await each(t, "query", () => t.http.query("runtimeCrypto:q", {}));
    await each(t, "action", () => t.http.action("runtimeCrypto:act", {}));
  },
  async runtimeErrors(t) {
    const kinds = await t.http.query("runtimeErrors:kinds", {});
    t.rec("kinds", kinds);
    const slow = ["never"];
    for (const kind of kinds.filter((k) => !slow.includes(k))) {
      await t.try(`query ${kind}`, () => t.http.query("runtimeErrors:q", { kind }));
      await t.try(`action ${kind}`, () => t.http.action("runtimeErrors:act", { kind }));
    }
    await t.try("query never", () => t.http.query("runtimeErrors:q", { kind: "never" }));
    for (const kind of ["later", "convexNested", "returnMap", "setTimeout", "fetch"]) await t.try(`mutation ${kind}`, () => t.http.mutation("runtimeErrors:m", { kind }));
    for (const kind of ["method", "convexNested", "number", "returnDate", "coded", "uncatchable", "dangling", "unicode", "overflow", "unknownSyscall"]) {
      await t.try(`nested query ${kind}`, () => t.http.query("runtimeErrors:nestedQ", { kind }));
      await t.try(`nested mutation ${kind}`, () => t.http.mutation("runtimeErrors:nestedM", { kind }));
      await t.try(`nested action ${kind}`, () => t.http.action("runtimeErrors:nestedA", { kind }));
    }
    for (const kind of ["method", "convexNested", "number", "uncatchable"]) for (const f of ["through", "throughM"]) await t.try(`${f} ${kind}`, () => t.http.action(`runtimeErrors:${f}`, { kind }));
    for (const kind of ["method", "convexNested", "number"]) await t.try(`throughQ ${kind}`, () => t.http.query("runtimeErrors:throughQ", { kind }));
  },
  async runtimeConsole(t) {
    const call = async (type, path, args) => {
      const r = await t.fetch(`/api/${type}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, args, format: "json" }) });
      const b = await r.json();
      // Lines about durations differ between any two runs.
      b.logLines = b.logLines?.map((l) => l.replace(/\b\d+(\.\d+)?ms\b/g, "<ms>"));
      return b;
    };
    const names = await t.http.query("runtimeConsole:names", {});
    for (const kind of names) t.rec(kind, await call("query", "runtimeConsole:log", { kind }));
    for (const kind of ["primitives", "levels", "error", "timers"]) t.rec(`action ${kind}`, await call("action", "runtimeConsole:logA", { kind }));
    for (const n of [254, 255, 256, 257, 300]) for (const [type, f] of [["query", "many"], ["action", "manyA"]]) {
      const b = await call(type, `runtimeConsole:${f}`, { n });
      t.rec(`${type} ${n} lines`, { status: b.status, n: b.logLines?.length, last: b.logLines?.slice(-2) });
    }
    t.rec("timed", await call("query", "runtimeConsole:timed", {}));
    t.rec("then throw", await call("query", "runtimeConsole:thenThrow", {}));
  },
  async runtimeLookup(t) {
    for (const p of ["runtimeErrors", "runtimeErrors:default", "runtimeErrors.js:default", "runtimeErrors:notWrapped", "runtimeErrors:constant", "runtimeErrors:nope", "runtimeErrors:iq", "nope", "nope:x", "a/b:c", "", ":", ":x", "x:", "runtimeErrors:q:z", "../fns:echo", "/fns:echo", "fns.ts:echo", "fns:e cho", "_system/x:y", "_deps/x:y", "schema:default", "http:default", "x".repeat(300), "fns/echo", "api.fns.echo", "é:x"])
      for (const type of ["query", "mutation", "action"]) await t.try(`${type} '${p.slice(0, 40)}'`, () => t.http[type](p, {}));
    await t.try("default through no name", () => t.http.query("runtimeErrors", {}));
  },
  async runtimeCalls(t) {
    for (const [f, type] of [["nestedQ", "query"], ["nestedM", "mutation"], ["nestedA", "action"], ["directQ", "query"], ["directM", "mutation"], ["directA", "action"]])
      await each(t, f, () => t.http[type](`runtimeCalls:${f}`, {}));
    await t.http.mutation("runtimeCalls:clear", { name: "runtimeParallel" });
    await t.try("rollback", () => t.http.mutation("runtimeCalls:rollback", {}));
    await t.try("fails after", () => t.http.mutation("runtimeCalls:failsAfter", {}));
    await t.try("nothing stayed", () => t.http.query("runtimeCalls:peek", { name: "runtimeFailsAfter" }));
    await t.try("depth", () => t.http.query("runtimeCalls:depth", {}));
    await t.try("handles", () => t.http.action("runtimeCalls:handles", {}));
    await t.try("handle in query", () => t.http.query("runtimeCalls:handleInQuery", {}));
    await t.try("parallel", () => t.http.action("runtimeCalls:parallel", {}));
    await t.try("race", () => t.http.action("runtimeCalls:race", {}));
    await t.try("timers", () => t.http.action("runtimeCalls:timers", {}));
    await t.try("throw in timer", () => t.http.action("runtimeCalls:throwInTimer", {}));
    await t.try("reject in timer", () => t.http.action("runtimeCalls:rejectInTimer", {}));
    for (const kind of ["mutation", "several", "timer", "fetch", "schedule"]) {
      const r = await t.fetch("/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "runtimeCalls:dangling", args: { kind }, format: "json" }) });
      t.rec(`dangling ${kind}`, await r.json());
    }
  },
  async runtimeLimits(t) {
    const kinds = await t.http.query("runtimeCalls:greedKinds", {});
    const greed = (kind) => limited(t, `query ${kind}`, () => t.http.query("runtimeCalls:greed", { kind }));
    // Fills its memory just before its time is up, so it runs alone.
    await greed("microtasks");
    await Promise.all(kinds.filter((kind) => kind !== "microtasks").map(greed));
    await Promise.all(["loop", "heap", "buffer", "regex"].map((kind) => limited(t, `nested ${kind}`, () => t.http.query("runtimeCalls:greedNested", { kind }))));
    await Promise.all(["heap", "buffer", "bigBuffer", "bigResult", "smallBuffers"].map((kind) => limited(t, `action ${kind}`, () => t.http.action("runtimeCalls:greedA", { kind }))));
    // Everybody else keeps working.
    await t.try("still alive", () => t.http.query("runtimeErrors", {}));
  },
  async runtimeModule(t) {
    for (const [f, type] of [["q", "query"], ["act", "action"], ["env", "query"], ["meta", "query"], ["clock", "query"], ["leak", "query"]]) for (const n of [1, 2]) await t.try(`${f} ${n}`, () => t.http[type](`runtimeModule:${f}`, {}));
    const [a, b, c] = [await t.http.query("runtimeModule:fixedQ", {}), await t.http.query("runtimeModule:fixedQ", {}), await t.http.action("runtimeModule:fixedA", {})];
    t.rec("imports see the same values", [JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a) === JSON.stringify(c)]);
    const [d, e] = [await t.http.query("runtimeCrypto:repeat", {}), await t.http.mutation("runtimeCrypto:repeatM", {})];
    t.rec("runs see different values", d[0] !== e[0] && d[1] !== e[1]);
  },
  async runtimeFetch(t) {
    const kinds = await t.http.action("runtimeFetch:kinds", {});
    for (const kind of kinds) await t.try(kind, () => t.http.action("runtimeFetch:run", { kind, echo: t.echo }));
  },
  async runtimeSource(t) {
    const post = async (label, source, more = {}, args = {}) => {
      const r = await fetch(t.target.url + "/api/run_test_function", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ adminKey: t.target.adminKey, bundle: { path: "testQuery.js", source, environment: "isolate" }, args, format: "json", ...more }) });
      t.rec(label, { status: r.status, body: await r.text() });
    };
    const fn = (kind, body, more = "") => `const f = () => {}; f.is${kind} = true; f.isRegistered = true; f.invoke${kind} = async (text) => { const args = JSON.parse(text)[0]; ${body} };${more} export default f;`;
    await post("query", fn("Query", "console.log('seen', args); return JSON.stringify({ args, path: typeof process.env.CONVEX_CLOUD_URL });"), {}, { a: 1 });
    await post("reads", fn("Query", "return await Convex.asyncSyscall('1.0/runUdf', JSON.stringify({ udfType: 'query', name: 'runtimeModule:fixedQ', args: {}, version: '1.0.0' })).then(() => '1');"));
    await post("throws", fn("Query", "throw new Error('mine');"));
    await post("mutation", fn("Mutation", "return '1';"));
    await post("action", fn("Action", "return '1';"));
    await post("other export", fn("Query", "return '1';", " export const g = f;"));
    await post("other value", fn("Query", "return '1';", " export const g = 5;"));
    await post("no function", "export default 5;");
    await post("no default", "export const a = 5;");
    await post("import throws", "throw new Error('at import');");
    await post("syntax", "export default (;");
    await post("import of another", "import * as x from './fns.js'; export default x;");
    await post("node", fn("Query", "return '1';"), { bundle: { path: "testQuery.js", source: fn("Query", "return '1';"), environment: "node" } });
    await post("bad key", fn("Query", "return '1';"), { adminKey: "nope" });
    await post("bad format", fn("Query", "return '1';"), { format: "nope" });
    await post("args checked", fn("Query", "return '1';", " f.exportArgs = () => JSON.stringify({ type: 'object', value: { a: { fieldType: { type: 'string' }, optional: false } } });"));
    await post("not left behind", fn("Query", "return JSON.stringify(typeof globalThis.left);"));
    await t.try("not deployed", () => t.http.query("testQuery:default", {}));
  },
  async runtimeHttp(t) {
    const site = async (label, path, init, drop = []) => {
      let r;
      try {
        r = await fetch(t.target.siteUrl + path, { redirect: "manual", signal: AbortSignal.timeout(5000), ...init });
        const headers = Object.fromEntries([...r.headers].filter(([k]) => !["date", ...drop].includes(k)));
        let body;
        try { body = await r.text(); } catch { body = "<broken off>"; }
        t.rec(label, { status: r.status, text: r.statusText, headers, body: body.length > 2000 ? body.length : body });
      } catch (e) {
        t.rec(label, { failed: e?.name, status: r?.status });
      }
    };
    await site("inspect", "/runtime/inspect?a=1&b=%20", { headers: { "x-test": "h" } });
    await site("inspect post", "/runtime/inspect", { method: "POST", body: "é", headers: { "content-type": "text/z" } });
    await site("inspect empty post", "/runtime/inspect", { method: "POST" });
    await site("options", "/runtime/inspect", { method: "OPTIONS" });
    await site("head", "/runtime/inspect", { method: "HEAD" });
    await site("put", "/runtime/inspect", { method: "PUT", body: "x" });
    await site("unknown", "/runtime/none");
    const form = new FormData();
    form.append("a", "1");
    form.append("f", new Blob(["content"], { type: "text/q" }), "é.txt");
    await site("form", "/runtime/form", { method: "POST", body: form });
    await site("form url encoded", "/runtime/form", { method: "POST", body: new URLSearchParams({ a: "1", b: "x y" }) });
    await site("form of the wrong type", "/runtime/form", { method: "POST", body: "a=1", headers: { "content-type": "text/plain" } });
    await site("form that is broken", "/runtime/form", { method: "POST", body: "--x\r\nnope", headers: { "content-type": "multipart/form-data; boundary=x" } });
    await site("pipe", "/runtime/pipe", { method: "POST", body: "through" });
    await site("pipe nothing", "/runtime/pipe", { method: "POST" });
    for (const p of ["parts", "cookies", "empty", "nowhere", "loop", "chain", "env", "stringStream", "streamError", "big?n=70000", "big?n=0", "big?n=22000000"]) await site(p, `/runtime/${p}`);
    for (const s of [200, 201, 304, 404, 418, 500, 599, 101]) await site(`status ${s}`, `/runtime/status?s=${s}`);
    for (const kind of ["convex", "number", "notResponse", "nothing", "uncatchable", "never", "rejection", "badStatus", "unknown"]) await site(`error ${kind}`, `/runtime/error?kind=${kind}`);
    const gone = new AbortController();
    setTimeout(() => gone.abort(), 60);
    await site("client leaves", "/runtime/slow", { signal: gone.signal });
    await site("still alive", "/runtime/empty");
  },
};

// Every scenario runs against both backends. `t.rec(label, value)` adds to the transcript that is
// compared; `t.try` records the outcome of a call, success or error, in full.
import { createHash } from "node:crypto";
import { ConvexClient } from "convex/browser";
import WebSocket from "ws";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(40);
  }
};
const big = (n) => ({ $integer: Buffer.from(new BigInt64Array([BigInt(n)]).buffer).toString("base64") });

export const scenarios = {
  // ---- Function calls over HTTP --------------------------------------------------------------
  async values(t) {
    for (const v of [null, true, 0, -0, 1.5, 1e300, NaN, Infinity, -Infinity, 5n, -(2n ** 63n), "", "é😀\u0000", new ArrayBuffer(0),
      new Uint8Array([0, 255]).buffer, [], [1, [2, [3]]], {}, { b: 1, a: { c: null } }])
      await t.try(`echo ${typeof v} ${t.show(v)}`, () => t.http.query("fns:echo", { v }));
    await t.try("returnsUndefined", () => t.http.query("fns:returnsUndefined", {}));
    await t.try("noValidator", () => t.http.query("fns:noValidator", { any: [1, { x: "y" }] }));
  },
  async argValidation(t) {
    const ok = { s: "x", n: 1, big: 2n, b: false, by: new ArrayBuffer(1), nul: null, arr: ["a"], rec: { k: 1 }, obj: { x: 1 }, un: "a" };
    await t.try("all fields", () => t.http.query("fns:typed", ok));
    for (const bad of [{ s: 1 }, { n: "1" }, { n: 1n }, { big: 1 }, { b: null }, { by: "x" }, { nul: 0 }, { arr: "a" }, { arr: ["a", 2] },
      { rec: { k: "v" } }, { obj: {} }, { obj: { x: 1, z: 2 } }, { obj: { x: 1, y: 2 } }, { un: "b" }, { un: { z: 1 } }, { id: "nope" }, { extra: 1 }])
      await t.try(`bad ${t.show(bad)}`, () => t.http.query("fns:typed", bad));
    await t.try("missing", () => t.http.query("fns:required", {}));
    await t.try("return ok", () => t.http.query("fns:badReturn", { v: { ok: true } }));
    await t.try("return bad", () => t.http.query("fns:badReturn", { v: { ok: "yes" } }));
  },
  async functionErrors(t) {
    for (const kind of ["error", "type", "convex", "convexString", "string", "custom", "badReturn", "date", "nestedUndefined", "undefinedInArray", "badKey", "nonAscii"])
      for (const [type, fn] of [["query", "throwQ"], ["mutation", "throwM"], ["action", "throwA"]])
        await t.try(`${type} ${kind}`, () => t.http[type](`fns:${fn}`, { kind }));
    await t.try("mutation rolled back", () => t.http.query("db:counter", { name: "rolledback" }));
    await t.try("no function", () => t.http.query("fns:nope", {}));
    await t.try("no module", () => t.http.query("nomod:x", {}));
    await t.try("internal is hidden", () => t.http.query("fns:secret", {}));
    await t.try("wrong type", () => t.http.mutation("fns:echo", { v: 1 }));
    await t.try("wrong type 2", () => t.http.query("db:bump", { name: "x" }));
  },
  async infiniteLoop(t) {
    await t.try("query loop", () => t.http.query("fns:throwQ", { kind: "loop" }));
    await t.try("alive after", () => t.http.query("fns:echo", { v: 1 }));
  },
  async httpApi(t) {
    const post = async (path, body, headers = {}) => {
      const r = await t.fetch(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
      return { status: r.status, type: r.headers.get("content-type"), body: await r.text().then((x) => { try { return JSON.parse(x); } catch { return x; } }) };
    };
    const get = async (path, headers = {}) => { const r = await t.fetch(path, { headers }); return { status: r.status, body: await r.text() }; };
    await t.try("query", () => post("/api/query", { path: "fns:echo", args: { v: 1 }, format: "json" }));
    await t.try("query convex_encoded_json", () => post("/api/query", { path: "fns:echo", args: [{ v: big(3) }], format: "convex_encoded_json" }));
    await t.try("bigint in json format", () => post("/api/query", { path: "fns:echo", args: { v: { $integer: "x" } }, format: "json" }));
    await t.try("mutation", () => post("/api/mutation", { path: "db:bump", args: { name: "httpapi" }, format: "json" }));
    await t.try("action", () => post("/api/action", { path: "more:leaf", args: { x: 1 }, format: "json" }));
    await t.try("function", () => post("/api/function", { path: "more:leaf", args: { x: 1 }, format: "json" }));
    await t.try("run", () => post("/api/run/fns/echo", { args: { v: "r" }, format: "json" }));
    await t.try("query_ts", async () => typeof (await post("/api/query_ts", {})).body.ts);
    await t.try("query_at_ts", async () => { const { ts } = (await post("/api/query_ts", {})).body; return post("/api/query_at_ts", { path: "fns:echo", args: { v: 1 }, ts, format: "json" }); });
    await t.try("GET query", () => get(`/api/query?path=fns:echo&args=${encodeURIComponent('{"v":2}')}&format=json`));
    await t.try("error in json", () => post("/api/query", { path: "fns:throwQ", args: { kind: "convex" }, format: "json" }));
    await t.try("malformed", () => post("/api/query", "{nope"));
    await t.try("missing path", () => post("/api/query", { args: {} }));
    await t.try("bad auth", () => post("/api/query", { path: "fns:echo", args: { v: 1 }, format: "json" }, { authorization: "Bearer nope" }));
    await t.try("bad admin key", () => post("/api/query", { path: "fns:echo", args: { v: 1 }, format: "json" }, { authorization: "Convex nope" }));
    await t.try("admin runs internal", () => post("/api/query", { path: "fns:secret", args: {}, format: "json" }, { authorization: `Convex ${t.target.adminKey}` }));
    await t.try("version", async () => (await get("/version")).status);
    await t.try("instance_name", async () => (await get("/instance_name")).status);
    await t.try("root", () => get("/"));
    await t.try("unknown route", () => get("/api/nope"));
    await t.try("cors preflight", async () => {
      const r = await t.fetch("/api/query", { method: "OPTIONS", headers: { origin: "https://x.com", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
      return [r.status, r.headers.get("access-control-allow-origin"), r.headers.get("access-control-allow-methods")?.includes("POST")];
    });
  },
  // ---- Database ------------------------------------------------------------------------------
  async crud(t) {
    const id = await t.try("insert", () => t.http.mutation("db:insert", { table: "messages", doc: { channel: "crud", body: "one", n: 1 } }));
    await t.try("get", () => t.http.query("db:get", { id }));
    await t.try("get with table", () => t.http.query("db:getFrom", { table: "messages", id }));
    await t.try("get wrong table", () => t.http.query("db:getFrom", { table: "counters", id }));
    await t.try("patch", () => t.http.mutation("db:patch", { id, value: { body: "two", author: { name: "ann" } } }));
    await t.try("patch nested replaces", () => t.http.mutation("db:patch", { id, value: { author: { name: "bob" } } }));
    await t.try("patch unset", () => t.http.mutation("db:patch", { id, value: {}, unset: ["n"] }));
    await t.try("replace", () => t.http.mutation("db:replace", { id, value: { channel: "crud", body: "three" } }));
    await t.try("replace with own system fields", async () => { const d = await t.http.query("db:get", { id }); return t.http.mutation("db:replace", { id, value: d }); });
    await t.try("patch _id", () => t.http.mutation("db:patch", { id, value: { _id: "x" } }));
    await t.try("patch _creationTime", () => t.http.mutation("db:patch", { id, value: { _creationTime: 1 } }));
    await t.try("remove", () => t.http.mutation("db:remove", { id }));
    await t.try("get gone", () => t.http.query("db:get", { id }));
    await t.try("remove gone", () => t.http.mutation("db:remove", { id }));
    await t.try("patch gone", () => t.http.mutation("db:patch", { id, value: { body: "x" } }));
    await t.try("replace gone", () => t.http.mutation("db:replace", { id, value: { channel: "a", body: "x" } }));
    for (const bad of ["", "abc", "k57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 5, null]) await t.try(`get bad ${t.show(bad)}`, () => t.http.query("db:get", { id: bad }));
    await t.try("insert with _id", () => t.http.mutation("db:insert", { table: "anything", doc: { _id: "x" } }));
    await t.try("insert with _foo", () => t.http.mutation("db:insert", { table: "anything", doc: { _foo: 1 } }));
    await t.try("insert non-object", () => t.http.mutation("db:insert", { table: "anything", doc: 5 }));
    await t.try("insert system table", () => t.http.mutation("db:insert", { table: "_storage", doc: {} }));
    await t.try("insert bad table name", () => t.http.mutation("db:insert", { table: "bad-name", doc: {} }));
    await t.try("query unknown table", () => t.http.query("db:collect", { table: "never_seen" }));
    await t.try("unknown index", () => t.http.query("db:collect", { table: "messages", index: "by_nope" }));
    await t.try("normalize", async () => { const i = await t.http.mutation("db:insert", { table: "counters", doc: { name: "norm", value: 1 } });
      return [await t.http.query("db:normalizeId", { table: "counters", id: i }), await t.http.query("db:normalizeId", { table: "messages", id: i }), await t.http.query("db:normalizeId", { table: "counters", id: "zz" }), await t.http.query("db:normalizeId", { table: "_storage", id: i })]; });
  },
  async schemaValidation(t) {
    const good = { s: "x", num: 1, big: 1n, b: true, bytes: new ArrayBuffer(2), nul: null, arr: [1], rec: { a: 1 }, lit: "a" };
    await t.try("good", () => t.http.mutation("db:insert", { table: "strict", doc: good }));
    for (const [k, v] of [["s", 1], ["num", "1"], ["big", 1], ["b", 0], ["bytes", "x"], ["nul", false], ["arr", [1, "2"]], ["rec", { a: "b" }], ["lit", "z"], ["lit", 3], ["ref", "bad"], ["zzz", 1]])
      await t.try(`bad ${k}`, () => t.http.mutation("db:insert", { table: "strict", doc: { ...good, [k]: v } }));
    const { s, ...missing } = good;
    await t.try("missing", () => t.http.mutation("db:insert", { table: "strict", doc: missing }));
    await t.try("union ok", () => t.http.mutation("db:insert", { table: "shapes", doc: { kind: "sq", side: 2 } }));
    await t.try("union bad", () => t.http.mutation("db:insert", { table: "shapes", doc: { kind: "sq", r: 2 } }));
    await t.try("ref to another table", async () => { const i = await t.http.mutation("db:insert", { table: "counters", doc: { name: "r", value: 1 } }); return t.http.mutation("db:insert", { table: "strict", doc: { ...good, ref: i } }); });
    await t.try("table not in schema", () => t.http.mutation("db:insert", { table: "unlisted", doc: { a: 1 } }));
  },
  async ordering(t) {
    // Every kind of value, inserted shuffled, must come back in the reference's index order.
    const vs = [null, -(2n ** 63n), -1n, 0n, 1n, 2n ** 63n - 1n, -Infinity, -1e300, -1.5, -1, -0, 0, 5e-324, 1, 1.5, 1e300, Infinity, NaN, false, true, "", "\u0000", "a", "a\u0000", "a\u0000b", "aa", "b", "é", "😀", "\uffff",
      new ArrayBuffer(0), new Uint8Array([0]).buffer, new Uint8Array([0, 0]).buffer, new Uint8Array([255]).buffer, [], [null], [1], [1, 1], [2], ["a"], [[]], {}, { a: 1 }, { a: 1, b: 1 }, { a: 2 }, { b: 0 }];
    const shuffled = vs.map((v, i) => [(i * 17) % vs.length, i, v]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    await t.http.mutation("db:insertMany", { table: "anything", docs: [...shuffled.map(([, i, v]) => ({ v, i })), { i: -1 }] });
    const is = (q) => t.http.query("db:collect", { table: "anything", index: "by_v", ...q }).then((ds) => ds.map((d) => d.i));
    await t.try("asc", () => is({}));
    await t.try("desc", () => is({ order: "desc" }));
    for (const [n, range] of Object.entries({ undef: [["eq", "v", "@undef"]], gtNull: [["gt", "v", null]], strings: [["gte", "v", ""], ["lt", "v", "b"]], gtA: [["gt", "v", "a"]], lteA: [["lte", "v", "a"]], nums: [["gt", "v", -1], ["lte", "v", 1]], arr: [["gte", "v", []], ["lt", "v", [2]]], eqObj: [["eq", "v", { a: 1 }]] }))
      await t.try(`range ${n}`, () => is({ range }));
    for (const op of ["lt", "lte", "gt", "gte", "eq", "neq"]) await t.try(`filter ${op}`, () => is({ filter: [op, ["field", "v"], ["lit", 1]] }));
    await t.try("clear", () => t.http.mutation("db:clear", { table: "anything" }));
  },
  async queries(t) {
    const docs = [];
    for (let i = 0; i < 12; i++) docs.push({ channel: i % 2 ? "odd" : "even", body: `m${i}`, n: (i * 5) % 12, ...(i % 3 ? { author: { name: `u${i % 4}`, age: i } } : {}) });
    await t.http.mutation("db:insertMany", { table: "messages", docs });
    const b = (r) => (Array.isArray(r) ? r.map((d) => d.body) : r?.page ? { ...r, page: r.page.map((d) => d.body) } : (r?.body ?? r));
    const q = (label, fn, a) => t.try(label, async () => b(await t.http.query(`db:${fn}`, { table: "messages", ...a })));
    await q("full scan", "collect", {});
    await q("full scan desc", "collect", { order: "desc" });
    await q("index eq", "collect", { index: "by_channel", range: [["eq", "channel", "odd"]] });
    await q("two fields", "collect", { index: "by_channel_n", range: [["eq", "channel", "odd"], ["gt", "n", 2], ["lte", "n", 9]] });
    await q("two fields desc", "collect", { index: "by_channel_n", range: [["eq", "channel", "even"], ["gte", "n", 4]], order: "desc" });
    await q("nested field index", "collect", { index: "by_author", range: [["eq", "author.name", "u1"]] });
    await q("by_creation_time", "collect", { index: "by_creation_time", range: [["gt", "_creationTime", 0]] });
    // IDs are random, so only the sortedness is comparable, not the order of the bodies.
    await t.try("by_id", async () => { const ids = (await t.http.query("db:collect", { table: "messages", index: "by_id" })).map((d) => d._id); return [ids.length, ids.every((x, i) => !i || ids[i - 1] < x)]; });
    for (const [n, range] of Object.entries({ "skips field": [["eq", "n", 1]], "eq after range": [["gt", "channel", "a"], ["eq", "n", 1]], "two lowers": [["gt", "channel", "a"], ["gte", "channel", "b"]], "unknown field": [["eq", "zip", 1]], "range on both": [["gt", "channel", "a"], ["gt", "n", 1]] })) await q(`bad range: ${n}`, "collect", { index: "by_channel_n", range });
    const F = (x) => ["field", x], L = (x) => ["lit", x];
    for (const [n, filter] of Object.entries({ and: ["and", ["eq", F("channel"), L("odd")], ["gt", F("n"), L(3)]], or: ["or", ["eq", F("n"), L(0)], ["eq", F("n"), L(5)]], not: ["not", ["eq", F("channel"), L("odd")]], add: ["eq", ["add", F("n"), L(1)], L(6)], mod: ["eq", ["mod", F("n"), L(4)], L(1)], neg: ["lt", ["neg", F("n")], L(-9)], div: ["gte", ["div", F("n"), L(2)], L(4)], missing: ["eq", F("author.age"), L(4)], fieldToField: ["neq", F("channel"), F("body")], typeError: ["eq", ["add", F("body"), L(1)], L(1)], truthy: F("n") })) await q(`filter ${n}`, "collect", { filter });
    await q("take", "take", { n: 3 });
    await q("take 0", "take", { n: 0 });
    await q("take -1", "take", { n: -1 });
    await q("take 1.5", "take", { n: 1.5 });
    await q("first", "first", { index: "by_channel", range: [["eq", "channel", "even"]] });
    await q("first none", "first", { index: "by_channel", range: [["eq", "channel", "none"]] });
    await q("unique many", "unique", {});
    await q("unique one", "unique", { filter: ["eq", F("body"), L("m3")] });
    await q("iterate break", "iterate", { stop: 2 });
    let cursor = null;
    for (let i = 0; i < 4; i++) { const r = await t.http.query("db:paginate", { table: "messages", paginationOpts: { numItems: 5, cursor } }); t.rec(`page ${i}`, b(r)); cursor = r.continueCursor; if (r.isDone) break; }
    await q("paginate filter", "paginate", { filter: ["eq", F("channel"), L("odd")], paginationOpts: { numItems: 4, cursor: null } });
    await q("paginate index desc", "paginate", { index: "by_channel_n", range: [["eq", "channel", "odd"]], order: "desc", paginationOpts: { numItems: 2, cursor: null } });
    await q("paginate bad cursor", "paginate", { paginationOpts: { numItems: 2, cursor: "garbage" } });
    await q("paginate 0", "paginate", { paginationOpts: { numItems: 0, cursor: null } });
    await t.try("read your writes", () => t.http.mutation("db:readYourWrites", { channel: "ryw" }));
    await t.try("clear", () => t.http.mutation("db:clear", { table: "messages" }));
  },
  async transactions(t) {
    await t.try("nested", () => t.http.mutation("db:nested", { name: "nest" }));
    // Contended counter: every increment must survive.
    const rs = await Promise.allSettled(Array.from({ length: 40 }, () => t.http.mutation("db:bump", { name: "hot" })));
    t.rec("all bumps succeed", rs.filter((r) => r.status === "fulfilled").length);
    t.rec("each saw a different value", new Set(rs.map((r) => r.value)).size);
    await t.try("final count", () => t.http.query("db:counter", { name: "hot" }));
  },
  async textSearch(t) {
    await t.http.mutation("db:insertMany", { table: "messages", docs: ["the quick brown fox", "quick quick rabbit", "slow turtle", "foxes are quick", "Brown bear"].map((body, i) => ({ channel: i % 2 ? "b" : "a", body })) });
    for (const text of ["quick", "fox", "brown fox", "turt", "zebra", "QUICK", ""]) await t.try(`search ${text}`, () => until(async () => { const r = await t.http.query("db:search", { text }); return r.length || ["zebra", ""].includes(text) ? r : null; }));
    await t.try("search filtered", () => t.http.query("db:search", { text: "quick", channel: "b" }));
    await t.http.mutation("db:clear", { table: "messages" });
  },
  async vectorSearch(t) {
    await t.http.mutation("db:insertMany", { table: "vectors", docs: [[1, 0, 0], [0.9, 0.1, 0], [0, 1, 0], [-1, 0, 0]].map((e, i) => ({ tag: i % 2 ? "b" : "a", e })) });
    await t.try("nearest", () => until(async () => { const r = await t.http.action("more:vectorSearch", { v: [1, 0, 0] }); return r.length === 4 ? r : null; }));
    await t.try("filtered", () => t.http.action("more:vectorSearch", { v: [1, 0, 0], tag: "b" }));
    await t.try("limit", () => t.http.action("more:vectorSearch", { v: [1, 0, 0], limit: 1 }));
    await t.try("wrong dims", () => t.http.action("more:vectorSearch", { v: [1, 0] }));
  },
  // ---- JavaScript environment ----------------------------------------------------------------
  async runtime(t) {
    const names = await t.http.query("runtime:names", {});
    for (const [k, fn] of [["query", "inQuery"], ["mutation", "inMutation"], ["action", "inAction"]])
      for (const n of names) if (!(k === "action" && n === "dateFixed")) /* an action's clock moves */ await t.try(`${k} ${n}`, () => t.http[k](`runtime:${fn}`, { names: [n] }).then((r) => r[n]));
    await t.try("module state 1", () => t.http.query("runtime:moduleState", {}));
    await t.try("module state 2", () => t.http.query("runtime:moduleState", {}));
  },
  async actions(t) {
    await t.try("orchestrate", () => t.http.action("more:orchestrate", { name: "orch" }));
    await t.try("scheduled by action", () => until(() => t.http.query("db:counter", { name: "orch-sched" })));
    await t.try("fetch get", () => t.http.action("more:fetchIt", { url: `${t.echo}/json` }));
    await t.try("fetch post", () => t.http.action("more:fetchIt", { url: `${t.echo}/echo`, init: { method: "POST", body: "payload", headers: { "x-test": "1" } } }));
    await t.try("fetch 404", () => t.http.action("more:fetchIt", { url: `${t.echo}/missing` }));
    await t.try("fetch redirect", () => t.http.action("more:fetchIt", { url: `${t.echo}/redirect` }));
    await t.try("fetch refused", () => t.http.action("more:fetchIt", { url: "http://127.0.0.1:1/" }));
    const t0 = Date.now();
    await t.try("parallel fetch", () => t.http.action("more:parallelFetch", { url: `${t.echo}/slow` }));
    t.rec("fetches overlap", Date.now() - t0 < 700);
  },
  async scheduler(t) {
    const run = await t.http.mutation("more:schedule", { name: "s1", delay: 0 });
    await t.try("ran", () => until(() => t.http.query("db:counter", { name: "s1" })));
    await t.try("job success", () => until(async () => { const j = await t.http.query("more:job", { id: run }); return j?.state.kind === "success" ? j : null; }));
    const later = await t.http.mutation("more:schedule", { name: "s2", delay: 600000 });
    await t.try("job pending", () => t.http.query("more:job", { id: later }));
    await t.try("cancel", () => t.http.mutation("more:cancel", { id: later }));
    await t.try("job canceled", () => t.http.query("more:job", { id: later }));
    const bad = await t.http.mutation("more:schedule", { name: "x", delay: 0, kind: "fail" });
    await t.try("job failed", () => until(async () => { const j = await t.http.query("more:job", { id: bad }); return j?.state.kind === "failed" ? j : null; }));
    const act = await t.http.mutation("more:schedule", { name: "s3", delay: 0, kind: "action" });
    await t.try("action job", () => until(async () => { const j = await t.http.query("more:job", { id: act }); return j?.state.kind === "success" ? j : null; }));
    await t.http.mutation("more:schedule", { name: "s4", delay: 200, kind: "at" });
    await t.try("runAt", () => until(() => t.http.query("db:counter", { name: "s4" })));
    await t.try("cron fires", () => until(async () => (await t.http.query("db:collect", { table: "counters", index: "by_name", range: [["eq", "name", "cron"]] })).length > 1));
  },
  async storage(t) {
    const url = await t.http.mutation("more:uploadUrl", {});
    t.rec("upload url", url.replace(/token=.*/, "token=<t>"));
    const body = "file contents";
    const up = await fetch(url, { method: "POST", body, headers: { "content-type": "text/plain" } });
    const { storageId } = await up.json();
    t.rec("upload", { status: up.status, storageId });
    await t.try("meta", () => t.http.query("more:fileMeta", { id: storageId }));
    const link = await t.http.query("more:fileUrl", { id: storageId });
    t.rec("file url", link);
    const h = (r, ks) => Object.fromEntries(ks.map((k) => [k, r.headers.get(k)]));
    await t.try("download", async () => { const r = await fetch(link); return { status: r.status, body: await r.text(), ...h(r, ["content-type", "content-length", "cache-control", "digest", "accept-ranges"]) }; });
    await t.try("range", async () => { const r = await fetch(link, { headers: { range: "bytes=5-8" } }); return { status: r.status, body: await r.text(), ...h(r, ["content-range", "content-length"]) }; });
    const sha = createHash("sha256").update("other").digest("base64");
    await t.try("digest mismatch", async () => { const u = await t.http.mutation("more:uploadUrl", {}); const r = await fetch(u, { method: "POST", body, headers: { digest: `sha-256=${sha}` } }); return { status: r.status, body: await r.text() }; });
    await t.try("bad token", async () => { const r = await fetch(url.replace(/token=.*/, "token=zz"), { method: "POST", body }); return r.status; });
    await t.try("store in action", () => t.http.action("more:storeFile", { text: "héllo", type: "text/x" }));
    await t.try("delete", () => t.http.mutation("more:deleteFile", { id: storageId }));
    await t.try("url after delete", () => t.http.query("more:fileUrl", { id: storageId }));
    await t.try("download after delete", async () => (await fetch(link)).status);
  },
  async httpActions(t) {
    const go = async (path, init) => { const r = await fetch(t.target.siteUrl + path, { redirect: "manual", ...init }); return { status: r.status, type: r.headers.get("content-type"), x: r.headers.get("x-reply"), loc: r.headers.get("location"), body: Buffer.from(await r.arrayBuffer()).toString("latin1") }; };
    await t.try("get", () => go("/hello?who=me"));
    await t.try("post", () => go("/post", { method: "POST", body: "data", headers: { "x-test": "T" } }));
    await t.try("prefix", () => go("/pre/a/b"));
    await t.try("404", () => go("/nothing"));
    await t.try("wrong method", () => go("/hello", { method: "POST" }));
    await t.try("head", () => go("/hello", { method: "HEAD" }));
    await t.try("throws", () => go("/throws"));
    await t.try("bytes", () => go("/bytes"));
    await t.try("redirect", () => go("/redirect"));
    await t.try("stream", () => go("/stream"));
    await t.try("via /http", async () => { const r = await t.fetch("/http/hello?who=x"); return { status: r.status, body: await r.text() }; });
  },
  // ---- Realtime sync -------------------------------------------------------------------------
  async liveClient(t) {
    const a = new ConvexClient(t.target.url, { webSocketConstructor: WebSocket }), b = new ConvexClient(t.target.url, { webSocketConstructor: WebSocket });
    try {
      const seen = [];
      a.onUpdate("db:counter", { name: "live" }, (v) => seen.push(v));
      await until(() => seen.length === 1);
      await t.try("own mutation", () => a.mutation("db:bump", { name: "live" }));
      await until(() => seen.at(-1) === 1);
      await t.try("other client's mutation", () => b.mutation("db:bump", { name: "live" }));
      await until(() => seen.at(-1) === 2);
      await b.mutation("db:bump", { name: "unrelated" });
      await sleep(150);
      t.rec("updates seen", seen);
      await t.try("action", () => a.action("more:leaf", { x: 3 }));
      await t.try("mutation error", () => a.mutation("fns:throwM", { kind: "convex" }));
      await t.try("action error", () => a.action("fns:throwA", { kind: "error" }));
      await t.try("query error", () => new Promise((ok, no) => a.onUpdate("fns:throwQ", { kind: "convex" }, ok, no)));
      await t.try("one-shot query", () => a.query("fns:echo", { v: { k: 1n } }));
    } finally { await a.close(); await b.close(); }
  },
  async rawSync(t) {
    const ws = new WebSocket(t.target.url.replace("http", "ws") + "/api/1.52.0/sync");
    const got = [];
    ws.on("message", (m) => { const j = JSON.parse(m); if (j.type !== "Ping") got.push(j); });
    let closed = null;
    ws.on("close", (code, reason) => (closed = { code, reason: reason.toString() }));
    await new Promise((r) => ws.on("open", r));
    const send = (m) => ws.send(JSON.stringify(m));
    const zero = "AAAAAAAAAAA=";
    const strip = (m) => { const { clientClockSkew, serverTs, ...x } = m; const ts = (v) => (v ? { ...v, ts: v.ts === zero ? "zero" : "set" } : v); return { ...x, ...(x.ts ? { ts: "set" } : {}), startVersion: ts(x.startVersion), endVersion: ts(x.endVersion) }; };
    const step = async (label, msg, n) => { const at = got.length; if (msg) send(msg); await until(() => got.length >= at + n || closed, 3000); await sleep(60); t.rec(label, got.slice(at).map(strip)); };
    const args = (o) => [o];
    await step("connect", { type: "Connect", sessionId: "11111111-1111-4111-8111-111111111111", connectionCount: 0, lastCloseReason: "InitialConnect", clientTs: Date.now() }, 0);
    await step("subscribe two", { type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: [{ type: "Add", queryId: 0, udfPath: "db.js:counter", args: args({ name: "raw" }) }, { type: "Add", queryId: 1, udfPath: "fns:throwQ", args: args({ kind: "error" }) }] }, 1);
    await step("mutate", { type: "Mutation", requestId: 0, udfPath: "db:bump", args: args({ name: "raw" }) }, 2);
    await step("failed mutation", { type: "Mutation", requestId: 1, udfPath: "fns:throwM", args: args({ kind: "convex" }) }, 1);
    await step("action", { type: "Action", requestId: 2, udfPath: "more:leaf", args: args({ x: 2 }) }, 1);
    await step("remove", { type: "ModifyQuerySet", baseVersion: 1, newVersion: 2, modifications: [{ type: "Remove", queryId: 1 }] }, 1);
    await step("paginated", { type: "ModifyQuerySet", baseVersion: 2, newVersion: 3, modifications: [{ type: "Add", queryId: 2, udfPath: "db:paginate", args: args({ table: "counters", filter: ["eq", ["field", "name"], ["lit", "raw"]], paginationOpts: { numItems: 1, cursor: null } }) }] }, 1);
    await step("auth none", { type: "Authenticate", tokenType: "None", baseVersion: 0 }, 1);
    await step("auth bad", { type: "Authenticate", tokenType: "User", value: "garbage", baseVersion: 1 }, 1);
    await step("event", { type: "Event", eventType: "ClientConnect", event: {} }, 0);
    await step("version skew", { type: "ModifyQuerySet", baseVersion: 9, newVersion: 10, modifications: [] }, 1);
    t.rec("closed", closed);
    ws.terminate();
  },
  // ---- CLI -----------------------------------------------------------------------------------
  async cli(t) {
    await t.cli("run query", ["run", "fns:echo", '{"v":[1,"a"]}']);
    await t.cli("run internal", ["run", "fns:secret"]);
    await t.cli("run error", ["run", "fns:throwQ", '{"kind":"error"}']);
    await t.cli("run missing", ["run", "fns:missing"]);
    await t.cli("env set", ["env", "set", "GREETING", "hello world"]);
    await t.cli("env get", ["env", "get", "GREETING"]);
    await t.try("env in function", () => t.http.query("more:env", { name: "GREETING" }));
    await t.cli("env list", ["env", "list"]);
    await t.cli("env remove", ["env", "remove", "GREETING"]);
    await t.try("env gone", () => t.http.query("more:env", { name: "GREETING" }));
    await t.try("builtin env", async () => [await t.http.query("more:env", { name: "CONVEX_CLOUD_URL" }), await t.http.query("more:env", { name: "CONVEX_SITE_URL" })]);
    await t.cli("function-spec", ["function-spec"]);
    await t.cli("data tables", ["data"]);
    await t.http.mutation("db:insert", { table: "shapes", doc: { kind: "circle", r: 5 } });
    await t.cli("data table", ["data", "shapes", "--format", "jsonLines"]);
    await t.cli("push again is a no-op", ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
  },
  async importExport(t) {
    const f = t.tmp("rows.jsonl");
    t.write(f, '{"name":"imp1","value":1}\n{"name":"imp2","value":2}\n');
    await t.cli("import append", ["import", "--table", "imported", "--append", f]);
    await t.try("imported", () => t.http.query("db:collect", { table: "imported" }));
    const z = t.tmp("out.zip");
    await t.cli("export", ["export", "--path", z]);
    await t.try("export contents", () => t.zipList(z));
  },
};

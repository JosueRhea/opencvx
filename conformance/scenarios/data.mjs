// Documents: `ctx.db` in every detail, validation, limits, pages and the dashboard's data functions.
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import WebSocket from "ws";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const NONE = "k57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const F = (x) => ["field", x], L = (x) => ["lit", x];
const J = JSON.stringify;
// Labels name the same check in both transcripts, so they cannot contain IDs.
const mask = (s) => s.replace(/\b[0-9a-hjkmnp-tv-z]{31,37}\b/g, "<id>").slice(0, 160);
// Runs steps in one mutation or query and records each step's result under its own label.
const steps = async (t, label, list, fn = "mut") => {
  const [kind, name] = fn === "mut" ? ["mutation", "data:mut"] : ["query", `data:${fn}`];
  const out = await t.http[kind](name, { steps: list }).catch((e) => ({ failed: e.message, data: e.data }));
  if (!Array.isArray(out)) return t.rec(label, out);
  list.forEach((s, i) => t.rec(`${label}: ${i} ${mask(t.show(s))}`, out[i]));
  return out;
};
const admin = (t) => {
  const c = new ConvexHttpClient(t.target.url, { logger: false });
  c.setAdminAuth(t.target.adminKey);
  return c;
};

export const scenarios = {
  async dataArguments(t) {
    // What the convex package would never send still has to be refused in the reference's words.
    const [ids] = [await steps(t, "setup", [["insert", "dataDocs", { k: "args" }], ["insert", "messages", { channel: "args", body: "x" }]])];
    const id = ids[0], other = ids[1];
    const raw = [];
    for (const op of ["get", "shallowMerge", "replace", "remove"]) {
      const v = op === "get" || op === "remove" ? {} : { value: { k: "args" } };
      for (const a of [{}, { id: 5 }, { id: null }, { id: "" }, { id: "abc" }, { id: NONE }, { id: "!".repeat(32) }, { id: "z".repeat(32) },
        { id, table: "messages" }, { id, table: "never_seen" }, { id, table: "bad name" }, { id, table: "" }, { id, table: "_storage" }, { id: other, table: "dataDocs" }, { id, table: "dataDocs" }])
        if (!(op === "remove" && a.id === id && a.table === "dataDocs")) raw.push(["sys", `1.0/${op}`, J({ ...v, ...a })]);
    }
    raw.push(["sys", "1.0/get", J({ id, isSystem: true, version: "1.52.0" })], ["sys", "1.0/get", J({ id, isSystem: false, version: "nonsense" })]);
    await steps(t, "ids", raw);
    await steps(t, "insert", [{}, { table: "dataDocs" }, { value: {} }, { table: 5, value: {} }, { table: "", value: {} }, { table: "1a", value: {} }, { table: "a-b", value: {} }, { table: "___", value: {} }, { table: "é", value: {} },
      { table: "x".repeat(65), value: {} }, { table: "_storage", value: {} }, { table: "_scheduled_functions", value: {} }, { table: "_tables", value: {} }, { table: "_nope", value: {} },
      { table: "dataDocs", value: null }, { table: "dataDocs", value: [1] }, { table: "bad name", value: 5 }, { table: "dataDocs", value: "s" },
      { table: "dataDocs", value: { $x: 1 } }, { table: "dataDocs", value: { a: { "$y": 1, z: 2 } } }, { table: "dataDocs", value: { "é": 1 } }, { table: "dataDocs", value: { "a\nb": 1 } }, { table: "dataDocs", value: { a: { $integer: "x" } } },
      { table: "dataDocs", value: { a: { $integer: "AAA=" } } }, { table: "dataDocs", value: { a: { $bytes: "*" } } }, { table: "dataDocs", value: { a: { $float: "AAAAAAAA8D8=" } } }, { table: "dataDocs", value: { a: { $undefined: null } } },
      { table: "dataDocs", value: { ["n".repeat(1025)]: 1 } }].map((a) => ["sys", "1.0/insert", J(a)]));
    await steps(t, "patch", [{ value: 5 }, { value: { $undefined: null } }, { value: { k: { $undefined: null } } }, { value: { a: { b: { $undefined: null } } } }, { value: { _id: { $undefined: null } } }, { value: { _creationTime: { $undefined: null } } },
      { value: { _zip: 1 } }, { value: { _zip: { $undefined: null } } }, { value: {} }].map((a) => ["sys", "1.0/shallowMerge", J({ id, ...a })]).concat([["get", id]]));
    await steps(t, "replace", [{ value: 5 }, { value: { k: { $undefined: null } } }, { value: { _zip: 1 } }, { value: { _id: other } }, { value: { _id: 5 } }, { value: { _creationTime: "x" } }, { value: { _creationTime: 1 } }, { value: { ok: 1 } }]
      .map((a) => ["sys", "1.0/replace", J({ id, ...a })]).concat([["get", id]]));
    await steps(t, "normalize", [{}, { table: "dataDocs" }, { table: "bad name", idString: id }, { table: "dataDocs", idString: 5 }, { table: "dataDocs", idString: id }, { table: "never_seen", idString: id }, { table: "_tables", idString: id }, { table: "_storage", idString: id }, { table: "_file_storage", idString: id }]
      .map((a) => ["syncsys", "1.0/db/normalizeId", J(a)]));
    await steps(t, "count", [{}, { table: "bad name" }, { table: "never_seen" }, { table: "_tables" }, { table: "_storage" }, { table: "dataDocs" }].map((a) => ["sys", "1.0/count", J(a)]));
    const scan = (x) => ({ source: { type: "FullTableScan", tableName: "dataDocs", order: null }, operators: [], ...x });
    await steps(t, "stream", [{}, { query: {} }, { query: scan({ source: { type: "Nope" } }) }, { query: scan({ source: { type: "FullTableScan", tableName: "bad name", order: null } }) }, { query: scan({ source: { type: "FullTableScan", tableName: "dataDocs", order: "up" } }) },
      { query: scan({ operators: [{ nope: 1 }] }) }, { query: scan({ operators: [{ limit: -1 }] }) }, { query: scan({ operators: [{ limit: 1.5 }] }) }, { query: scan({ operators: [{ filter: { $nope: 1 } }] }) }, { query: scan({ operators: [{ filter: { $eq: [1] } }] }) },
      { query: scan({ operators: Array(257).fill({ limit: 1 }) }) },
      { query: scan({ source: { type: "IndexRange", indexName: "dataDocs", range: [], order: null } }) }, { query: scan({ source: { type: "IndexRange", indexName: "dataDocs.a.b", range: [], order: null } }) }, { query: scan({ source: { type: "IndexRange", indexName: "dataDocs.b-d", range: [], order: null } }) },
      { query: scan({ source: { type: "IndexRange", indexName: "dataDocs.by_k", range: [{ type: "Between", fieldPath: "k", value: 1 }], order: null } }) }, { query: scan({ source: { type: "IndexRange", indexName: "dataDocs.by_k", range: [{ type: "Eq", fieldPath: "k..x", value: 1 }], order: null } }) }]
      .map((a) => ["stream", J(a)]));
    await steps(t, "stream next", [["sys", "1.0/queryStreamNext", "{}"], ["sys", "1.0/queryStreamNext", J({ queryId: 99999 })], ["syncsys", "1.0/queryCleanup", J({ queryId: 99999 })], ["syncsys", "1.0/queryCleanup", "{}"]]);
    await steps(t, "page", [{}, { query: scan(), cursor: null, pageSize: -1 }, { query: scan(), cursor: null, pageSize: 1.5 }, { query: scan(), cursor: 5, pageSize: 1 }, { query: scan(), cursor: null, pageSize: 1, maximumRowsRead: 0 }, { query: scan(), cursor: null, pageSize: 1, maximumBytesRead: 0 }, { query: scan(), cursor: null, pageSize: 32001 }]
      .map((a) => ["sys", "1.0/queryPage", J(a)]));
    await steps(t, "unknown operation", [["sys", "1.0/nope", "{}"]]);
    await steps(t, "clean", [["delete", id], ["delete", other]]);
  },
  async dataWrites(t) {
    await steps(t, "system fields", [["insert", "dataDocs", { k: "w", v: 1 }], ["get", "@0"], ["patch", "@0", { _id: "@0" }], ["patch", "@0", { _id: "other" }], ["patch", "@0", { _creationTime: "@1._creationTime" }], ["patch", "@0", { _creationTime: 5 }],
      ["replace", "@0", { _id: "@0", _creationTime: "@1._creationTime", k: "w2" }], ["replace", "@0", { _creationTime: 5 }], ["insert", "dataDocs", { _creationTime: 5 }], ["insert", "dataDocs", { _id: "@0" }], ["insert", "dataDocs", { _a: 1, _b: 2, ok: 1 }], ["get", "@0"],
      ["patch", "@0", { v: "@undef", w: { x: 1 } }], ["get", "@0"], ["patch", "@0", { w: { y: "@undef", z: 1 } }], ["get", "@0"], ["patch", "dataDocs", "@0", { v: 9 }], ["patch", "messages", "@0", { v: 9 }], ["replace", "messages", "@0", {}], ["delete", "messages", "@0"], ["get", "messages", "@0"], ["delete", "@0"],
      ["get", "@0"], ["patch", "@0", {}], ["replace", "@0", {}], ["delete", "@0"], ["sys", "1.0/remove", J({ id: NONE })]]);
    await steps(t, "times", [["many", "dataDocs", 0, 5, { k: "times" }], ["times", { table: "dataDocs", index: "by_k", range: [["eq", "k", "times"]] }], ["pluck", "i", { table: "dataDocs", index: "by_creation_time" }], ["each", "delete", { table: "dataDocs" }]]);
    // A table appears with its first document, and only when that commits.
    await steps(t, "new table", [["collect", { table: "dataFresh" }], ["count", "dataFresh"], ["norm", "dataFresh", NONE], ["take", 1, { table: "dataFresh", index: "by_creation_time" }], ["take", 1, { table: "dataFresh", index: "by_id" }],
      ["insert", "dataFresh", { a: 1 }], ["insert", "dataFresh", { a: 2 }], ["pluck", "a", { table: "dataFresh" }], ["pluck", "a", { table: "dataFresh", index: "by_creation_time", order: "desc" }], ["norm", "dataFresh", "@5"], ["count", "dataFresh"], ["get", "@5"], ["patch", "@5", { a: 3 }], ["delete", "@6"], ["pluck", "a", { table: "dataFresh" }]]);
    await steps(t, "new table later", [["pluck", "a", { table: "dataFresh" }], ["count", "dataFresh"], ["take", 1, { table: "dataFresh", index: "by_nope" }]], "qry");
    await steps(t, "failed creation", [["insert", "dataGhost", { a: 1 }], ["fail"]]);
    await steps(t, "ghost", [["count", "dataGhost"], ["take", 1, { table: "dataGhost", index: "by_id" }]], "qry");
    await steps(t, "two tables at once", [["insert", "dataFreshA", { a: 1 }], ["insert", "dataFreshB", { a: "@0" }], ["get", "dataFreshA", "@1"], ["get", "dataFreshB", "@1"]]);
    const both = await Promise.all([1, 2, 3, 4].map((a) => t.http.mutation("data:mut", { steps: [["insert", "dataRace", { a }]] })));
    t.rec("race to create a table", both.length);
    await steps(t, "after the race", [["count", "dataRace"]], "qry");
    await steps(t, "writes in a query", [["insert", "dataDocs", {}], ["sys", "1.0/insert", J({ table: "dataDocs", value: {} })], ["sys", "1.0/remove", J({ id: NONE })]], "qry");
  },
  async dataCommitTs(t) {
    const out = await steps(t, "write", [["insert", "dataTyped", { name: "ts", stamp: "@commitTs" }], ["typeof", "@0"], ["pluck", "name", { table: "dataTyped", index: "by_stamp", range: [["gt", "stamp", 0n]] }], ["insert", "dataDocs", { k: "ts", v: ["@commitTs"], o: { p: { q: "@commitTs" } } }], ["insert", "dataTyped", { name: "@commitTs" }],
      ["insert", "dataTyped", { name: "ts2", stamp: 5n }], ["pluck", "name", { table: "dataTyped", index: "by_stamp", range: [["gt", "stamp", 0n]] }]]);
    await t.try("read", async () => {
      const [a, b, order] = await t.http.query("data:qry", { steps: [["get", out[0]], ["get", out[3]], ["pluck", "name", { table: "dataTyped", index: "by_stamp", range: [["gt", "stamp", 0n]] }]] });
      return [typeof a.stamp, a.stamp > 1600000000000000000n, a.stamp === b.v[0], a.stamp === b.o.p.q, order];
    });
    await steps(t, "patch", [["patch", out[5], { stamp: "@commitTs" }], ["pluck", "name", { table: "dataTyped", index: "by_stamp", range: [["gt", "stamp", 6n]] }], ["patch", out[5], { stamp: 6n }], ["replace", out[0], { name: "ts", stamp: "@commitTs" }]]);
    // A result that holds the placeholder is given the timestamp of the commit it waited for.
    await t.try("returned", async () => { const [id, doc] = await t.http.mutation("data:mut", { steps: [["patch", out[5], { stamp: "@commitTs" }], ["get", out[5]]] }); const [stored] = await t.http.query("data:qry", { steps: [["get", out[5]]] }); return [id, typeof doc.stamp, doc.stamp === stored.stamp]; });
    await steps(t, "clean", [["each", "delete", { table: "dataTyped" }], ["each", "delete", { table: "dataDocs" }]]);
  },
  async dataShapes(t) {
    for (const [kind, ns] of Object.entries({ nestObject: [14, 15, 16, 17, 63, 65], nestArray: [14, 15, 16, 70], array: [8192, 8193], fields: [1000, 1024, 1025], string: [1048000, 1048576, 1100000], bytes: [1048000, 1048576], name: [64, 1024, 1025] }))
      for (const n of ns) await t.try(`${kind} ${n}`, () => t.http.mutation("data:shape", { kind, n }));
  },
  async dataRanges(t) {
    const list = [];
    for (let i = 0; i < 6; i++) list.push(["insert", "dataDocs", { k: i % 2 ? "b" : "a", v: i, o: { p: { q: i } } }]);
    list.push(["insert", "dataDocs", { v: 7 }], ["insert", "dataDocs", { k: "a", v: "s" }]);
    const ids = await steps(t, "setup", list);
    const by = (index, range, x) => ["pluck", "v", { table: "dataDocs", index, range, ...x }];
    const good = [by("by_k_v", []), by("by_k_v", [["eq", "k", "a"]]), by("by_k_v", [["eq", "k", "a"], ["eq", "v", 2]]), by("by_k_v", [["eq", "k", "a"], ["gt", "v", 0], ["lt", "v", 4]]), by("by_k_v", [["eq", "k", "a"], ["gt", "v", 0], ["lt", "v", 4]], { order: "desc" }), by("by_k_v", [["gt", "k", "a"]]), by("by_k_v", [["lte", "k", "a"]]), by("by_k_v", [["lt", "k", "a"]]),
      by("by_k_v", [["eq", "k", "@undef"]]), by("by_k_v", [["gt", "k", "@undef"]]), by("by_k_v", [["eq", "k", "a"], ["gte", "v", 5], ["lt", "v", 1]]), by("by_k_v", [["eq", "k", "a"], ["gt", "v", 2], ["lt", "v", 2]]), by("by_deep", [["eq", "o.p.q", 3]]), by("by_deep", [["eq", "o.p.q", 3], ["eq", "k", "b"], ["gt", "_creationTime", 0]]),
      by("by_k_v", [["eq", "k", "a"], ["eq", "v", 0], ["eq", "_creationTime", 1], ["eq", "_id", "x"]]), by("by_k_v", [["eq", "k", "a"], ["eq", "v", 0], ["gt", "_creationTime", 1]]), by("by_id", [["eq", "_id", ids[2]]]), by("by_id", [["eq", "_id", "nonsense"]]), by("by_id", [["gt", "_id", ids[2]], ["lte", "_id", ids[2]]]), by("by_creation_time", [["gt", "_creationTime", 0]], { order: "desc" }),
      by("by_k", [["eq", "k", { a: [1] }]]), by("by_k_v", [["lt", "v", 1], ["eq", "k", "a"]])];
    const bad = [by("by_k_v", [["eq", "v", 1]]), by("by_k_v", [["eq", "k", 1], ["eq", "k", 2]]), by("by_k_v", [["gt", "k", 1], ["gte", "k", 2]]), by("by_k_v", [["lt", "k", 1], ["lte", "k", 2]]), by("by_k_v", [["gt", "k", 1], ["eq", "k", 2]]), by("by_k_v", [["eq", "k", 1], ["gt", "k", 2]]), by("by_k_v", [["gt", "k", 1], ["lt", "v", 2]]), by("by_k_v", [["lt", "v", 2], ["gt", "k", 1]]),
      by("by_k_v", [["gt", "k", 1], ["eq", "v", 2]]), by("by_k_v", [["eq", "zip", 1]]), by("by_k_v", [["gt", "zip", 1]]), by("by_k_v", [["eq", "_id", "x"]]), by("by_k_v", [["eq", "k", "a"], ["eq", "_creationTime", 5]]), by("by_id", [["eq", "k", "a"]]), by("by_creation_time", [["eq", "_id", "a"]]), by("by_k_v", [["eq", "k", { b: [1n, 1.5, NaN, -0, 1e300, 1e21, 1e-7, null, true, "q\"\n\\é", new Uint8Array([1, 2]).buffer] }], ["eq", "k", 1]]), by("by_k_v", [["gt", "k", "@undef"], ["gt", "k", 1]]),
      by("nope", []), by("by_nope", [["eq", "x", 1]]), by("search_body", []), ["pluck", "v", { table: "messages", index: "search_body", range: [] }], ["pluck", "v", { table: "vectors", index: "by_e", range: [] }], ["pluck", "v", { table: "never_seen", index: "by_x", range: [] }], ["pluck", "v", { table: "dataDocs", index: "_x" }], ["pluck", "v", { table: "dataDocs", index: "by-x" }], ["pluck", "v", { table: "bad name" }], ["pluck", "v", { table: "_tables" }], ["pluck", "v", { table: "_tables", index: "by_id" }], ["pluck", "v", { table: "_modules" }]];
    await steps(t, "good", good, "qry");
    // A zero byte inside a string is where an encoding of keys shows.
    await steps(t, "zero bytes", [...["a", "a\0", "a\0b", "a\0\0", "a\x01", "ab"].map((s, i) => ["insert", "dataDocs", { k: { s }, v: i }]), ...["a", "a\0", "a\0\0", "a\x01"].flatMap((s) => ["eq", "gt", "gte", "lt", "lte"].map((o) => by("by_k_v", [["gte", "k", {}], [o, "k", { s }]].slice(o[0] === "l" ? 0 : 1)))),
      ...["a", "a\0", "a\0b"].map((s, i) => ["insert", "dataBig", { k: s, i }]), ...["a", "a\0"].flatMap((s) => ["eq", "gt", "gte", "lt", "lte"].map((o) => ["pluck", "i", { table: "dataBig", index: "by_k", range: [[o, "k", s]] }])), ["each", "delete", { table: "dataBig" }]]);
    await steps(t, "bad", bad, "qry");
    // The same ranges over documents this very transaction wrote.
    await steps(t, "own", [["patch", ids[0], { v: 3.5 }], ["delete", ids[2]], ["patch", ids[1], { k: "a" }], ["insert", "dataDocs", { k: "a", v: 2.5 }], ...good]);
    await steps(t, "clean", [["each", "delete", { table: "dataDocs" }]]);
  },
  async dataFilters(t) {
    const vs = [undefined, null, 1n, -(2n ** 63n), 2n ** 63n - 1n, 0, -0, 1.5, NaN, Infinity, true, false, "", "a", new Uint8Array([1]).buffer, [1, "x"], { a: { b: 2 } }];
    await steps(t, "setup", vs.map((v, i) => ["insert", "dataDocs", v === undefined ? { i } : { i, v }]));
    const f = (...filters) => ["pluck", "i", { table: "dataDocs", filters }];
    const only = (i, e) => f(["and", ["eq", F("i"), L(i)], e]);
    const X = ["eq", L(1), L(1)];
    const list = [];
    for (const op of ["eq", "neq", "lt", "lte", "gt", "gte"]) for (const x of [null, 1n, 0, NaN, "a", [1], { a: { b: 2 } }]) list.push(f([op, F("v"), L(x)]));
    list.push(f(["eq", F("v"), L("@undef")]), f(["neq", F("v"), F("nope")]), f(["eq", F("v.a.b"), L(2)]), f(["eq", F("v.a.b.c"), L("@undef")]), f(["eq", F("_id"), L("x")]), f(["gt", F("_creationTime"), L(0)]));
    for (const op of ["add", "sub", "mul", "div", "mod"])
      for (const [a, b] of [[5n, 2n], [-5n, 2n], [5, 2], [-5.5, 2], [5n, 2], ["a", 1], [1, "@undef"], [null, true], [5n, 0n], [5, 0], [2n ** 63n - 1n, 2n], [-(2n ** 63n), -1n], [[1], { a: 1 }]]) list.push(only(0, ["eq", [op, L(a), L(b)], L(1)]), only(0, ["gt", [op, L(a), L(b)], L(2)]));
    for (const a of [1n, -(2n ** 63n), 1.5, "a", "@undef", [1n]]) list.push(only(0, ["lt", ["neg", L(a)], L(0)]));
    for (const e of [F("v"), L(1), L("x"), L(null), ["not", L(1)], ["and", L(true), L(5)], ["and", L(false), L(5)], ["or", L(true), L(5)], ["or", L(false), L({ a: [1, 2.5, 3n] })], ["and"], ["or"], ["not", ["and"]], ["not", ["not", L(true)]]]) list.push(only(0, e));
    list.push(f(X, ["lt", F("i"), L(3)]), ["pluck", "i", { table: "dataDocs", filters: [["gt", F("i"), L(3)]], limits: [2] }], ["pluck", "i", { table: "dataDocs", filters: [["gt", F("i"), L(3)]], limits: [5, 2, 3] }], ["pluck", "i", { table: "dataDocs", limits: [0] }], f(["eq", F(""), L(1)]), f(["eq", F("a..b"), L(1)]), f(["eq", F("$a"), L(1)]), f(["eq", F("a b"), L(1)]));
    await steps(t, "filter", list, "qry");
    await t.try("uncaught", () => t.http.query("data:strictQ", { steps: [f(["add", F("v"), L(1)])] }));
    await steps(t, "clean", [["each", "delete", { table: "dataDocs" }]]);
  },
  async dataPages(t) {
    await steps(t, "setup", [["many", "dataDocs", 0, 40, { k: "p" }]]);
    const T = { table: "dataDocs", index: "by_k", range: [["eq", "k", "p"]] };
    const page = (p, a = {}) => t.http.query("data:strictQ", { steps: [["page", p, { ...T, ...a }]] }).then(([r]) => r);
    const brief = (r) => ({ ...r, page: r.page.map((d) => d.i) });
    const p1 = await page({ numItems: 10 });
    t.rec("first", brief(p1));
    const p2 = await page({ numItems: 10, cursor: p1.continueCursor });
    t.rec("second", brief(p2));
    await t.try("same start and end", async () => brief(await page({ numItems: 10, cursor: p1.continueCursor, endCursor: p1.continueCursor })));
    await t.try("fixed end ignores the size", async () => brief(await page({ numItems: 1, endCursor: p2.continueCursor })));
    await t.try("split halves", async () => [brief(await page({ numItems: 10, endCursor: p1.splitCursor })), brief(await page({ numItems: 10, cursor: p1.splitCursor, endCursor: p1.continueCursor }))].map((r) => r.page));
    const last = await page({ numItems: 30, cursor: p1.continueCursor });
    t.rec("exactly to the end", brief(last));
    const over = await page({ numItems: 30, cursor: last.continueCursor });
    t.rec("after the end", brief(over));
    await t.try("past the end", async () => brief(await page({ numItems: 5, cursor: over.continueCursor })));
    await t.try("ends at the end", async () => brief(await page({ numItems: 5, endCursor: over.continueCursor })).page.length);
    for (const n of [0, 1, 2, 3, 40, 41, 100]) await t.try(`numItems ${n}`, async () => { const r = brief(await page({ numItems: n })); return { ...r, page: r.page.length }; });
    for (const n of [-1, 1.5, "x", 32001]) await t.try(`numItems ${n}`, async () => brief(await page({ numItems: n })));
    await t.try("desc", async () => { const a = await page({ numItems: 3 }, { order: "desc" }); return [brief(a), brief(await page({ numItems: 3, cursor: a.continueCursor }, { order: "desc" }))]; });
    await t.try("filter", async () => brief(await page({ numItems: 3 }, { filters: [["eq", ["mod", F("i"), L(7)], L(0)]] })));
    await t.try("filter finds nothing", async () => brief(await page({ numItems: 3 }, { filters: [["eq", F("i"), L(99)]] })));
    await t.try("limit", async () => { const a = await page({ numItems: 3 }, { limits: [5] }); return [brief(a), brief(await page({ numItems: 3, cursor: a.continueCursor }, { limits: [5] }))]; });
    await t.try("limit ends inside the page", async () => { const a = await page({ numItems: 10 }, { limits: [5] }); return [brief(a), brief(await page({ numItems: 10, cursor: a.continueCursor }, { limits: [5] }))]; });
    await t.try("limit equals the page", async () => brief(await page({ numItems: 5 }, { limits: [5] })));
    await t.try("maximumRowsRead", async () => brief(await page({ numItems: 10, maximumRowsRead: 4 })));
    await t.try("maximumRowsRead 1", async () => brief(await page({ numItems: 10, maximumRowsRead: 1 })));
    await t.try("maximumRowsRead equal", async () => brief(await page({ numItems: 10, maximumRowsRead: 10 })));
    await t.try("maximumRowsRead 12", async () => brief(await page({ numItems: 10, maximumRowsRead: 12 })));
    await t.try("maximumRowsRead with filter", async () => brief(await page({ numItems: 10, maximumRowsRead: 8 }, { filters: [["gt", F("i"), L(5)]] })));
    await t.try("maximumRowsRead finds nothing", async () => brief(await page({ numItems: 10, maximumRowsRead: 8 }, { filters: [["gt", F("i"), L(30)]] })));
    await t.try("maximumBytesRead", async () => brief(await page({ numItems: 10, maximumBytesRead: 300 })));
    await t.try("maximumBytesRead 1", async () => brief(await page({ numItems: 10, maximumBytesRead: 1 })));
    for (const [n, a] of Object.entries({ "another range": { range: [["eq", "k", "q"]] }, "another index": { index: "by_k_v" }, "another order": { order: "desc" }, "another filter": { filters: [["eq", F("i"), L(1)]] }, "another table": { table: "dataBig" } }))
      await t.try(`cursor of ${n}`, async () => brief(await page({ numItems: 2, cursor: p1.continueCursor }, a)));
    await t.try("cursor of another query, uncaught", () => t.http.query("db:paginate", { table: "dataDocs", paginationOpts: { numItems: 2, cursor: p1.continueCursor } }));
    for (const c of ["", "garbage", "0123456789abcdef".repeat(4), p1.continueCursor.slice(0, -2)]) await t.try(`bad cursor ${c.length > 64 ? "cut" : c}`, async () => brief(await page({ numItems: 2, cursor: c })));
    await t.try("bad end cursor", async () => brief(await page({ numItems: 2, endCursor: "garbage" })));
    await t.try("missing table", () => page({ numItems: 5 }, { table: "never_seen", index: undefined }));
    await steps(t, "two pages in a query", [["page", { numItems: 1 }, T], ["page", { numItems: 1 }, T]], "qry");
    await steps(t, "two pages in a mutation", [["page", { numItems: 1 }, T], ["page", { numItems: 1 }, T]]);
    await steps(t, "a page in a nested query", [["page", { numItems: 1 }, T], ["nestedQ", [["page", { numItems: 1 }, T]]]], "qry");
    await steps(t, "own writes on a page", [["insert", "dataDocs", { k: "p", i: 100 }], ["page", { numItems: 45 }, T], ["lengthOf", "@1.page"], ["page", { numItems: 45, cursor: p2.continueCursor }, T], ["lengthOf", "@3.page"], ["fail"]]);
    // The reference refuses more than 4 MiB of writes a second, so large ones wait their turn.
    await sleep(1100);
    await t.http.mutation("data:big", { table: "dataBig", n: 9, bytes: 900000 }).catch((e) => t.rec("big", e.message));
    await sleep(1100);
    await t.http.mutation("data:big", { table: "dataBig", n: 11, bytes: 900000 }).catch((e) => t.rec("big 2", e.message));
    await t.try("a page of large documents", async () => { const [r] = await t.http.query("data:qry", { steps: [["page", { numItems: 100, maximumBytesRead: 5000000 }, { table: "dataBig" }]] }); return { ...r, page: r.page?.length }; });
    await t.try("a page over the read limit", async () => { const [r] = await t.http.query("data:qry", { steps: [["page", { numItems: 100 }, { table: "dataBig", filters: [["lt", F("i"), L(3)]] }]] }); return { ...r, page: r.page?.length }; });
    await steps(t, "a scan over the read limit", [["size", { table: "dataBig" }]], "qry");
    for (let i = 0; i < 4; i++) { await sleep(1100); await t.http.mutation("data:clearSome", { table: "dataBig", n: 5 }); }
    await steps(t, "clean", [["each", "delete", { table: "dataDocs" }]]);
  },
  // A page keeps its end when it is run again, so that neighbouring pages never overlap or gap.
  async dataJournal(t) {
    await steps(t, "setup", [["many", "dataDocs", 0, 10, { k: "j" }]]);
    const T = { table: "dataDocs", index: "by_k", range: [["eq", "k", "j"]] };
    const c = new ConvexClient(t.target.url, { webSocketConstructor: WebSocket });
    try {
      const seen = [];
      c.onUpdate("data:watched", { steps: [["page", { numItems: 3 }, { ...T, order: "desc" }]] }, (r) => seen.push(r.out[0]));
      for (let i = 0; !seen.length && i < 200; i++) await sleep(20);
      await t.http.mutation("data:mut", { steps: [["many", "dataDocs", 10, 12, { k: "j" }]] });
      for (let i = 0; seen.length < 2 && i < 200; i++) await sleep(20);
      t.rec("pages", seen.map((r) => ({ ...r, page: r.page.map((d) => d.i) })));
    } finally { await c.close(); }
    await steps(t, "clean", [["each", "delete", { table: "dataDocs" }]]);
  },
  // Which commits make a query run again shows exactly what it is taken to have read.
  async dataReadSets(t) {
    const made = await steps(t, "setup", [["insert", "dataDocs", { k: "r", v: 1 }], ["insert", "dataDocs", { k: "r", v: 2 }], ["insert", "dataDocs", { k: "r", v: 3 }], ["insert", "dataDocs", { k: "s", v: 1 }]]);
    const R = { table: "dataDocs", index: "by_k_v", range: [["eq", "k", "r"]] };
    const watch = { first: [["take", 1, R]], all: [["collect", R]], lastFirst: [["take", 1, { ...R, order: "desc" }]], one: [["get", made[3]]], page: [["page", { numItems: 2 }, R]], none: [["collect", { ...R, range: [["eq", "k", "absent"]] }]], filtered: [["pluck", "v", { ...R, filters: [["eq", F("v"), L(2)]], limits: [1] }]], count: [["count", "dataTyped"]], missing: [["count", "dataLater"]] };
    const c = new ConvexClient(t.target.url, { webSocketConstructor: WebSocket });
    const runs = Object.fromEntries(Object.keys(watch).map((k) => [k, 0]));
    try {
      for (const [k, s] of Object.entries(watch)) c.onUpdate("data:watched", { steps: s }, () => runs[k]++);
      for (let i = 0; Object.values(runs).some((n) => !n) && i < 200; i++) await sleep(20);
      const change = async (label, s) => {
        const before = { ...runs };
        await c.mutation("data:mut", { steps: s });
        await sleep(150);
        t.rec(label, Object.keys(runs).filter((k) => runs[k] !== before[k]));
      };
      await change("insert at the end", [["insert", "dataDocs", { k: "r", v: 9 }]]);
      await change("insert at the start", [["insert", "dataDocs", { k: "r", v: 0 }]]);
      await change("insert in the middle", [["insert", "dataDocs", { k: "r", v: 1.5 }]]);
      await change("change the document that was read by ID", [["patch", made[3], { x: 1 }]]);
      await change("another key", [["insert", "dataDocs", { k: "t", v: 1 }]]);
      await change("the absent one appears", [["insert", "dataDocs", { k: "absent", v: 1 }]]);
      await change("a counted table", [["insert", "dataTyped", { name: "c" }]]);
      await change("the missing table appears", [["insert", "dataLater", {}]]);
    } finally { await c.close(); }
    await steps(t, "clean", [["each", "delete", { table: "dataDocs" }], ["each", "delete", { table: "dataTyped" }]]);
  },
  async dataLimits(t) {
    const all = { table: "dataBig", index: "by_k", range: [["eq", "k", "m"]] };
    await steps(t, "metrics", [["metrics"], ["get", NONE], ["metrics"], ["insert", "dataBig", { k: "m", a: "é" }], ["metrics"], ["collect", all], ["metrics"], ["patch", "@3", { a: 1 }], ["metrics"], ["patch", "@3", { a: 1 }], ["metrics"], ["get", "@3"], ["metrics"], ["delete", "@3"], ["metrics"], ["count", "dataBig"], ["metrics"], ["take", 1, { table: "never_seen" }], ["metrics"]]);
    await steps(t, "rows", [["many", "dataBig", 0, 10, { k: "m" }]]);
    await steps(t, "read metrics", [["take", 3, all], ["metrics"], ["collect", all], ["metrics"], ["page", { numItems: 2 }, all], ["metrics"], ["collect", { ...all, filters: [["eq", F("i"), L(99)]] }], ["metrics"], ["take", 0, all], ["metrics"], ["nestedQ", [["take", 1, all], ["metrics"]]], ["metrics"]], "qry");
    await steps(t, "rolled back metrics", [["insert", "dataBig", { k: "n" }], ["nestedM", [["insert", "dataBig", { k: "n" }], ["insert", "dataBig", { k: "n" }], ["fail"]]], ["metrics"], ["nestedM", [["insert", "dataBig", { k: "n" }]]], ["metrics"], ["nestedQ", [["metrics"]]], ["nestedQ", [["take", 1, all]]], ["metrics"], ["nestedM", [["take", 1, { ...all, order: "desc" }], ["fail"]]], ["metrics"], ["count", "dataBig"]]);
    await steps(t, "many own writes", [["many", "dataBig", 0, 3000, { k: "w" }], ["size", { table: "dataBig", index: "by_k", range: [["eq", "k", "w"]] }], ["each", "patch", { table: "dataBig", index: "by_k", range: [["eq", "k", "w"]] }], ["take", 1, { table: "dataBig", index: "by_k", range: [["eq", "k", "w"]] }], ["each", "delete", { table: "dataBig", index: "by_k", range: [["eq", "k", "w"]] }], ["size", { table: "dataBig", index: "by_k", range: [["eq", "k", "w"]] }]]);
    await sleep(1100);
    await steps(t, "too many writes", [["many", "dataBig", 0, 16001, { k: "x" }], ["metrics"], ["count", "dataBig"]]);
    await sleep(1100);
    await steps(t, "too many bytes written", [["many", "dataBig", 0, 20, { k: "x", pad: "x".repeat(900000) }], ["metrics"], ["count", "dataBig"]]);
    await sleep(1100);
    await steps(t, "queries counted once", [...Array(3).fill(["take", 2, all]), ["metrics"], ["take", 4, all], ["metrics"], ["take", 1, { ...all, order: "desc" }], ["metrics"]], "qry");
    await steps(t, "clean rows", [["each", "delete", { table: "dataBig", index: "by_k", range: [["eq", "k", "m"]] }]]);
  },
  async dataNested(t) {
    const all = { table: "dataDocs", index: "by_k_v" };
    await steps(t, "rollback", [["insert", "dataDocs", { k: "n", v: 1 }], ["nestedM", [["insert", "dataDocs", { k: "n", v: 2 }], ["pluck", "v", all]]], ["nestedM", [["insert", "dataDocs", { k: "n", v: 3 }], ["insert", "dataInner", { a: 1 }], ["pluck", "v", all], ["fail"]]], ["pluck", "v", all], ["count", "dataInner"], ["nestedM", [["nestedM", [["insert", "dataDocs", { k: "n", v: 4 }], ["fail"]]], ["pluck", "v", all]]], ["nestedM", [["sys", "1.0/remove", J({ id: NONE })], ["fail"]]],
      ["patch", "@0", { v: 9 }], ["pluck", "v", all], ["times", { table: "dataDocs" }]]);
    await steps(t, "undo of a patch and a delete", [["take", 1, all], ["nestedM", [["take", 1, all], ["patch", "@0.0._id", { v: 99 }], ["delete", "@0.0._id"], ["pluck", "v", all], ["fail"]]], ["pluck", "v", all]]);
    await steps(t, "clean", [["each", "delete", { table: "dataDocs" }]]);
  },
  async dataValidation(t) {
    const [m, d] = await steps(t, "setup", [["insert", "messages", { channel: "val", body: "x" }], ["insert", "dataDocs", {}]]);
    for (const a of [{ o: {} }, { o: { inner: { list: [{ x: 1 }, { x: "2" }] } } }, { o: { inner: { list: [{ x: 1, y: 2 }] } } }, { o: { inner: { list: [{ x: 1, z: 2 }] } } }, { o: { inner: { list: [{}] } } }, { o: { inner: 5 } }, { r: { [m]: 1 } }, { r: { [d]: 1 } }, { r: { zip: 1 } }, { r: { [m]: "1" } }, { r2: { a: { z: true }, b: { z: 1 } } }, { r2: { a: {} } }, { r2: [] },
      { u: { t: "a" } }, { u: { t: "b", x: 1 } }, { u: { t: "a", x: 1 } }, { u: null }, { u: [1n, 2] }, { u: [1n] }, { u: 5 }, { one: 5 }, { one: "s" }, { lits: 1n }, { lits: 1 }, { lits: 2.5 }, { lit: "other" }, { lit: 5 }, { id: m }, { id: d }, { id: "x" }, { id: NONE }, { id: 5 }, { sid: m }, { sid: "x" }, { any: { a: [1n] } }, { by: new ArrayBuffer(2) }, { by: "AA==" }, { oddKey: "x" }, { oddKey: 1, zz: 1, aa: 2 }, { one: 1, lit: 2 }])
      await t.try(`args ${mask(t.show(a))}`, () => t.http.query("data:deepArgs", a));
    const post = async (args) => { const r = await t.fetch("/api/query", { method: "POST", headers: { "content-type": "application/json" }, body: J({ path: "data:deepArgs", args, format: "convex_encoded_json" }) }); return { status: r.status, body: await r.json() }; };
    for (const a of [[], [{}, {}], [5], ["s"], [null], [{ one: null }]]) await t.try(`positional ${J(a)}`, () => post(a));
    for (const [fn, vs] of Object.entries({ retObject: [{ a: 1 }, { a: "1" }, { a: 1, b: 2 }, { a: 1, c: 2 }, null, undefined], retNull: [null, undefined, 1], retId: [m, d, "x"], retArray: [["a", 1], [null], 5, []] }))
      for (const v of vs) await t.try(`${fn} ${mask(t.show(v) ?? "undefined")}`, () => t.http.query(`data:${fn}`, v === undefined ? {} : { v }));
    const typed = (x) => ["insert", "dataTyped", { name: "n", ...x }];
    await steps(t, "documents", [typed({}), typed({ name: 5 }), typed({ tags: [{ label: "a" }, { label: "b", weight: "x" }] }), typed({ tags: [{ label: "a", zip: 1 }] }), typed({ tags: [{}] }), typed({ meta: { a: 1, b: null } }), typed({ meta: { a: "x" } }), typed({ owner: m }), typed({ owner: d }), typed({ owner: "zip" }), typed({ owner: "@0" }), typed({ file: m }), typed({ state: { kind: "on" } }), typed({ state: { kind: "off", since: 1 } }), typed({ state: { kind: "on", since: 1 } }), typed({ zip: 1 }), typed({ stamp: 1 }), ["insert", "dataTyped", {}],
      ["patch", "@0", { name: 5 }], ["patch", "@0", { name: "@undef" }], ["patch", "@0", { zip: 1 }], ["patch", "@0", { name: "m" }], ["replace", "@0", {}], ["replace", "@0", { name: "r", tags: [] }], ["get", "@0"], ["patch", "@0", { _zip: 1 }], ["insert", "strict", {}], ["insert", "shapes", { kind: "oval" }]]);
    await steps(t, "clean", [["each", "delete", { table: "dataTyped" }], ["delete", m], ["delete", d]]);
  },
  async dataSystemTables(t) {
    const up = await fetch(await t.http.mutation("more:uploadUrl", {}), { method: "POST", body: "data", headers: { "content-type": "text/plain" } });
    const { storageId } = await up.json();
    await steps(t, "files", [["sget", storageId], ["sget", "_storage", storageId], ["get", storageId], ["norm", "_storage", storageId], ["norm", "dataDocs", storageId], ["collect", { table: "_storage", index: "by_id", range: [["eq", "_id", storageId]] }], ["sget", "_scheduled_functions", storageId], ["pluck", "size", { table: "_storage", filters: [["eq", F("_id"), L(storageId)]] }]], "qry");
    await steps(t, "read-only", [["delete", storageId], ["patch", storageId, { a: 1 }], ["replace", storageId, {}], ["insert", "_storage", {}], ["sys", "1.0/insert", J({ table: "_storage", value: {} })]]);
    await t.http.mutation("more:deleteFile", { id: storageId });
    await steps(t, "deleted", [["sget", storageId]], "qry");
  },
  // What the dashboard and the CLI call to show and edit data.
  async dataDashboard(t) {
    const a = admin(t);
    const q = (label, fn, args, show = (x) => x) => t.try(`${label} ${mask(t.show(args))}`, async () => show(await a.query(`_system/${fn}`, args)));
    const m = (label, fn, args) => t.try(`${label} ${mask(t.show(args))}`, () => a.mutation(`_system/${fn}`, args));
    const mark = async () => (await t.http.query("data:qry", { steps: [["collect", { table: "dataBoard" }]] }))[0];
    await m("create", "frontend/createTable:default", { table: "dataBoard" });
    await m("create again", "frontend/createTable:default", { table: "dataBoard" });
    await m("create bad", "frontend/createTable:default", { table: "bad name" });
    await m("create system", "frontend/createTable:default", { table: "_storage" });
    await m("add", "frontend/addDocument:default", { table: "dataBoard", documents: [{ n: 1 }, { n: 2, s: "x" }, { n: 3 }] });
    await m("add none", "frontend/addDocument:default", { table: "dataBoard", documents: [] });
    await m("add bad", "frontend/addDocument:default", { table: "dataTyped", documents: [{ name: "ok" }, { name: 5 }] });
    await m("add too many", "frontend/addDocument:default", { table: "dataBoard", documents: Array(4097).fill({}) });
    await t.try("nothing left of the bad one", () => t.http.query("data:qry", { steps: [["count", "dataTyped"]] }));
    const docs = await mark();
    await q("byId", "frontend/getById:default", { id: docs[0]._id });
    await q("byId bad", "frontend/getById:default", { id: "zip" });
    await q("byIds", "frontend/listById:default", { ids: [{ id: docs[1]._id, tableName: "dataBoard" }, { id: "zip", tableName: "dataBoard" }, { id: docs[1]._id, tableName: "messages" }, { id: docs[1]._id, tableName: "_storage" }] });
    await q("scan", "frontend/listTableScan:default", { table: "dataBoard", limit: 2 });
    await q("scan nothing", "frontend/listTableScan:default", { table: "", limit: 2 });
    for (const tableName of ["dataBoard", "", "never_seen", "bad name", "_storage", "_tables"]) await q("size", "frontend/tableSize:default", { tableName });
    await q("size for the CLI", "cli/tableSize:default", { tableName: "dataBoard" });
    await q("size of all", "frontend/tableSize:sizeOfAllTables", {}, (n) => typeof n);
    await q("watch for the CLI", "cli/queryTable:default", { tableName: "dataBoard" }, (n) => typeof n);
    await q("mapping", "frontend/getTableMapping:default", {}, (map) => ["dataBoard", "messages", "_storage", "_file_storage", "_scheduled_jobs", "_tables"].map((n) => Object.values(map).filter((x) => x === n).length));
    const all = { numItems: 100, cursor: null };
    await q("tables for the CLI", "cli/tables:default", { paginationOpts: all }, (r) => ({ ...r, page: r.page.filter((x) => ["dataBoard", "dataDocs", "never_seen", "_storage", "_tables"].includes(x.name)).map((x) => x.name).sort() }));
    for (const order of ["asc", "desc"]) await q("data for the CLI", "cli/tableData:default", { table: "dataBoard", order, paginationOpts: { ...all, numItems: 2 } });
    await q("system data for the CLI", "cli/tableData:default", { table: "_scheduled_functions", order: "asc", paginationOpts: all }, (r) => r.isDone);
    await q("bad order for the CLI", "cli/tableData:default", { table: "dataBoard", order: "up", paginationOpts: all });
    const enc = (f) => (f === null ? null : Buffer.from(J(f)).toString("base64"));
    const page = (label, filters, table = "dataBoard") => t.try(`page ${label}`, () => a.query("_system/frontend/paginatedTableDocuments:default", { table, filters: enc(filters), paginationOpts: { numItems: 2, cursor: null } }));
    await page("plain", null);
    await page("asc", { clauses: [], order: "asc" });
    await page("empty table", null, "never_seen");
    for (const [op, value] of [["eq", 2], ["neq", 2], ["gt", 1], ["gte", 2], ["lt", 2], ["lte", 2], ["anyOf", [1, 3]], ["noneOf", [1, 3]], ["anyOf", []], ["type", "number"], ["notype", "number"]]) await page(`${op} ${J(value)}`, { clauses: [{ id: "a", field: "n", op, value }] });
    await page("disabled", { clauses: [{ id: "a", field: "n", op: "eq", value: 2, enabled: false }] });
    await page("two", { clauses: [{ id: "a", field: "n", op: "gt", value: 1 }, { id: "b", field: "s", op: "eq", value: "x" }] });
    await page("unset", { clauses: [{ id: "a", field: "s", op: "eq", value: "__undefined__" }] });
    const UNSET = "__CONVEX_PLACEHOLDER_undefined_I23atX0jcndVbFgXoQZffsih7eAqktCyFjgUuAeNBtfr3ySOljPSPSEOPFgprkdBO3zXNiGEJxmJ5ZFPc5C5qKesG80QRPvlJe8vgSxAt9feLTwxTg4PHfVwUaTEJU67FDwldWmTxp1guMPwxQ2jOuhEryTBf3mQ";
    for (const [op, value] of [["eq", UNSET], ["neq", UNSET], ["anyOf", [UNSET, "x"]]]) await page(`really unset ${op}`, { clauses: [{ id: "a", field: "s", op, value }] });
    await page("no field", { clauses: [{ id: "a", op: "eq", value: 2 }] });
    await page("bad value", { clauses: [{ id: "a", field: "n", op: "eq", value: { $integer: "zip" } }] });
    await page("bigint", { clauses: [{ id: "a", field: "n", op: "lt", value: { $integer: "AQAAAAAAAAA=" } }] });
    for (const [label, clauses] of Object.entries({ range: [{ type: "indexRange", enabled: true, lowerOp: "gt", lowerValue: 0, upperOp: "lte", upperValue: 2 }], disabled: [{ type: "indexEq", enabled: false, value: 1 }], "after disabled": [{ type: "indexEq", enabled: false, value: 1 }, { type: "indexEq", enabled: true, value: 1 }], "too many": Array(5).fill({ type: "indexEq", enabled: true, value: 1 }), "range first": [{ type: "indexRange", enabled: true, lowerOp: "gt", lowerValue: 0 }, { type: "indexEq", enabled: true, value: 1 }, { type: "indexEq", enabled: false, value: 1 }] }))
      await page(`index ${label}`, { clauses: [], index: { name: "by_k_v", clauses } }, "dataDocs");
    await page("by ID", { clauses: [{ id: "a", field: "_id", op: "eq", value: docs[0]._id }] });
    await page("by bad ID", { clauses: [{ id: "a", field: "_id", op: "eq", value: "zip" }] });
    await page("index", { clauses: [], index: { name: "by_k", clauses: [{ type: "indexEq", enabled: true, value: "zip" }] } }, "dataDocs");
    await page("index missing", { clauses: [], index: { name: "by_nope", clauses: [] } });
    await m("patch", "frontend/patchDocumentsFields:default", { table: "dataBoard", ids: [docs[0]._id], fields: { n: 10, extra: true } });
    await m("patch all", "frontend/patchDocumentsFields:default", { table: "dataBoard", fields: { all: 1 } });
    await m("patch away", "frontend/patchDocumentsFields:default", { table: "dataBoard", ids: [docs[0]._id], fields: { all: UNSET } });
    await m("patch gone", "frontend/patchDocumentsFields:default", { table: "dataBoard", ids: ["zip"], fields: { all: 1 } });
    await m("patch bad", "frontend/patchDocumentsFields:default", { table: "dataBoard", ids: [docs[0]._id], fields: { _zip: 1 } });
    await m("replace", "frontend/replaceDocument:default", { id: docs[1]._id, document: { n: 20 } });
    await m("replace bad", "frontend/replaceDocument:default", { id: docs[1]._id, document: { _zip: 1 } });
    await m("delete", "frontend/deleteDocuments:default", { toDelete: [{ id: docs[2]._id, tableName: "dataBoard" }] });
    await m("delete gone", "frontend/deleteDocuments:default", { toDelete: [{ id: docs[2]._id, tableName: "dataBoard" }] });
    await m("replace gone", "frontend/replaceDocument:default", { id: docs[2]._id, document: {} });
    await t.try("now", mark);
    await m("clear", "frontend/clearTablePage:default", { tableName: "dataBoard", cursor: null });
    await m("clear again", "frontend/clearTablePage:default", { tableName: "dataBoard", cursor: null });
    await t.try("needs the admin key", () => t.http.query("_system/frontend/tableSize:default", { tableName: "dataBoard" }));
    await q("bad arguments", "frontend/tableSize:default", { tableName: 5 });
    await q("no such function", "frontend/nope:default", {});
    const drop = async (label, body, key = t.target.adminKey) => t.try(`drop ${label}`, async () => { const r = await t.fetch("/api/delete_tables", { method: "POST", headers: { "content-type": "application/json", authorization: `Convex ${key}` }, body: J(body) }); return { status: r.status, body: await r.text() }; });
    await a.mutation("_system/frontend/addDocument:default", { table: "dataBoard", documents: [{ n: 1 }] });
    await drop("without a key", { tableNames: ["dataBoard"] }, "nope");
    await drop("in the schema", { tableNames: ["dataTyped"] });
    await drop("referenced", { tableNames: ["messages"] });
    await drop("bad name", { tableNames: ["bad name"] });
    await drop("system", { tableNames: ["_storage"] });
    await drop("malformed", {});
    await drop("some", { tableNames: ["dataBoard", "never_seen"] });
    await q("size after", "frontend/tableSize:default", { tableName: "dataBoard" });
    await t.try("an ID of the dropped table", () => t.http.query("data:qry", { steps: [["get", docs[0]._id], ["norm", "dataBoard", docs[0]._id]] }));
  },
};

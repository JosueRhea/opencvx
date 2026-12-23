// Streaming export, streaming import and data sync, as Fivetran, Airbyte and other consumers use them.
import http from "node:http";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Commit timestamps do not fit a double. Here they are strings like `@1766000000000000000`.
const parse = (text) => JSON.parse(text.replace(/:(-?\d{16,})(?=[,}])/g, ':"@$1"'));
const print = (v) => JSON.stringify(v).replace(/"@(-?\d+)"/g, "$1");
const add = (ts, n) => `@${BigInt(ts.slice(1)) + BigInt(n)}`;
const isTs = (v) => typeof v === "string" && /^@-?\d+$/.test(v);

// Unlike `fetch` this can send a body with GET.
const send = (url, method, headers, body) => new Promise((resolve, reject) => {
  const req = http.request(url, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }) } }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d));
    res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"], allow: res.headers.allow, text: Buffer.concat(parts).toString() }));
  });
  req.on("error", reject);
  req.end(body);
});
const admin = (t) => async (method, path, body, { key = t.target.adminKey, headers = {} } = {}) => {
  const text = body === undefined ? undefined : typeof body === "string" ? body : print(body);
  const r = await send(t.target.url + path, method, { ...(key ? { authorization: `Convex ${key}` } : {}), ...(text === undefined ? {} : { "content-type": "application/json" }), ...headers }, text);
  const out = { status: r.status, body: r.text };
  try { out.body = parse(r.text); } catch {}
  return out;
};
const write = (t, ...steps) => t.http.mutation("streaming:write", { steps });
// The reference gives up when its own index worker writes at the same moment, and waits only for the index
// of the primary key. A client asks again.
const settled = async (f) => { for (let i = 0; ; i++) { const r = await f(); if (!["OptimisticConcurrencyControlFailure", "IndexBackfillingError"].includes(r.body?.code) || i > 100) return r; await sleep(20); } };
const query = (o) => { const s = new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, isTs(v) ? v.slice(1) : String(v)]))).toString(); return s && `?${s}`; };

// Names each timestamp by its place in the order of all in `v`. Cursors and snapshots lie between commits of
// others, so of them only the presence is compared.
const ranked = (v) => {
  const seen = new Set();
  const walk = (x, f, key) => (isTs(x) ? f(x, key) : Array.isArray(x) ? x.map((y) => walk(y, f, key)) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, walk(y, f, k)])) : x);
  walk(v, (x, key) => (key === "_ts" || key === "ts" ? seen.add(x) : 0, x));
  const order = [...seen].sort((a, b) => (BigInt(a.slice(1)) < BigInt(b.slice(1)) ? -1 : 1));
  return walk(v, (x, key) => (key === "_ts" || key === "ts" ? `<ts ${order.indexOf(x) + 1}>` : "<some ts>"));
};
// The order of documents with one timestamp depends on random IDs.
const tidy = (values) => [...values].sort((a, b) => { const [x, y] = [a, b].map((v) => v._ts ?? v.ts); return x === y ? (print(a).replace(/"[0-9a-z]{31,37}"/g, "") < print(b).replace(/"[0-9a-z]{31,37}"/g, "") ? -1 : 1) : BigInt(x.slice(1)) < BigInt(y.slice(1)) ? -1 : 1; });
const plain = (r) => (r.status === 200 && r.body?.values ? { ...r, body: { ...r.body, values: tidy(r.body.values) } } : r);
const rec = (t, label, r) => t.rec(label, ranked(plain(r)));

const now = async (t) => (await admin(t)("POST", "/api/list_snapshot", { tableName: "streamingNothing" })).body.snapshot;
// Follows the log to its end.
async function follow(t, from, args = {}, via = "POST") {
  const values = [], pages = [];
  for (let cursor = from; ; ) {
    const r = via === "POST" ? await admin(t)("POST", "/api/document_deltas", { cursor, ...args }) : await admin(t)("GET", `/api/document_deltas${query({ cursor, ...args })}`);
    if (r.status !== 200) return { failed: r };
    values.push(...r.body.values);
    // The server's own writes fill pages too, so how many of them are empty is its own affair.
    if (r.body.values.length) pages.push(r.body.values.length);
    if (BigInt(r.body.cursor.slice(1)) < BigInt(cursor.slice(1))) throw new Error("the cursor went back");
    cursor = r.body.cursor;
    if (!r.body.hasMore) return { values: tidy(values), pages, cursor };
  }
}
async function snapshot(t, args = {}) {
  const values = [], pages = [];
  let at, cursor;
  for (;;) {
    const r = await admin(t)("POST", "/api/list_snapshot", { snapshot: at, cursor, ...args });
    if (r.status !== 200) return { failed: r };
    if (at && at !== r.body.snapshot) throw new Error("the snapshot moved");
    at = r.body.snapshot;
    values.push(...r.body.values);
    pages.push(r.body.values.length);
    if (r.body.hasMore !== (r.body.cursor !== null)) throw new Error("hasMore and cursor disagree");
    cursor = r.body.cursor;
    if (!r.body.hasMore) return { values, pages, snapshot: at };
  }
}

const ROUTES = [
  ["GET", "/api/document_deltas"], ["POST", "/api/document_deltas"], ["GET", "/api/list_snapshot"], ["POST", "/api/list_snapshot"],
  ["GET", "/api/json_schemas"], ["GET", "/api/get_table_column_names"], ["GET", "/api/test_streaming_export_connection"],
  ["POST", "/api/data_sync_cursor_from_deltas"], ["GET", "/api/v1/data/list_active_syncs"], ["POST", "/api/v1/data/sync"], ["GET", "/api/v1/data/sync/abc"],
  ["GET", "/api/streaming_import/get_schema"], ["GET", "/api/streaming_import/primary_key_indexes_ready"], ["PUT", "/api/streaming_import/add_primary_key_indexes"],
  ["PUT", "/api/streaming_import/clear_tables"], ["POST", "/api/streaming_import/replace_tables"], ["POST", "/api/streaming_import/import_airbyte_records"],
  ["POST", "/api/streaming_import/apply_fivetran_operations"], ["POST", "/api/streaming_import/fivetran_create_table"], ["POST", "/api/streaming_import/fivetran_truncate_table"],
];
const VALUES = { t: "text", n: 1.5, whole: 123, neg: -0, nan: NaN, inf: Infinity, ninf: -Infinity, big: 12345678901234567n, small: -5n, b: true, nil: null, raw: new Uint8Array([1, 2, 254]).buffer, list: [1, 2n, "x", [null]], o: { a: { b: 1n }, z: new ArrayBuffer(0) }, empty: {}, none: [], tiny: 1e-7, large: 1e300, u: "é\u0001\"\\" };
const FORMATS = [undefined, "json", "convex_json", "convex_encoded_json", "convex_clean_json", "export_json", "", "JSON", "xml"];

export const scenarios = {
  async streamingKeys(t) {
    const go = admin(t);
    for (const [method, path] of ROUTES) {
      const body = method === "GET" ? undefined : {};
      const at = `${method} ${path}`;
      for (const [name, o] of Object.entries({
        none: { key: "" }, wrong: { key: `${t.target.adminKey}0` }, other: { key: "somebody|0123456789" }, text: { key: "nonsense" },
        bearer: { key: "", headers: { authorization: "Bearer abc.def.ghi" } }, odd: { key: "", headers: { authorization: "Basic abc" } },
      })) t.rec(`${at} ${name}`, await go(method, path, body, o));
      t.rec(`${at} nothing given`, plain(await go(method, path, body)).status);
      if (method !== "GET") {
        t.rec(`${at} no body`, await go(method, path));
        t.rec(`${at} no body, no key`, await go(method, path, undefined, { key: "" }));
        t.rec(`${at} broken body`, await go(method, path, "{"));
        t.rec(`${at} broken body, no key`, await go(method, path, "{", { key: "" }));
        t.rec(`${at} plain text`, await go(method, path, "{}", { headers: { "content-type": "text/plain" } }));
        t.rec(`${at} a list`, await go(method, path, "[true]"));
        t.rec(`${at} null`, await go(method, path, "null"));
      }
      const head = await send(t.target.url + path, "DELETE", { authorization: `Convex ${t.target.adminKey}` });
      t.rec(`${at} DELETE`, { status: head.status, allow: head.allow, text: head.text });
    }
    t.rec("connection", await go("GET", "/api/test_streaming_export_connection"));
    t.rec("no such import route", await go("POST", "/api/streaming_import/nothing", {}));
  },

  async streamingDeltas(t) {
    const go = admin(t);
    await write(t, ["clear", "streamingRows"], ["clear", "streamingMore"]);
    const start = await now(t);
    const [a, b] = await write(t, ["insert", "streamingRows", { k: 1 }], ["insert", "streamingRows", { k: 2 }], ["insert", "streamingMore", { k: 3 }], ["patch", "#0", { again: true }]);
    await write(t, ["patch", a, { k: 10 }]);
    await write(t, ["delete", b]);
    await write(t, ["insert", "streamingRows", { short: 1 }], ["delete", "#0"]);
    await write(t, ["replace", a, { k: 11 }], ["insert", "streamingMore", { of: a }]);
    const mine = { selection: { _other: "excluded", "": { _other: "excluded", streamingRows: { _other: "included" }, streamingMore: { _other: "included" } } } };
    const all = await follow(t, start, mine);
    t.rec("all", ranked(all));
    t.rec("one table", ranked(await follow(t, start, { tableName: "streamingRows" })));
    t.rec("one table by GET", ranked(await follow(t, start, { tableName: "streamingRows" }, "GET")));
    t.rec("one table in snake case", ranked(await follow(t, start, { table_name: "streamingMore" })));
    t.rec("one table of a component", ranked(await follow(t, start, { tableName: "streamingRows", component: "" })));
    t.rec("a component", ranked((await follow(t, start, { component: "" })).values.filter((v) => /^streaming(Rows|More)$/.test(v._table))));
    t.rec("no such component", ranked(await follow(t, start, { component: "nothing/here" })));
    t.rec("no such table", ranked(await follow(t, start, { tableName: "streamingNothing" })));
    t.rec("everything", ranked((await follow(t, start)).values.filter((v) => /^streaming(Rows|More)$/.test(v._table))));
    // Every place between two commits is a place to go on from.
    for (const v of [...new Set(all.values.map((v) => v._ts))]) {
      t.rec("from a commit", ranked((await follow(t, v, mine)).values));
      t.rec("from just before a commit", ranked((await follow(t, add(v, -1), mine)).values));
    }
    const end = await go("POST", "/api/document_deltas", { cursor: all.cursor, tableName: "streamingRows" });
    rec(t, "at the end", end);
    // The formats.
    const before = await now(t);
    await write(t, ["insert", "streamingRows", VALUES]);
    for (const format of FORMATS) {
      rec(t, `format ${format}`, await go("POST", "/api/document_deltas", { cursor: before, tableName: "streamingRows", format }));
      rec(t, `format ${format} by GET`, await go("GET", `/api/document_deltas${query({ cursor: before, tableName: "streamingRows", format })}`));
      rec(t, `format ${format} without rows`, await go("POST", "/api/document_deltas", { cursor: before, tableName: "streamingNothing", format }));
    }
    // Cursors nobody has given out.
    // How far back the log goes depends on when it was last swept: for a very old cursor there are rows or this error.
    const old = (cursor, r) => t.rec(cursor, r.status === 200 ? "old" : r.body.code === "InvalidWindowToReadDocuments" && r.body.message.includes(`from timestamp ${BigInt(cursor.match(/\d+/)[0]) + 1n}, which is older than the database’s retention window.`) ? "old" : r);
    for (const cursor of [undefined, null, 0, 1, -1, 1.5, "5", "abc", true, "@9223372036854775807", "@9223372036854775808", "@1000000000000000000"]) {
      const old_one = [0, 1, "@1000000000000000000"].includes(cursor), say = (l, r) => (old_one || (cursor === "5" && l.endsWith("GET")) ? old(l, r) : rec(t, l, r));
      say(`cursor ${cursor}`, await go("POST", "/api/document_deltas", { cursor, tableName: "streamingRows" }));
      if (cursor !== null) say(`cursor ${cursor} by GET`, await go("GET", `/api/document_deltas${query({ cursor, tableName: "streamingRows" })}`));
    }
    const future = await go("POST", "/api/document_deltas", { cursor: add(await now(t), 3_600_000_000_000), tableName: "streamingRows" });
    rec(t, "a cursor in the future", future);
    // Long pages: a commit is never cut, and nothing is lost or repeated.
    const long = await now(t);
    await write(t, ["fill", "streamingMany", 300]);
    for (let i = 0; i < 3; i++) await write(t, ["fill", "streamingMany", 50]);
    await write(t, ["fill", "streamingMany", 1]);
    const many = await follow(t, long, { tableName: "streamingMany" });
    t.rec("many", { count: many.values.length, different: new Set(many.values.map((v) => v._id)).size, pages: many.pages });
    const again = await go("POST", "/api/document_deltas", { cursor: long, tableName: "streamingMany" });
    t.rec("a big commit is whole", { n: again.body.values.length, more: again.body.hasMore, commits: new Set(again.body.values.map((v) => v._ts)).size, last: again.body.values.at(-1)._ts === again.body.cursor });
    await write(t, ["clear", "streamingMany"]);
    const gone = await follow(t, many.cursor, { tableName: "streamingMany" });
    t.rec("all gone", { count: gone.values.length, deleted: gone.values.every((v) => v._deleted), keys: Object.keys(gone.values[0]).sort() });
  },

  async streamingSnapshot(t) {
    const go = admin(t);
    await write(t, ["clear", "streamingRows"], ["clear", "streamingMore"], ["clear", "streamingMany"]);
    rec(t, "an empty table", await go("POST", "/api/list_snapshot", { tableName: "streamingRows" }));
    rec(t, "no such table", await go("POST", "/api/list_snapshot", { tableName: "streamingNothing" }));
    rec(t, "no such table by GET", await go("GET", "/api/list_snapshot?tableName=streamingNothing"));
    const [a] = await write(t, ["insert", "streamingRows", { k: 1 }], ["insert", "streamingRows", { k: 2 }], ["insert", "streamingMore", { k: 3 }]);
    await write(t, ["patch", a, { k: 5 }]);
    const both = { selection: { _other: "excl", "": { _other: "excl", streamingRows: { _other: "incl" }, streamingMore: { _other: "incl" } } } };
    const first = await snapshot(t, both);
    t.rec("two tables", ranked({ values: tidy(first.values), pages: [...first.pages].sort() }));
    t.rec("a table", ranked(plain({ status: 200, body: await snapshot(t, { tableName: "streamingRows" }) })));
    rec(t, "a table by GET", await go("GET", "/api/list_snapshot?tableName=streamingRows"));
    t.rec("in the order of IDs", first.values.filter((v) => v._table === "streamingRows").every((v, i, xs) => !i || xs[i - 1]._id < v._id));
    // The snapshot stays as it was.
    await write(t, ["delete", a], ["insert", "streamingMore", { k: 4 }]);
    const old = await snapshot(t, { ...both, snapshot: first.snapshot });
    t.rec("the same snapshot later", print(old) === print(first));
    t.rec("a new one", ranked(tidy((await snapshot(t, both)).values)));
    rec(t, "the snapshot by GET", await go("GET", `/api/list_snapshot${query({ snapshot: first.snapshot, tableName: "streamingRows" })}`));
    // What is written after a snapshot is in the log after it.
    t.rec("and the log from there", ranked(await follow(t, first.snapshot, both)));
    // The pages of a long table.
    for (let i = 0; i < 5; i++) await write(t, ["fill", "streamingMany", 500]);
    const long = await snapshot(t, { tableName: "streamingMany" });
    t.rec("long", { n: long.values.length, different: new Set(long.values.map((v) => v._id)).size, pages: long.pages });
    const page = await go("POST", "/api/list_snapshot", { tableName: "streamingMany" });
    const { cursor } = page.body;
    t.rec("a cursor's keys", Object.keys(JSON.parse(cursor)).sort());
    const next = await go("GET", `/api/list_snapshot${query({ snapshot: page.body.snapshot, cursor, tableName: "streamingMany" })}`);
    t.rec("the next page by GET", { n: next.body.values.length, more: next.body.hasMore, after: next.body.values[0]._id > page.body.values.at(-1)._id });
    const other = await go("POST", "/api/list_snapshot", { snapshot: page.body.snapshot, cursor, tableName: "streamingRows" });
    // Its table comes before or after this one, by chance.
    t.rec("a cursor of another table", { status: other.status, code: other.body.code });
    const without = await go("POST", "/api/list_snapshot", { cursor, tableName: "streamingMany" });
    t.rec("a cursor without its snapshot", { status: without.status, n: without.body.values?.length });
    for (const bad of ["", "x", "{}", '{"tablet":"x","id":"y"}', JSON.stringify({ ...JSON.parse(cursor), id: "nonsense" }), JSON.stringify({ ...JSON.parse(cursor), tablet: "nonsense" }), 5]) rec(t, `cursor ${bad.toString().replace(JSON.parse(cursor).id, "ID").replace(JSON.parse(cursor).tablet, "TABLET")}`, await go("POST", "/api/list_snapshot", { cursor: bad, tableName: "streamingMany" }));
    // Snapshots nobody has given out.
    for (const s of [0, 1, -1, 1.5, "5", "abc", null, "@1000000000000000000", "@9223372036854775807", "@9223372036854775808"]) {
      const r = await go("POST", "/api/list_snapshot", { snapshot: s, tableName: "streamingRows" });
      rec(t, `snapshot ${s}`, s === null && r.status === 200 ? { status: 200 } : r);
      if (s !== null) rec(t, `snapshot ${s} by GET`, await go("GET", `/api/list_snapshot${query({ snapshot: s, tableName: "streamingRows" })}`));
    }
    const far = await go("POST", "/api/list_snapshot", { snapshot: add(first.snapshot, 3_600_000_000_000), tableName: "streamingRows" });
    t.rec("a snapshot in the future", { status: far.status, body: { ...far.body, message: far.body.message?.replace(/\d{16,}/, "<ts>") } });
    await write(t, ["clear", "streamingRows"], ["insert", "streamingRows", VALUES]);
    for (const format of FORMATS) {
      rec(t, `format ${format}`, await go("POST", "/api/list_snapshot", { tableName: "streamingRows", format }));
      rec(t, `format ${format} by GET`, await go("GET", `/api/list_snapshot${query({ tableName: "streamingRows", format })}`));
    }
  },

  async streamingSelection(t) {
    const go = admin(t);
    await write(t, ["clear", "streamingRows"], ["clear", "streamingMore"]);
    const start = await now(t);
    const [gone] = await write(t, ["insert", "streamingRows", { a: 1, b: { c: 2 }, z: null }], ["insert", "streamingMore", { a: 3, b: 4 }]);
    await write(t, ["delete", gone], ["insert", "streamingRows", { a: 5, b: 6 }]);
    const only = (tables, rest = "excluded") => ({ _other: "excluded", "": { ...tables, _other: rest } });
    const X = "excluded", I = "included";
    const list = {
      everything: { _other: I }, nothing: { _other: X }, "root excluded": { _other: I, "": X }, "root excluded, short": { _other: I, "": "excl" }, "nothing of root": { _other: X, "": { _other: X } },
      "all of root": only({}, I), "one table": only({ streamingRows: { _other: I } }), "all but one": only({ streamingRows: X }, I), "both": only({ streamingRows: { _other: I }, streamingMore: { _other: "incl" } }),
      "without a column": only({ streamingRows: { _other: I, a: X } }), "some columns": only({ streamingRows: { _other: X, _id: I, a: I } }), "a column that is not there": only({ streamingRows: { _other: X, _id: I, nope: I } }),
      "only the ID": only({ streamingRows: { _other: X, _id: I } }), "without the time": only({ streamingRows: { _other: I, _creationTime: X } }),
      "without the ID": only({ streamingRows: { _other: I, _id: X } }), "the ID left out": only({ streamingRows: { _other: X, a: I } }), "no columns": only({ streamingRows: { _other: X } }),
      "a table that is not there": only({ streamingNothing: { _other: I } }), "a component that is not there": { _other: X, "a/b": { _other: I } },
      "a bad component": { _other: X, "a b": { _other: I } }, "a bad table": only({ "a b": { _other: I } }), "a system table": only({ _storage: { _other: I } }), "a bad column": only({ streamingRows: { _other: I, "$a": X } }), "an odd column": only({ streamingRows: { _other: I, "a b": X } }), "a bad table, excluded": only({ "1x": X }),
      "no _other": {}, "no _other for tables": { _other: X, "": {} }, "no _other for columns": only({ streamingRows: {} }), "a table included by word": only({ streamingRows: I }), "a component included by word": { _other: X, "": I }, "a wrong word": { _other: "maybe" }, "a list": [], "a text": "excluded", "a number": 5, "null": null, "a wrong column": only({ streamingRows: { _other: I, a: "maybe" } }), "a deep column": only({ streamingRows: { _other: I, "b.c": X } }),
    };
    const mine = (r) => { const rows = r.body?.values?.filter((v) => /^streaming(Rows|More)$/.test(v._table ?? v.table)); return r.status === 200 ? tidy(rows) : r; };
    for (const [name, selection] of Object.entries(list)) {
      const d = await go("POST", "/api/document_deltas", { cursor: start, selection });
      t.rec(`deltas: ${name}`, ranked(mine(d)));
      const all = await snapshot(t, { selection });
      t.rec(`snapshot: ${name}`, ranked(all.failed ?? mine({ status: 200, body: all })));
      const s = await go("POST", "/api/data_sync_cursor_from_deltas", { cursor: start, selection });
      t.rec(`cursor: ${name}`, s.status === 200 ? { status: 200, keys: Object.keys(s.body), type: typeof s.body.cursor } : s);
      const y = await go("POST", "/api/v1/data/sync", { selection });
      t.rec(`sync: ${name}`, y.status === 200 ? 200 : y);
    }
    // Both ways to say it, and things that say nothing.
    for (const more of [{ tableName: "streamingRows", selection: list.nothing }, { tableName: "streamingRows", table_name: "streamingMore" }, { tableName: 5 }, { tableName: null }, { tableName: "a b" }, { tableName: "_storage" }, { tableName: "" }, { component: "a b", tableName: "streamingRows" }, { component: null, tableName: "streamingRows" }, { component: 5, tableName: "streamingRows" }, { component: 5 }, { component: "a b" }, { tablename: "streamingRows" }]) {
      t.rec(`deltas with ${JSON.stringify(more)}`, ranked(mine(await go("POST", "/api/document_deltas", { cursor: start, ...more }))));
      if (!more.selection && !Object.values(more).includes(null)) t.rec(`deltas with ${JSON.stringify(more)} by GET`, ranked(mine(await go("GET", `/api/document_deltas${query({ cursor: start, ...more })}`))));
    }
    t.rec("a selection by GET", ranked(mine(await go("GET", `/api/document_deltas${query({ cursor: start, selection: JSON.stringify(list.nothing) })}`))));
    t.rec("twice by GET", ranked(mine(await go("GET", `/api/document_deltas${query({ cursor: start })}&cursor=5`))));
    t.rec("a wrong percent by GET", ranked(mine(await go("GET", `/api/document_deltas${query({ cursor: start })}&tableName=%zz`))));
  },

  async streamingComponents(t) {
    const go = admin(t);
    const name = "streamingPart";
    const start = await now(t);
    const put = async (table, rows, path = name) => (await go("POST", `/api/import?tableName=${table}&componentPath=${path}&format=jsonLines&mode=replace`, rows.map((r) => JSON.stringify(r) + "\n").join(""), { headers: { "content-type": "text/plain" } })).status;
    t.rec("import", await put("things", [{ a: 1 }, { a: 2 }]));
    t.rec("import below", await put("inner", [{ b: 1 }], `${name}/deep`));
    await write(t, ["insert", "streamingRows", { root: true }]);
    const of = (component, tables = { _other: "included" }) => ({ selection: { _other: "excluded", [component]: tables } });
    for (const [label, args] of Object.entries({ component: { component: name }, table: { component: name, tableName: "things" }, "table of the root": { tableName: "things" }, "other table": { component: name, tableName: "inner" }, selection: of(name), below: of(`${name}/deep`), "not mounted": of("deep"), column: of(name, { _other: "included", things: { _other: "included", a: "excluded" } }) })) {
      t.rec(`deltas ${label}`, ranked(await follow(t, start, args)));
      const s = await snapshot(t, args);
      t.rec(`snapshot ${label}`, ranked(s.failed ?? tidy(s.values)));
    }
    const columns = (await go("GET", "/api/get_table_column_names")).body.byComponent;
    t.rec("columns", [columns[name], columns[`${name}/deep`]]);
    const y = await go("POST", "/api/v1/data/sync", of(name));
    rec(t, "sync", { status: y.status, body: { ...y.body, syncId: "<id>", pagination: "<p>" } });
    // Replaced: another table under the same name.
    const middle = await now(t);
    t.rec("replace", await put("things", [{ a: 9 }]));
    t.rec("deltas over a replacement", ranked(await follow(t, middle, { component: name })));
    t.rec("deltas over both", ranked(await follow(t, start, { component: name })));
    t.rec("snapshot after a replacement", ranked(tidy((await snapshot(t, { component: name })).values)));
    const s = await go("POST", "/api/list_snapshot", { snapshot: middle, component: name });
    t.rec("snapshot before a replacement", ranked(s.status === 200 ? tidy(s.body.values) : s));
    const z = await go("POST", "/api/v1/data/sync", { ...of(name), cursor: y.body.pagination.nextCursor });
    rec(t, "sync over a replacement", { status: z.status, body: { ...z.body, syncId: "<id>", pagination: "<p>" } });
  },

  async streamingSchemas(t) {
    const go = admin(t);
    // Tables of other scenarios may have shapes that cannot be exported, and one is enough to fail.
    const { "": names } = (await go("GET", "/api/get_table_column_names")).body.byComponent;
    t.rec("clear", await go("PUT", "/api/streaming_import/clear_tables", { tableNames: names.map((n) => n.name) }));
    const get = async (q = {}) => { const r = await go("GET", `/api/json_schemas${query(q)}`); return r.status === 200 ? { status: 200, body: (q.byComponent ? r.body[""] : r.body).streamingShape } : r; };
    const columns = async () => (await go("GET", "/api/get_table_column_names")).body.byComponent[""].filter((c) => c.name === "streamingShape");
    t.rec("empty", await get());
    t.rec("empty columns", await columns());
    t.rec("no rows, every table", Object.keys((await go("GET", "/api/json_schemas")).body).filter((n) => n.startsWith("streaming")).sort());
    const [a] = await write(t, ["insert", "streamingShape", VALUES]);
    for (const format of FORMATS) t.rec(`one row, ${format}`, await get({ format }));
    t.rec("columns", await columns());
    for (const q of [{ deltaSchema: true }, { deltaSchema: false }, { includeExportSizes: true }, { byComponent: true }, { byComponent: true, deltaSchema: true, includeExportSizes: true, format: "export_json" }]) t.rec(`with ${JSON.stringify(q)}`, await get(q));
    for (const q of ["deltaSchema=1", "deltaSchema=", "byComponent=yes", "delta_schema=true", "deltaSchema=true&deltaSchema=true"]) { const r = await go("GET", `/api/json_schemas?${q}`); t.rec(`query ${q}`, r.status === 200 ? r.body.streamingShape : r); }
    const show = async (label, ...docs) => {
      await write(t, ["clear", "streamingShape"], ...docs.map((d) => ["insert", "streamingShape", d]));
      t.rec(label, await get());
    };
    const [m] = await write(t, ["insert", "streamingMore", {}]);
    await show("optional", { a: 1 }, { a: 2, b: "x" }, { b: 5 });
    await show("numbers", { a: 1, b: 1.5, c: NaN, d: [NaN], e: 1n }, { a: Infinity, b: 2, c: 3, d: [1], e: null });
    await show("IDs", { a: m, b: a, c: [m], d: m }, { a: m, b: "text", c: ["x y"], d: "word" });
    await show("arrays", { a: [], b: [[]], c: [1, "x"], d: [{ x: 1 }, { y: 2 }] }, { a: [], b: [[1]], c: [], d: [] });
    await show("inner objects", { o: { x: 1 } }, { o: { y: "z" } }, { o: 5 }, { o: { x: null, y: "w" } });
    await show("records inside", { o: { "a b": 1 }, p: Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`f${i}`, i])) });
    await show("many words", ...Array.from({ length: 20 }, (_, i) => ({ w: `word${i}`, v: i % 2 ? `w${i}` : i })));
    await show("a changed row", { a: 1 });
    const [row] = await t.http.query("streaming:all", { table: "streamingShape" });
    await write(t, ["replace", row._id, { b: true }]);
    t.rec("after the change", await get());
    // Tables whose documents are not simply objects need the schema.
    await write(t, ["clear", "streamingShape"]);
    await write(t, ["insert", "streamingShape", { "a b": 1 }]);
    t.rec("a record without fields in the schema", await get({ deltaSchema: true }));
    t.rec("columns of a record", await columns());
    await write(t, ["clear", "streamingShape"], ["insert", "streamingTyped", { name: "x", data: { a: 1 } }]);
    for (const format of [undefined, "convex_json", "export_json"]) { const r = await go("GET", `/api/json_schemas${query({ format })}`); t.rec(`typed, ${format}`, r.status === 200 ? r.body.streamingTyped : r); }
    const wide = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`f${i}`, i]));
    t.rec("import wide", (await go("POST", "/api/import?tableName=streamingFree&format=jsonLines&mode=replace", JSON.stringify(wide) + "\n", { headers: { "content-type": "text/plain" } })).status);
    t.rec("a table without a schema", await go("GET", "/api/json_schemas"));
    t.rec("clear the free one", await go("PUT", "/api/streaming_import/clear_tables", { tableNames: ["streamingFree", "streamingTyped"] }));
    await write(t, ["insert", "streamingUnion", { a: { x: 1 } }], ["insert", "streamingUnion", { b: "c" }]);
    // More than 64 fields are a record for the shapes, so that the schema has to say it.
    const id = (await write(t, ["insert", "streamingWide", { ...wide, name: "x" }]))[0];
    for (const q of [undefined, "convex_json", "convex_encoded_json", "export_json"].flatMap((format) => [{ format }, { format, deltaSchema: true }])) { const r = await go("GET", `/api/json_schemas${query(q)}`); t.rec(`from the schema, ${JSON.stringify(q)}`, r.status === 200 ? r.body.streamingWide : r); }
    t.rec("sizes with a schema", (await go("GET", "/api/json_schemas?includeExportSizes=true")).body.streamingWide?.documentCount);
    t.rec("columns from the schema", (await go("GET", "/api/get_table_column_names")).body.byComponent[""].filter((c) => c.name === "streamingWide"));
    await write(t, ["delete", id], ["insert", "streamingWideInner", wide]);
    t.rec("a union of objects inside", await go("GET", "/api/json_schemas"));
    await write(t, ["clear", "streamingWideInner"], ["insert", "streamingWideUnion", wide]);
    t.rec("a union of objects", await go("GET", "/api/json_schemas"));
    await write(t, ["clear", "streamingWideUnion"]);
    const u = await go("GET", "/api/json_schemas"); t.rec("a union that has a shape", u.status === 200 ? u.body.streamingUnion : u);
    await write(t, ["clear", "streamingUnion"]);
  },

  async streamingSync(t) {
    const go = admin(t);
    await write(t, ["clear", "streamingRows"], ["clear", "streamingMore"], ["clear", "streamingMany"]);
    const [a, b] = await write(t, ["insert", "streamingRows", { k: 1 }], ["insert", "streamingRows", { k: 2, big: 5n, raw: new ArrayBuffer(2), nan: NaN }], ["insert", "streamingMore", { k: 3 }]);
    const pick = (...names) => ({ _other: "excluded", "": { _other: "excluded", ...Object.fromEntries(names.map((n) => [n, { _other: "included" }])) } });
    const masked = (r) => (r.status !== 200 ? r : { status: 200, body: { ...r.body, syncId: r.body.syncId.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<uuid>"), truncates: [...r.body.truncates].sort((x, y) => (x.table < y.table ? -1 : 1)), values: tidy(r.body.values), pagination: { hasMore: r.body.pagination.hasMore, nextCursor: typeof r.body.pagination.nextCursor } } });
    const sync = async (label, args, o) => { const r = await go("POST", "/api/v1/data/sync", args, o); if (label) t.rec(label, ranked(masked(r))); return r; };
    // Applies pages as a consumer does until everything is there.
    const consume = async (label, selection, cursor, copy = new Map()) => {
      let status, id;
      const truncated = [];
      for (let n = 0; n < 50; n++) {
        const r = await sync(undefined, { cursor, selection });
        if (r.status !== 200) return t.rec(label, r);
        for (const x of r.body.truncates) { truncated.push(x.table); for (const [k, v] of copy) if (v.table === x.table && v.component === x.component) copy.delete(k); }
        for (const v of r.body.values) v.deleted ? copy.delete(v.value._id) : copy.set(v.value._id, v);
        if (id && id !== r.body.syncId) throw new Error("the sync got another ID");
        ({ syncId: id, status: { type: status } } = r.body);
        cursor = r.body.pagination.nextCursor;
        if (status === "upToDate") break;
      }
      t.rec(label, ranked({ status, truncated: truncated.sort(), copy: tidy(copy.values()) }));
      return { cursor, copy, id };
    };
    const one = await sync("the first page of one table", { selection: pick("streamingRows") });
    const about = async (id) => { const r = await go("GET", `/api/v1/data/sync/${id}`); return ranked({ ...r, body: { ...r.body, syncId: r.body.syncId === id, lastUpdated: typeof r.body.lastUpdated } }); };
    t.rec("a sync that exists", await about(one.body.syncId));
    await sync("the second page", { selection: pick("streamingRows"), cursor: one.body.pagination.nextCursor });
    await sync("no tables", { selection: pick("streamingNothing") });
    await sync("nothing at all", { selection: { _other: "excluded" } });
    const s = await consume("two tables", pick("streamingRows", "streamingMore"));
    t.rec("its progress", await about(s.id));
    await write(t, ["patch", a, { k: 11 }], ["delete", b]);
    await write(t, ["insert", "streamingMore", { k: 12 }]);
    const s2 = await consume("changes", pick("streamingRows", "streamingMore"), s.cursor, s.copy);
    t.rec("the same sync", s2.id === s.id);
    const s3 = await consume("a table less", pick("streamingMore"), s2.cursor, s2.copy);
    await write(t, ["patch", a, { k: 13 }]);
    const s4 = await consume("the table again", pick("streamingRows", "streamingMore"), s3.cursor, s3.copy);
    await consume("an old cursor again", pick("streamingRows", "streamingMore"), s.cursor, new Map());
    for (let i = 0; i < 4; i++) await write(t, ["fill", "streamingMany", 500]);
    const s5 = await sync(undefined, { selection: pick("streamingRows", "streamingMore", "streamingMany"), cursor: s4.cursor });
    t.rec("a table more", { status: s5.body.status.type, truncates: s5.body.truncates });
    // Names of clients that are part of the ID.
    for (const client of ["fivetran-export-1.0.0", "fivetran-import-1.0.0", "airbyte-export-1.0.0", "airbyte-export-0.0.1", "npm-1.17.0", "streaming-export-1.0.0"]) {
      const r = await go("POST", "/api/v1/data/sync", { selection: pick("streamingNothing") }, { headers: { "convex-client": client } });
      t.rec(`client ${client}`, r.status === 200 ? r.body.syncId.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, "<uuid>") : r);
    }
    // The list, newest first.
    const list = (q) => go("GET", `/api/v1/data/list_active_syncs${query(q)}`);
    const first = await list({ limit: 2 });
    t.rec("two of the list", { status: first.status, n: first.body.syncs.length, more: first.body.pagination.hasMore, cursor: typeof first.body.pagination.nextCursor, keys: Object.keys(first.body.syncs[0]).sort(), order: first.body.syncs[0].lastUpdated >= first.body.syncs[1].lastUpdated });
    const second = await list({ limit: 2, cursor: first.body.pagination.nextCursor });
    t.rec("two more", { n: second.body.syncs.length, others: !second.body.syncs.some((x) => first.body.syncs.some((y) => x.syncId === y.syncId)) });
    const whole = await list({});
    t.rec("mine is in the list", whole.body.syncs.some((x) => x.syncId === s.id));
    for (const limit of [0, 1, 100, 101, -1, "x", ""]) { const r = await list({ limit }); t.rec(`limit ${limit}`, r.status === 200 ? { status: 200, n: Math.min(r.body.syncs.length, 1) } : r); }
    for (const cursor of ["", "nonsense"]) t.rec(`list cursor ${cursor}`, await list({ cursor }));
    for (const id of ["nothing", "00000000-0000-4000-8000-000000000000", "a%2Fb", "%20"]) t.rec(`sync ${id}`, await go("GET", `/api/v1/data/sync/${id}`));
    // Cursors.
    for (const cursor of ["", "nonsense", 5, null, `${s.cursor}0`, s.cursor.slice(0, -2), s.cursor.toUpperCase()]) await sync(`cursor ${typeof cursor === "string" && cursor.length > 9 ? "damaged" : cursor}`, { cursor, selection: pick("streamingRows") });
    await sync("no selection but a wrong one", { selection: null });
    // From the log.
    const ts = await now(t);
    await write(t, ["patch", a, { k: 14 }]);
    const c = await go("POST", "/api/data_sync_cursor_from_deltas", { cursor: ts, selection: pick("streamingRows", "streamingMore") });
    t.rec("from the log", { status: c.status, keys: Object.keys(c.body) });
    await consume("on from there", pick("streamingRows", "streamingMore"), c.body.cursor);
    // Below what the log keeps the answer depends on when it was last swept, so 0 and 1 are not asked for.
    for (const cursor of [undefined, null, -1, 1.5, "5", "@9223372036854775807", "@9223372036854775808", add(ts, 3_600_000_000_000)]) t.rec(`from ${isTs(cursor) && cursor.startsWith("@17") ? "the future" : cursor}`, await go("POST", "/api/data_sync_cursor_from_deltas", { cursor, selection: pick("streamingRows") }));
  },

  async streamingAirbyte(t) {
    const go = admin(t), at = "/api/streaming_import/";
    const rows = async (table) => (await t.http.query("streaming:all", { table })).map((r) => ({ ...r, _id: "<id>", _creationTime: 0 }));
    await write(t, ["clear", "streamingRows"], ["clear", "streamingImport"]);
    const put = (label, tables, messages) => settled(() => go("POST", `${at}import_airbyte_records`, { tables, messages })).then((r) => t.rec(label, r));
    const append = { jsonSchema: {} }, dedup = { primaryKey: [["id"]], jsonSchema: {} };
    const msg = (tableName, ...data) => data.map((d) => ({ tableName, data: d }));
    await put("nothing", {}, []);
    await put("append", { streamingRows: append }, msg("streamingRows", { a: 1, _b: 2, "c d": 3, "é": 4, "1x": [{ "$y": 1 }], nil: null, list: [1, 2.5, "x"], deep: { _z: { "": 1 } } }));
    t.rec("appended", await rows("streamingRows"));
    await put("null for a key", { streamingRows: { primaryKey: null, jsonSchema: 5 } }, msg("streamingRows", { again: 1 }));
    await put("no stream", { streamingMore: append }, msg("streamingRows", { a: 1 }));
    await put("an empty key", { streamingRows: { primaryKey: [], jsonSchema: {} } }, msg("streamingRows", { a: 1 }));
    await put("an empty path", { streamingRows: { primaryKey: [[]], jsonSchema: {} } }, msg("streamingRows", { a: 1 }));
    await put("a bad path", { streamingRows: { primaryKey: [["a b"]], jsonSchema: {} } }, msg("streamingRows", { a: 1 }));
    await put("no schema", { streamingRows: {} }, msg("streamingRows", { a: 1 }));
    await put("no index", { streamingRows: dedup }, msg("streamingRows", { id: 1 }));
    await put("an array", { streamingRows: append }, msg("streamingRows", [1]));
    await put("a number", { streamingRows: append }, msg("streamingRows", 1));
    await put("duplicates", { streamingRows: append }, msg("streamingRows", { "a b": 1, source_a_b: 2, _x: 1, source_x: 2, source_source_x: 3 }));
    await put("too many duplicates", { streamingRows: append }, msg("streamingRows", { _x: 1, source_x: 2, source_source_x: 3, source_source_source_x: 4, source_source_source_source_x: 5 }));
    await put("odd names", { "my table!": append, _sys: append }, [...msg("my table!", { a: 1 }), ...msg("_sys", { a: 2 })]);
    await put("no name", { "": append }, msg("", { a: 1 }));
    await put("special values", { streamingRows: append }, msg("streamingRows", { n: { $integer: "BQAAAAAAAAA=" } }));
    t.rec("rows", await rows("streamingRows"));
    await write(t, ["clear", "streamingRows"]);
    for (const name of ["_Big", "_a--b__c", "_a.b-", "_ x ", "_-_", "_", "__", "_9", "_a'b", "_camelCase", "Ünder", "ß", "æ", "Straße Łódź", "_ñ_Ñ", "x\u00a0y", "\ttab", "$", "$$", "_" + "x".repeat(60), "_" + "x".repeat(1100), "_id", "_creationTime"]) await put(`field ${name.length > 99 ? "long" : name}`, { streamingRows: append }, msg("streamingRows", { [name]: 1 }));
    t.rec("odd fields", (await rows("streamingRows")).map((r) => Object.keys(r).filter((k) => !["_id", "_creationTime"].includes(k))));
    t.rec("odd tables", [await rows("source_my_table").catch((e) => e.message.slice(0, 40)), await rows("source_sys").catch((e) => e.message.slice(0, 40))]);
    // Indexes.
    const index = (label, indexes) => settled(() => go("PUT", `${at}add_primary_key_indexes`, { indexes })).then((r) => t.rec(label, r));
    const ready = (tables, o) => go("GET", `${at}primary_key_indexes_ready`, { tables }, o);
    const wait = async (tables) => { for (let i = 0; i < 400; i++) { const r = await ready(tables); if (r.status !== 200 || r.body.indexesReady) return r; await sleep(25); } return "never ready"; };
    t.rec("not there yet", await ready(["streamingImport"]));
    t.rec("ready without tables", await ready([]));
    t.rec("ready without a body", await go("GET", `${at}primary_key_indexes_ready`));
    t.rec("ready with something else", await go("GET", `${at}primary_key_indexes_ready`, {}));
    await index("no indexes", {});
    for (const [name, key] of Object.entries({ "an empty key": [], "an empty path": [[]], "a bad name": [["a b"]], "a system name": [["_id"]], "a repeated path": [["a"], ["a"]], "the time": [["_creationTime"]], "many": Array.from({ length: 17 }, (_, i) => [`f${i}`]) })) await index(name, { streamingImport: key });
    await index("a key", { streamingImport: [["id"]] });
    t.rec("ready", await wait(["streamingImport"]));
    await index("the same key", { streamingImport: [["id"]] });
    t.rec("still ready", await wait(["streamingImport"]));
    await index("a table that is new", { streamingFresh: [["a", "b"], ["c"]] });
    t.rec("ready too", await wait(["streamingFresh", "streamingImport"]));
    t.rec("one is missing", await ready(["streamingFresh", "streamingMore"]));
    const shown = await go("GET", "/api/get_indexes");
    t.rec("in the list of indexes", shown.body.indexes?.filter((i) => /^streaming(Import|Fresh)$/.test(i.table)) ?? shown);
    // Rows with a key.
    await put("insert", { streamingImport: dedup }, msg("streamingImport", { id: 1, name: "one" }, { id: 2 }, { id: 1, name: "uno" }));
    t.rec("inserted", await rows("streamingImport"));
    await put("the same again", { streamingImport: dedup }, msg("streamingImport", { id: 1, name: "uno" }));
    await put("replace and delete", { streamingImport: dedup }, msg("streamingImport", { id: 2, name: "two", _ab_cdc_lsn: 5, _ab_cdc_deleted_at: null }, { id: 1, _ab_cdc_deleted_at: "today" }));
    t.rec("replaced and deleted", await rows("streamingImport"));
    await put("delete what is not there", { streamingImport: dedup }, msg("streamingImport", { id: 3, _ab_cdc_deleted_at: "today" }));
    await put("no value", { streamingImport: dedup }, msg("streamingImport", { name: "x" }));
    await put("null for a value", { streamingImport: dedup }, msg("streamingImport", { id: null }));
    await put("against the schema", { streamingImport: dedup }, msg("streamingImport", { id: 4 }, { id: 5, name: 6 }));
    await put("another key than the index", { streamingImport: { primaryKey: [["name"]], jsonSchema: {} } }, msg("streamingImport", { id: 7, name: "two" }));
    t.rec("after all", await rows("streamingImport"));
    await put("a path", { streamingFresh: { primaryKey: [["a", "b"], ["c"]], jsonSchema: {} } }, msg("streamingFresh", { a: { b: 1 }, c: 2 }, { a: { b: 1 }, c: 2, d: 3 }));
    t.rec("one row", await rows("streamingFresh"));
    await index("other fields", { streamingImport: [["name"]] });
    t.rec("ready again", await wait(["streamingImport"]));
    // Many rows at once.
    await put("many", { streamingImport: append }, msg("streamingImport", ...Array.from({ length: 1200 }, (_, i) => ({ id: 1000 + i }))));
    t.rec("how many", (await rows("streamingImport")).length);
    // Clearing.
    for (const names of [["streamingImport"], ["streamingFresh", "streamingFresh"], ["streamingUnheard"], [], ["_x"], [""], "x"]) t.rec(`clear ${JSON.stringify(names)}`, await settled(() => go("PUT", `${at}clear_tables`, { tableNames: names })));
    t.rec("cleared", await rows("streamingImport"));
    t.rec("the index is still there", await wait(["streamingImport"]));
    for (const body of [{ tableNames: {} }, { TableNames: {} }, { table_names: {} }, { _tableNames: {} }, { _tableNames: { a: "b" } }, { tableNames: { a: "b" } }]) t.rec(`replace ${JSON.stringify(body)}`, await go("POST", `${at}replace_tables`, body));
    const schema = (await go("GET", `${at}get_schema`)).body;
    t.rec("the schema", { ...schema, tables: schema.tables.filter((x) => x.tableName.startsWith("streaming")) });
    await t.cli("deploy again", ["deploy", "--typecheck", "disable", "-y"]);
    t.rec("the index is still there after a push", await wait(["streamingImport"]));
  },

  async streamingFivetran(t) {
    const go = admin(t), at = "/api/streaming_import/";
    const rows = async (table) => (await t.http.query("streaming:all", { table })).map((r) => ({ ...r, _id: "<id>", _creationTime: 0 }));
    const apply = (label, list) => settled(() => go("POST", `${at}apply_fivetran_operations`, list)).then((r) => t.rec(label, r));
    const op = (operation, table, row) => ({ table, operation, row });
    const create = (label, tableDefinition) => settled(() => go("POST", `${at}fivetran_create_table`, { tableDefinition })).then((r) => t.rec(label, r));
    const cut = (label, body) => settled(() => go("POST", `${at}fivetran_truncate_table`, body)).then((r) => t.rec(label, r));
    const T = "streamingFivetran", P = "_fivetran_by_primary_key", S = "_fivetran_by_synced";
    const table = (indexes, tableName = T, more = {}) => ({ tableName, indexes, documentType: { type: "any" }, ...more });
    const pk = { indexDescriptor: P, fields: ["fivetran.deleted", "id"] }, synced = { indexDescriptor: S, fields: ["fivetran.deleted", "fivetran.synced"] };
    await apply("nothing", []);
    await apply("no table", [op("Upsert", T, { id: 1 })]);
    await apply("a wrong operation", [op("Insert", T, { id: 1 })]);
    await apply("a bad table", [op("Upsert", "a b", { id: 1 })]);
    await apply("a bad row", [op("Upsert", T, 5)]);
    for (const row of ["x", null, [1], true, 1.5, { $integer: "BQAAAAAAAAA=" }, { a: { $integer: 5 } }, { "é": 1 }, { a: [{ $x: 1 }] }, { $commitTs: null }, { a: { $commitTs: null } }]) await apply(`a row ${JSON.stringify(row)}`, [op("Upsert", T, row)]);
    await apply("no row", [{ table: T, operation: "Upsert" }]);
    await cut("cut no table, softly", { tableName: "streamingNever", deleteType: "SoftDelete" });
    await cut("cut no table before", { tableName: "streamingNever", deleteType: "HardDelete", deleteBefore: "2025-01-01T00:00:00Z" });
    await create("no indexes", table([]));
    await create("an index of a user", table([{ indexDescriptor: "by_id_and_more", fields: ["id"] }]));
    await create("no index for the key", table([synced]));
    await create("create", table([pk, synced]));
    await create("create again", table([pk, synced]));
    await create("nothing", undefined);
    await create("a bad name", table([pk], "a b"));
    await create("a wrong type", table([pk], T, { documentType: { type: "nonsense" } }));
    const f = (synced, deleted = false, more = {}) => ({ synced, deleted, ...more });
    await apply("insert", [op("Upsert", T, { id: 1, a: "x", fivetran: f(1000) }), op("Upsert", T, { id: 2, a: "y", fivetran: f(2000, false, { columns: { _z: 1 } }) }), op("Upsert", T, { id: 3, big: { $integer: "BQAAAAAAAAA=" }, fivetran: f(3000) })]);
    t.rec("inserted", await rows(T));
    await apply("upsert", [op("Upsert", T, { id: 1, b: 1, fivetran: f(1500) })]);
    await apply("update", [op("Update", T, { id: 2, b: 2, fivetran: { synced: 2500 } })]);
    await apply("update without fivetran", [op("Update", T, { id: 3, b: 3 })]);
    t.rec("updated", await rows(T));
    await apply("update nothing", [op("Upsert", T, { id: 9, fivetran: f(1) }), op("Update", T, { id: 8 })]);
    await apply("delete", [op("HardDelete", T, { id: 1 })]);
    await apply("delete nothing", [op("HardDelete", T, { id: 1 })]);
    await apply("no value", [op("Upsert", T, { a: 1 })]);
    await apply("softly deleted", [op("Upsert", T, { id: 4, fivetran: f(4000, true) }), op("Upsert", T, { id: 4, fivetran: f(4001, true) })]);
    t.rec("rows", await rows(T));
    await cut("cut softly before", { tableName: T, deleteType: "SoftDelete", deleteBefore: "1970-01-01T00:00:02.600Z" });
    t.rec("cut", await rows(T));
    await cut("cut before", { tableName: T, deleteType: "HardDelete", deleteBefore: "1970-01-01T01:00:03.500+01:00" });
    t.rec("cut more", await rows(T));
    await cut("a wrong date", { tableName: T, deleteType: "HardDelete", deleteBefore: "yesterday" });
    await cut("a wrong type", { tableName: T, deleteType: "Delete" });
    await cut("a wrong name", { tableName: "_x", deleteType: "SoftDelete" });
    await apply("more", [op("Upsert", T, { id: 5, fivetran: f(5000) }), op("Upsert", T, { id: 6, fivetran: f(6000) })]);
    await cut("cut softly", { tableName: T, deleteType: "SoftDelete" });
    t.rec("all marked", await rows(T));
    await cut("cut all", { tableName: T, deleteType: "HardDelete", deleteBefore: null });
    t.rec("empty", await rows(T));
    // Without soft deletes, and with indexes of another kind.
    const U = "streamingFivetranHard";
    await create("create without soft deletes", table([{ indexDescriptor: P, fields: ["id", "sub.key"] }, { indexDescriptor: S, fields: ["fivetran.synced"] }], U));
    await apply("fill it", [1, 2, 3].map((id) => op("Upsert", U, { id, sub: { key: "k" }, fivetran: { synced: id * 1000 } })));
    await apply("a missing inner value", [op("Upsert", U, { id: 4, sub: {} })]);
    await cut("cut it before", { tableName: U, deleteType: "HardDelete", deleteBefore: "1970-01-01T00:00:02Z" });
    t.rec("cut it", await rows(U));
    await create("wrong fields", table([{ indexDescriptor: P, fields: ["id"] }, { indexDescriptor: S, fields: ["other"] }], U));
    await cut("cut by the wrong fields", { tableName: U, deleteType: "SoftDelete" });
    await create("only a key", table([{ indexDescriptor: P, fields: ["id"] }], "streamingFivetranBare"));
    await cut("cut without the index", { tableName: "streamingFivetranBare", deleteType: "SoftDelete" });
    await create("with the time in the index", table([{ indexDescriptor: P, fields: ["id", "_creationTime"] }], "streamingFivetranBare2"));
    const shown = await go("GET", "/api/get_indexes");
    t.rec("in the list of indexes", shown.body.indexes?.filter((i) => i.table.startsWith("streamingFivetran")) ?? shown);
  },

  // What a consumer sees when tables and components go away under its cursor.
  async streamingGone(t) {
    const go = admin(t), T = "streamingTemp", K = "streamingTempKeep";
    const put = async (table, rows, mode = "replace", path) => { const r = await go("POST", `/api/import?tableName=${table}&format=jsonLines&mode=${mode}${path ? `&componentPath=${path}` : ""}`, rows.map((r) => JSON.stringify(r) + "\n").join(""), { headers: { "content-type": "text/plain" } }); return r.status === 200 ? 200 : r; };
    const drop = (...tableNames) => settled(() => go("POST", "/api/delete_tables", { tableNames, componentId: null }));
    const mine = { selection: { _other: "excluded", "": { _other: "excluded", [T]: { _other: "included" }, [K]: { _other: "included" } } } };
    const sync = async (label, cursor) => { const r = await go("POST", "/api/v1/data/sync", { ...mine, cursor }); rec(t, label, r.status === 200 ? { status: 200, body: { ...r.body, syncId: "<id>", pagination: "<p>" } } : r); return r.body.pagination?.nextCursor; };
    const start = await now(t);
    t.rec("import", [await put(T, [{ a: 1 }, { a: 2 }]), await put(K, [{ b: 1 }])]);
    let cursor;
    // Which table comes first is chance.
    const both = [];
    for (let i = 0; i < 3; i++) { const r = await go("POST", "/api/v1/data/sync", { ...mine, cursor }); both.push(...r.body.values.map((v) => ({ table: v.table, a: v.value.a, b: v.value.b }))); cursor = r.body.pagination.nextCursor; }
    t.rec("both tables", both.sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1)));
    const first = await snapshot(t, mine);
    const [doc] = first.values.filter((v) => v._table === T && v.a === 1);

    // Deleted, then there again with the same ID.
    const middle = await now(t);
    await write(t, ["delete", doc._id]);
    t.rec("again", await put(T, [{ _id: doc._id, _creationTime: doc._creationTime, a: 3 }], "append"));
    const over = await follow(t, middle, mine);
    t.rec("a document that comes back", ranked(over));
    t.rec("it is the same", over.values?.every((v) => v._id === doc._id));
    cursor = await sync("sync over it", cursor);
    // The table goes.
    const before = await now(t);
    t.rec("drop", await drop(T));
    t.rec("deltas over a dropped table", ranked(await follow(t, start, mine)));
    t.rec("deltas after it was dropped", ranked(await follow(t, before, mine)));
    t.rec("the snapshot before", ranked(tidy((await snapshot(t, { ...mine, snapshot: before })).values ?? [])));
    t.rec("the snapshot now", ranked(tidy((await snapshot(t, mine)).values ?? [])));
    cursor = await sync("sync without the table", cursor);
    t.rec("it comes back", await put(T, [{ a: 7 }]));
    for (let i = 0; i < 3; i++) cursor = await sync(`sync with the new table ${i}`, cursor);
    t.rec("deltas with the new table", ranked(await follow(t, before, mine)));
    t.rec("drop both", await drop(T, K));
    cursor = await sync("sync of nothing", cursor);
    // A component goes.
    const C = "streamingTempPart", part = { component: C };
    t.rec("import into a component", await put("things", [{ a: 1 }], "replace", C));
    const there = await now(t);

    t.rec("deltas of the component", ranked(await follow(t, start, part)));

    const at = await go("POST", "/api/list_snapshot", { snapshot: there, ...part });
    t.rec("snapshot of the component", ranked(plain(at).body.values));
  },

  // Pages that are full because of their bytes, and requests that do not fit into one transaction.
  async streamingLarge(t) {
    const go = admin(t), at = "/api/streaming_import/", append = { jsonSchema: {} };
    await write(t, ["clear", "streamingMany"], ["clear", "streamingRows"]);
    const start = await now(t);
    const big = (n, size) => Array.from({ length: n }, (_, i) => ({ tableName: "streamingMany", data: { i, s: "x".repeat(size) } }));
    const put = (label, messages, table = "streamingMany") => settled(() => go("POST", `${at}import_airbyte_records`, { tables: { [table]: append }, messages })).then((r) => t.rec(label, r));
    await put("20 MB", big(24, 850_000));
    const all = await follow(t, start, { tableName: "streamingMany" });
    t.rec("all of them", { n: all.values?.length, different: new Set(all.values?.map((v) => v.i)).size });
    const s = await snapshot(t, { tableName: "streamingMany" });
    t.rec("in a snapshot", { n: s.values?.length, different: new Set(s.values?.map((v) => v.i)).size });
    await put("too large a row", big(1, 1_100_000));
    const empty = () => settled(() => go("PUT", `${at}clear_tables`, { tableNames: ["streamingMany"] }));
    t.rec("clear the large ones", await empty());
    await put("more rows than a mutation may write", Array.from({ length: 16_500 }, (_, i) => ({ tableName: "streamingMany", data: { i } })));
    t.rec("how many", (await snapshot(t, { tableName: "streamingMany" })).values.length);
    t.rec("clear", await empty());
    const num = async (label, text) => t.rec(label, await settled(() => go("POST", `${at}import_airbyte_records`, `{"tables":{"streamingRows":{"jsonSchema":{}}},"messages":[{"tableName":"streamingRows","data":{"n":${text}}}]}`)));
    for (const n of ["9007199254740993", "-0", "-0.0", "1e400", "123456789012345678901234567890", "1e-400", '{"a":1,"a":2}']) await num(`number ${n}`, n);
    for (const depth of [120, 124, 125, 126, 127, 130, 5000]) t.rec(`nested ${depth}`, await settled(() => go("POST", `${at}import_airbyte_records`, `{"tables":{"streamingRows":{"jsonSchema":{}}},"messages":[{"tableName":"streamingRows","data":{"n":${"[".repeat(depth)}1e400${"]".repeat(depth)}}}]}`)));
    for (const depth of [122, 123, 124, 130]) for (const [open, close] of [["[", "]"], ['{"a":', "}"]]) t.rec(`nested ${open} ${depth}`, await settled(() => go("POST", `${at}import_airbyte_records`, `{"tables":{"streamingRows":{"jsonSchema":{}}},"messages":[{"tableName":"streamingRows","data":{"n":${open.repeat(depth)}1${close.repeat(depth)}}}]}`)));
    for (const depth of [123, 124, 130]) t.rec(`nested Fivetran ${depth}`, await go("POST", `${at}apply_fivetran_operations`, `[{"table":"streamingRows","operation":"Upsert","row":{"a":${"[".repeat(depth)}1${"]".repeat(depth)}}}]`));
    const odd = { null: null, number: 5, list: [1], "bad integer": { n: { $integer: "x" } }, "short integer": { n: { $integer: "AA==" } }, "number integer": { n: { $integer: 5 } }, "bad bytes": { n: { $bytes: "*" } }, "bad float": { n: { $float: "AAAAAAAA8D8=" } }, "a set": { n: { $set: [] } }, "a map": { n: { $map: [] } }, "unknown special": { n: { $x: 1 } }, "special name": { $x: 1, y: 2 }, "long list": { n: Array(8193).fill(0) }, "wide row": Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`f${i}`, i])), "wide object": { n: Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`f${i}`, i])) }, "long name": { ["n".repeat(1025)]: 1 }, "deep document": { n: JSON.parse("[".repeat(62) + "]".repeat(62)) }, "deeper document": { n: JSON.parse("[".repeat(63) + "]".repeat(63)) }, "a set in a list": { n: [{ $set: [1] }] }, "empty name": { "": 1 }, "name with a control": { "a\u0001": 1 }, "own time": { _creationTime: 5 }, "own id": { _id: "x" } };
    for (const [label, data] of Object.entries(odd)) {
      t.rec(`Airbyte ${label}`, await go("POST", `${at}import_airbyte_records`, JSON.stringify({ tables: { streamingRows: { jsonSchema: {} } }, messages: [{ tableName: "streamingRows", data }] })));
      t.rec(`Fivetran ${label}`, await go("POST", `${at}apply_fivetran_operations`, JSON.stringify([{ table: "streamingRows", operation: "Upsert", row: data }])));
    }
    t.rec("a number of Fivetran", await go("POST", `${at}apply_fivetran_operations`, '[{"table":"streamingRows","operation":"Upsert","row":{"a":[1,{"b":-1e400}]}}]'));
    t.rec("numbers", (await t.http.query("streaming:all", { table: "streamingRows" })).map((r) => (Object.is(r.n, -0) ? "-0" : r.n)));
    const cut = (deleteBefore) => settled(() => go("POST", `${at}fivetran_truncate_table`, { tableName: "streamingNever", deleteType: "HardDelete", deleteBefore })).then((r) => t.rec(`cut before ${deleteBefore}`, r));
    for (const d of ["9999-12-31T23:59:59Z", "0001-01-01T00:00:00Z", "1600-01-01T00:00:00Z", "2025-01-01 00:00:00Z", "2025-01-01t00:00:00z", "2016-12-31T23:59:60Z", "2025-01-01T00:00:00.123456789123Z", "2025-01-01T00:00:00-00:00", "2025-01-01T00:00:00+24:00", "2025-01-01T00:00:00", "2025-13-01T00:00:00Z", "2025-02-30T00:00:00Z", "2025-01-01T25:00:00Z", "2025-01-01T00:00:00Zx", "", " 2025-01-01T00:00:00Z", "2025-1-01T00:00:00Z", "+2025-01-01T00:00:00Z", "2025-01-01T00:00:00.Z", "2025-01-01T00:00Z", "2025-01-01", "25-01-01T00:00:00Z", "-0001-01-01T00:00:00Z", "12025-01-01T00:00:00Z", "+12025-01-01T00:00:00Z", "2025-01-1T0:0:0Z", "2025-01-01T 00:00:00Z", "2025-01-01  00:00:00Z", "2025-01-01T00:00:00 Z", "2025-01-01T00:00:00 +01:00", "2025-01-01T00:00:00+0100", "2025-01-01T00:00:00+01", "2025-01-01T00:00:00+1:00", "2025-01-01T00:00:00+01:60", "2025-01-01T00:00:00UTC", "2025-01-01T00:00:00Z ", "2025 -01-01T00:00:00Z", "2025- 01-01T00:00:00Z", "2025-01-01T00:00:60Z", "2025-01-01T00:00:61Z", "2025-01-01T24:00:00Z", "2025-01-01T00:60:00Z", "2025-001-01T00:00:00Z", "2025-01-01X00:00:00Z", "99999999999999999999-01-01T00:00:00Z", "+262142-12-31T00:00:00Z", "+262143-12-31T00:00:00Z", "2025-02-29T00:00:00Z", "2025-00-01T00:00:00Z", "2025-01-00T00:00:00Z", "2025-01-32T00:00:00Z", "yesterday", "2025-01-01T00:00:00−01:00", "2025", "2025-", "2025-01-01T", "2025-01-01T00:00:00", "2025-01-01T00:00:00+", "2025-01-01T00:00:00+0", "2025-01-01T00:00:00.123", "2025-01-01T00:00:00.1x"]) await cut(d);
    // The next scenario would find the budget of writes for a second used up.
    await sleep(1500);
  },
};

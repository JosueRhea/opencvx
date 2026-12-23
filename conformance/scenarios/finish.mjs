import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
// What the first wave left open.
const call = (t) => async (kind, path, args = {}, key = t.target.adminKey, more = {}) => {
  const r = await t.fetch(`/api/${kind}`, { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Convex ${key}` } : {}) }, body: JSON.stringify({ path, args, format: "json", ...more }) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};

// A push made by hand, as in deploy.mjs.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const table = (tableName, documentType, stagedDocumentType, more = {}) => ({ tableName, indexes: [], stagedDbIndexes: [], searchIndexes: [], stagedSearchIndexes: [], vectorIndexes: [], stagedVectorIndexes: [], documentType, stagedDocumentType, ...more });
const field = (x, optional = false) => ({ fieldType: typeof x === "string" ? { type: x } : x, optional });
const obj = (fields) => ({ type: "object", value: Object.fromEntries(Object.entries(fields).map(([k, x]) => [k, field(...[x].flat())])) });
const any = { type: "any" };
const pusher = (t) => {
  const go = async (method, url, body) => {
    const r = await t.fetch(url, { method, headers: { "content-type": "application/json", authorization: `Convex ${t.target.adminKey}` }, body: body && JSON.stringify(body) });
    const text = await r.text();
    try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
  };
  const key = { adminKey: t.target.adminKey };
  const code = [{ path: "fin.js", source: `export const q = Object.assign((x) => x, { isQuery: true, isPublic: true, exportArgs: () => '{"type":"any"}', exportReturns: () => '{"type":"any"}', invokeQuery: async () => "1", _handler: () => 1 });
export const w = Object.assign((x) => x, { isMutation: true, isPublic: true, exportArgs: () => '{"type":"any"}', exportReturns: () => '{"type":"any"}', invokeMutation: async (s) => { const [{ op, args }] = JSON.parse(s); return Convex.asyncSyscall(op, JSON.stringify(args)); }, _handler: () => 1 });
export const list = Object.assign((x) => x, { isQuery: true, isPublic: true, exportArgs: () => '{"type":"any"}', exportReturns: () => '{"type":"any"}', invokeQuery: async (s) => {
  const [{ index }] = JSON.parse(s), { queryId } = JSON.parse(Convex.syscall("1.0/queryStream", JSON.stringify({ query: { source: { type: "IndexRange", indexName: index, range: [], order: "asc" }, operators: [] } })));
  for (const out = []; ; ) { const { value, done } = JSON.parse(await Convex.asyncSyscall("1.0/queryStreamNext", JSON.stringify({ queryId }))); if (done) return JSON.stringify(out); out.push(value.k); }
}, _handler: () => 1 });`, environment: "isolate" }];
  const body = (tables, schemaValidation = true) => ({ ...key, dryRun: false, functions: "convex/", componentDefinitions: [], nodeDependencies: [], appDefinition: { definition: null, dependencies: [], changedModules: code, unchangedModuleHashes: [], udfServerVersion: "1.52.0", schema: tables && { path: "schema.js", environment: "isolate", source: `export default { export: () => ${JSON.stringify(JSON.stringify({ tables, schemaValidation }))} };` } } });
  const start = (tables, validate) => go("POST", "/api/deploy2/start_push", body(tables, validate));
  const wait = (s) => go("POST", "/api/deploy2/wait_for_schema", { ...key, schemaChange: s.body.schemaChange, timeoutMs: 10000, dryRun: false });
  const finish = async (s) => { const r = await go("POST", "/api/deploy2/finish_push", { ...key, startPush: s.body, dryRun: false }); return r.status === 200 ? { status: 200, schemaDiff: r.body.componentDiffs[""].schemaDiff } : r; };
  const whole = async (label, tables, validate) => {
    const s = await start(tables, validate);
    if (s.status !== 200) return t.rec(`${label}: start`, s);
    const w = await wait(s);
    t.rec(`${label}: wait`, w);
    if (w.body.type === "complete") t.rec(`${label}: finish`, await finish(s));
  };
  const evaluate = async (tables, validate) => { const r = await go("POST", "/api/deploy2/evaluate_schema", body(tables, validate)); return r.status === 200 ? r.body.componentSchemaEvaluations[""] : r; };
  // Writes with the pushed code, which has no other functions.
  const write = async (op, args) => (await go("POST", "/api/mutation", { path: "fin:w", args: { op: `1.0/${op}`, args }, format: "json" })).body.value;
  const db = { insert: async (table, value) => (await write("insert", { table, value }))._id, patch: (id, value) => write("shallowMerge", { id, value }), remove: (id) => write("remove", { id }) };
  return { db, go, start, wait, finish, whole, evaluate };
};
// What the CLI says about indexes on their way depends on how long they take.
const quiet = async (t, f) => {
  const { rec } = t;
  t.rec = (label, value) => rec(label, value.code);
  try { await f(); } finally { t.rec = rec; }
};
const restore = (t) => quiet(t, () => t.cli("restore the app", ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]));

export const scenarios = {
  // Validators that are only tried, while another one is enforced.
  async finishStaged(t) {
    const { db, go, start, wait, finish, whole, evaluate } = pusher(t);
    const sys = async (path) => (await call(t)("query", `_system/frontend/getSchemas:${path}`)).body.value;
    // How much was counted depends on whether documents were read or statistics were enough.
    const settled = async (counts) => { for (let i = 0; ; i++) { const xs = await sys("stagedSchemaValidationProgress"); if (i === 200 || !xs.some((x) => x.state.state === "pending")) return counts ? xs : xs.map(({ tableName, state }) => ({ tableName, state })); await sleep(50); } };
    const insert = (doc) => db.insert("finStage", doc);
    await whole("code", null);
    const ids = [];
    for (const doc of [{ a: "x", n: 1 }, { a: "y", n: 2 }, { a: "z", n: 3 }]) ids.push(await insert(doc));
    const strict = obj({ a: "string", n: "number" }), wide = { type: "union", value: [strict, obj({ a: "string", n: "string" })] }, other = obj({ a: "string", n: ["number", true] }), wrong = obj({ a: "string", n: { type: "union", value: [1, 2].map((value) => ({ type: "literal", value })) } });
    await whole("bad staged type", [table("finStage", any, { type: "string" })]);
    await whole("unread staged type", [table("finStage", any, { type: "nope" })]);
    await whole("staged", [table("finStage", any, strict), table("finNew", any, strict)]);
    await t.try("staged is valid", () => settled());
    await t.try("by table", () => sys("schemaValidationProgressByTable"));
    await t.try("schemas", () => sys("default"));
    await t.try("evaluate same", () => evaluate([table("finStage", any, strict), table("finNew", any, strict)]));
    await t.try("evaluate promoted", () => evaluate([table("finStage", strict), table("finNew", strict)]));
    await t.try("evaluate wider", () => evaluate([table("finStage", wide), table("finNew", any, wide)]));
    await t.try("evaluate narrower", () => evaluate([table("finStage", wrong), table("finNew", any, other)]));
    await t.try("evaluate without", () => evaluate([table("finStage", any)]));
    await t.try("evaluate no schema", () => evaluate(null));
    await t.try("evaluate not enforced", () => evaluate([table("finStage", strict)], false));
    // A write that does not fit goes through, and ends the trial.
    let bad;
    await t.try("a write that does not fit", async () => { bad = await insert({ a: 5, n: 1 }); return typeof bad; });
    await t.try("failed by a write", () => settled());
    await t.try("another write", async () => { await db.patch(ids[0], { a: true }); return settled(); });
    await t.try("evaluate failed", () => evaluate([table("finStage", any, strict)]));
    await db.patch(ids[0], { a: "x" });
    await whole("again with a document that does not fit", [table("finStage", any, strict), table("finNew", any, strict)]);
    await t.try("failed by a document", async () => { const xs = await settled(true); return xs.find((x) => x.tableName === "finStage"); });
    await db.remove(bad);
    await whole("again", [table("finStage", any, strict), table("finNew", any, strict)]);
    await t.try("valid again", () => settled());
    await whole("staged is wider", [table("finStage", any, wide)]);
    await t.try("wider is valid", () => settled());
    await whole("staged is narrower", [table("finStage", any, wrong)]);
    await t.try("narrower is not", () => settled());
    await whole("both change", [table("finStage", other, strict)]);
    await whole("staged once more", [table("finStage", any, strict)]);
    await t.try("valid once more", () => settled());
    await whole("both change, proven", [table("finStage", other, strict)]);
    await t.try("proven", () => settled());
    await whole("promoted", [table("finStage", strict)]);
    await t.try("nothing is staged", () => settled());
    await whole("not enforced but staged", [table("finStage", strict, wide)], false);
    await t.try("not enforced, valid", () => settled());
    // Between two steps of a push.
    const s = await start([table("finStage", any, wrong)]);
    await t.try("pending staged: wait", () => wait(s));
    await t.try("pending staged: evaluate", async () => { for (let i = 0; ; i++) { const r = await evaluate([table("finStage", any)]); if (i === 200 || !r.discardedStagedValidators.some((x) => x.state.state === "pending")) return r; await sleep(50); } });
    await t.try("pending staged: finish", () => finish(s));
    await t.try("pending staged: result", () => settled());
    const u = await start([table("finStage", any, wide)]);
    await wait(u);
    bad = await insert({ a: 6 });
    await t.try("write between: finish", () => finish(u));
    await t.try("write between: result", () => settled());
    await db.remove(bad);
    const v = await start([table("finStage", strict)]);
    await t.try("enforced: wait", () => wait(v));
    bad = await insert({ a: 7, n: 0 });
    await t.try("enforced: wait after a write", () => wait(v));
    await t.try("enforced: finish", () => finish(v));
    await db.remove(bad);
    await t.try("enforced: still failed", () => finish(v));
    await whole("enforced: again", [table("finStage", strict)]);
    const w = await start([table("finStage", any), table("finEmpty", strict)]);
    await wait(w);
    bad = await db.insert("finEmpty", { a: 8 });
    await t.try("new table: finish", () => finish(w));
    await db.remove(bad);
    // A table that a staged validator names, but no schema.
    const there = await db.insert("finTarget", {});
    await db.insert("finLinks", { to: there });
    await whole("names a table", [table("finLinks", any, obj({ to: { type: "id", tableName: "finTarget" } }))]);
    await t.try("named table: valid", () => settled());
    await t.try("named table: deleted", () => go("POST", "/api/delete_tables", { tableNames: ["finTarget"], componentId: null }));
    await t.try("named table: result", () => settled());
    for (const id of ids) await db.remove(id);
    await restore(t);
  },
  // Handles and references that lead nowhere.
  async finishCalls(t) {
    const go = call(t);
    const id = "0".repeat(32);
    // An ID that means something, but no handle.
    const other = (await go("mutation", "finish:askM", { op: "1.0/insert", args: { table: "finishNotes", value: {} } })).body.value._id;
    const targets = {
      "no prefix": { functionHandle: "nope" }, "short": { functionHandle: "function://nope" }, "empty": { functionHandle: "function://" },
      "bad digit": { functionHandle: `function://${"u".repeat(32)}` }, "zeros": { functionHandle: `function://${id}` }, "other": { functionHandle: `function://${other}` }, "with a name": { functionHandle: "function://nope#finish:near" },
      "reference": { reference: "_reference/x" }, "reference text": { reference: "x" }, "no reference": { reference: "" },
      "child": { reference: "_reference/childComponent/none/lib/f" }, "short child": { reference: "_reference/childComponent/none" }, "function": { reference: "_reference/function/finish/nope" },
      "function name": { reference: "_reference/function/finish:near" }, "missing name": { name: "finish:nope" }, "bad name": { name: "a b:c" }, "current": { reference: "_reference/currentSystemUdfInComponent/x" }, "current of": { reference: "_reference/currentSystemUdfInComponent/" + "0".repeat(32) }, "slash": { reference: "_reference/" }, "no function": { reference: "_reference/function" }, "nothing": {}, "wrong type": { name: 5 }, "null name": { name: null },
    };
    for (const [label, target] of Object.entries(targets)) {
      await t.try(`query ${label}`, () => go("query", "finish:askQ", { op: "1.0/runUdf", args: { udfType: "query", args: {}, ...target } }));
      await t.try(`action ${label}`, () => go("action", "finish:askA", { op: "1.0/actions/query", args: { version: "1.0", args: {}, ...target } }));
      await t.try(`handle ${label}`, () => go("mutation", "finish:askM", { op: "1.0/createFunctionHandle", args: { version: "1.0", ...target } }).then((r) => (typeof r.body.value === "string" ? { ...r, body: r.body.value.replace(/[0-9a-z]{31,37}/, "ID") } : r)));
      await t.try(`action handle ${label}`, () => go("action", "finish:askA", { op: "1.0/createFunctionHandle", args: { version: "1.0", ...target } }).then((r) => (typeof r.body.value === "string" ? { ...r, body: r.body.value.replace(/[0-9a-z]{31,37}/, "ID") } : r)));
    }
  },
  async finishSystem(t) {
    const go = call(t);
    for (const key of [t.target.adminKey, null])
      for (const kind of ["query", "mutation", "action"])
        for (const path of ["_system/x:y", "_system/cli/tables:nope", "_system/cli/tables", "_system/frontend/modules:list"])
          await t.try(`${kind} ${path} ${key ? "admin" : "nobody"}`, () => go(kind, path, path === "_system/cli/tables" ? { paginationOpts: { cursor: null, numItems: 0 } } : { componentId: "nope" }, key).then((r) => (r.body.value ? r.status : r)));
    for (const path of ["finish:nope", "_system/cli/tables"]) await t.try(`unknown component ${path}`, () => go("function", path, {}, undefined, { componentPath: "nope" }));
  },
  async finishTemporal(t) {
    const go = call(t);
    for (const f of ["uses", "mistakes", "texts"]) for (const [k, v] of Object.entries((await go("query", `finishTemporal:${f}`)).body.value)) t.rec(`${f} ${k}`, v);
  },
  // Indexes and validators for a table with more documents than are looked at in one go, while others write to it.
  async finishBackfill(t) {
    const { db, go, start, wait, finish, whole } = pusher(t);
    await whole("code", null);
    const many = async (from, n) => { const ids = []; for (let i = from; i < from + n; i += 20) ids.push(...(await Promise.all(Array.from({ length: 20 }, (_, j) => db.insert("finBack", { k: i + j, s: `s${i + j}` }))))); return ids; };
    const ids = await many(0, 1200);
    const list = async (index) => { const r = await go("POST", "/api/query", { path: "fin:list", args: { index: `finBack.${index}` }, format: "json" }); return r.body.value ?? r; };
    const summary = async (index) => { const ks = await list(index); return Array.isArray(ks) ? { n: ks.length, first: ks.slice(0, 3), last: ks.slice(-3), sorted: ks.every((k, i) => i === 0 || ks[i - 1] <= k) } : ks; };
    const fits = obj({ k: "number", s: "string" });
    // Every third document changes, some go and some come while the index is filled.
    const s = await start([table("finBack", fits, undefined, { indexes: [{ indexDescriptor: "by_k", fields: ["k"] }] })]);
    const meanwhile = (async () => { for (let i = 0; i < 300; i += 10) await Promise.all(ids.slice(i, i + 10).map((id, j) => ((i + j) % 3 === 0 ? db.patch(id, { k: 5000 + i + j }) : (i + j) % 3 === 1 ? db.remove(id) : db.insert("finBack", { k: -i - j, s: "new" })))); })();
    await t.try("wait", () => wait(s));
    await meanwhile;
    await t.try("finish", () => finish(s).then((r) => r.status));
    await t.try("by_k", () => summary("by_k"));
    await t.try("by_creation_time", async () => (await list("by_creation_time")).length);
    // One document in the middle does not fit.
    await whole("one is different", [table("finBack", any)]);
    await db.patch(ids[700], { s: 5 });
    await whole("back", [table("finBack", fits)]);
    await db.patch(ids[700], { s: "again" });
    await whole("back again", [table("finBack", fits)]);
    await restore(t);
  },
  // What documents look like, taken together. The reference publishes it now and then, after enough commits.
  async finishShapes(t) {
    const { go, evaluate } = pusher(t);
    const put = async (table, values) => { for (const value of values) await call(t)("mutation", "finish:insertText", { text: JSON.stringify({ table, value }) }); };
    const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
    const id = (await call(t)("mutation", "finish:askM", { op: "1.0/insert", args: { table: "finishNotes", value: {} } })).body.value._id;
    const special = { $float: "AAAAAAAAAIA=" }, big = { $integer: "AQAAAAAAAAA=" }, bytes = { $bytes: "AQ==" };
    const tables = {
      finShapeFew: [{ a: "x", n: 1 }, { a: "y", n: 2, o: true }, { a: null, n: 3 }],
      finShapeMany: many(20, (i) => ({ a: `v${i}`, n: i, ...(i % 2 ? { o: { deep: i } } : {}) })),
      finShapeKinds: [{ v: 1 }, { v: special }, { v: big }, { v: bytes }, { v: true }, { v: null }, { v: "s" }, { v: [] }, { v: [1, "a"] }, { v: { x: 1 } }, { v: { y: "z" } }],
      finShapeFloats: [{ whole: 1, odd: special, mixed: 1 }, { whole: 2, odd: special, mixed: special }],
      finShapeIds: [{ id, maybe: id, list: [id] }, { id, maybe: "other", list: [] }],
      finShapeStrings: many(20, (i) => ({ word: `w${i}`, text: `two words ${i}`, some: i % 3 ? id : `w${i}` })),
      finShapeRecords: [{ r: { "a-b": 1 } }, { r: { c: "x" } }, { r: {} }],
      finShapeWide: [{ r: Object.fromEntries(many(70, (i) => [`f${i}`, i])) }],
      finShapeArrays: [{ a: [[1], ["x"]] }, { a: [[{ k: 1 }], []] }],
    };
    await Promise.all(Object.entries(tables).map(([name, docs]) => put(name, docs)));
    for (let i = 0; i < 26; i++) await Promise.all(many(20, () => call(t)("mutation", "finish:askM", { op: "1.0/insert", args: { table: `finishNotes`, value: {} } })));
    // Shapes are worked out in the background: what the first look finds may be of half the documents.
    let all, before, since = 0;
    for (let i = 0; i < 300; i++) {
      all = (await go("GET", "/api/shapes2")).body;
      const now = JSON.stringify(Object.keys(tables).map((n) => all[n]));
      if (now !== before) { before = now; since = Date.now(); }
      if (Date.now() - since > 1500 && Object.keys(tables).every((n) => all[n] && all[n].type !== "Unknown")) break;
      await sleep(100);
    }
    for (const name of Object.keys(tables)) t.rec(name, all[name]);
    const proof = { fits: obj({ a: "string", n: "number", o: [any, true] }), loose: obj({ a: any, n: any, o: [any, true] }), missing: obj({ a: "string", n: "number" }), "wrong type": obj({ a: "number", n: "number", o: [any, true] }) };
    for (const [label, doc] of Object.entries(proof)) await t.try(`evaluate ${label}`, async () => { const r = await evaluate([table("finShapeFew", doc), table("finShapeMany", doc)]); return r.tables ? r.tables.map((x) => [x.name, x.outcome, x.numDocs]) : r; });
    await t.try("unknown component", () => go("GET", "/api/shapes2?component=nope"));
  },
  // Queries that are not deployed, run inside a component.
  async finishLoose(t) {
    const { go } = pusher(t);
    const run = (source, componentId) => go("POST", "/api/run_test_function", { adminKey: t.target.adminKey, bundle: { path: "testQuery.js", source: `import { query } from "convex:/_system/repl/wrappers.js"; export default query({ handler: async (ctx, args) => { ${source} } });` }, args: {}, format: "convex_clean_json", componentId });
    await go("POST", "/api/update_environment_variables", { changes: [{ name: "SHARED", value: "from the app" }] });
    const source = path.join(import.meta.dirname, "../apps/components");
    fs.cpSync(source, t.tmp("convex"), { recursive: true });
    await quiet(t, () => t.cli("mount", ["deploy", "--typecheck", "disable", "-y"]));
    const list = async () => Object.fromEntries((await call(t)("query", "_system/frontend/components:list")).body.value.map((c) => [c.path, c.id]));
    const ids = await list();
    await go("POST", "/api/function", { path: "lib:add", args: { n: 5 }, format: "json", componentPath: "first" });
    const counts = 'return (await ctx.db.query("counts").collect()).map(({ _id, _creationTime, ...d }) => d);';
    for (const [name, id] of [["root", undefined], ["null", null], ["first", ids.first], ["inner", ids["first/inner"]], ["second", ids.second], ["nonsense", "zz"], ["empty", ""]]) {
      await t.try(`${name}: tables`, () => run(counts, id));
      await t.try(`${name}: variables`, () => run("return [process.env.SHARED ?? null, process.env.MODE ?? null, typeof process.env.CONVEX_CLOUD_URL, typeof process.env.CONVEX_SITE_URL];", id));
    }
    await t.try("id of a document", async () => run(counts, (await call(t)("mutation", "finish:askM", { op: "1.0/insert", args: { table: "finishNotes", value: {} } })).body.value._id));
    await t.try("throws", () => run('throw new Error("inside")', ids.first));
    for (const f of fs.readdirSync(source)) fs.rmSync(path.join(t.tmp("convex"), f), { recursive: true });
    await restore(t);
    await t.try("unmounted", () => run(counts, ids.first));
    for (const p of ["second", "first"]) await t.try(`delete ${p}`, () => go("POST", "/api/delete_component", { componentId: ids[p] }));
    await t.try("deleted", () => run(counts, ids.first));
    await go("POST", "/api/update_environment_variables", { changes: [{ name: "SHARED", value: null }] });
  },
  // A mutation is followed by its answer and one picture.
  async finishOnePicture(t) {
    const ws = new WebSocket(t.target.url.replace("http", "ws") + "/api/1.52.0/sync"), got = [], counts = {};
    ws.on("message", (m) => { const j = JSON.parse(m); if (j.type !== "Ping") got.push(j); });
    await new Promise((r) => ws.on("open", r));
    const send = (m) => ws.send(JSON.stringify(m)), wait = async (n) => { for (let i = 0; i < 1000 && got.length < n; i++) await sleep(5); };
    send({ type: "Connect", sessionId: randomUUID(), connectionCount: 0, lastCloseReason: "InitialConnect", clientTs: Date.now() });
    send({ type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: [{ type: "Add", queryId: 0, udfPath: "db:counter", args: [{ name: "onePicture" }] }] });
    await wait(1);
    for (let requestId = 0; requestId < 80; requestId++) {
      got.length = 0;
      send({ type: "Mutation", requestId, udfPath: "db:bump", args: [{ name: "onePicture" }] });
      await wait(2);
      await sleep(25);
      const seen = got.map((m) => m.type).join();
      counts[seen] = (counts[seen] ?? 0) + 1;
    }
    // Now and then the reference sends an empty second one: ten of 80 are allowed, not a fifth of them.
    t.rec("one answer and one picture after nearly every one of 80 mutations", (counts["MutationResponse,Transition"] ?? 0) >= 70 || counts);
    ws.terminate();
  },
  // The server pings at once and then every five seconds, whatever the client says.
  async finishPings(t) {
    const ws = new WebSocket((t.target.directUrl ?? t.target.url).replace("http", "ws") + "/api/1.52.0/sync", { autoPong: false });
    let pings = 0;
    ws.on("ping", () => pings++);
    await new Promise((r) => ws.on("open", r));
    await sleep(1500);
    t.rec("at once", pings);
    await sleep(5500);
    t.rec("after seven seconds", pings);
    ws.terminate();
  },
  // The same question again: whoever answers from memory must not be told apart from one who does not.
  async finishAgain(t) {
    const post = async (url, body, headers = {}) => {
      const r = await t.fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      const text = await r.text();
      return { status: r.status, body: text && JSON.parse(text) };
    };
    const admin = { authorization: `Convex ${t.target.adminKey}` };
    const acting = (name) => ({ authorization: `Convex ${t.target.adminKey}:${Buffer.from(JSON.stringify({ subject: name, issuer: "https://x", name })).toString("base64")}` });
    const ask = (args, format = "json", headers) => post("/api/query", { path: "finish:again", args, format }, headers);
    const variable = (value) => post("/api/update_environment_variables", { changes: [{ name: "FINISH_AGAIN", value }] }, admin);
    for (const format of ["json", "convex_encoded_json", "json", "export_json", "json", "convex_encoded_json", "export_json"]) await t.try(`again as ${format}`, () => ask({ v: 1 }, format));
    for (let i = 0; i < 3; i++) await t.try(`failure ${i}`, () => ask({ v: 1, fail: true }));
    for (let i = 0; i < 3; i++) await t.try(`refused ${i}`, () => ask({ v: 1, fail: "yes" }));
    for (const who of [undefined, acting("ann"), acting("bob"), acting("ann"), admin, undefined]) await t.try("who asks", () => ask({ v: 1, who: true }, "json", who));
    for (const who of [acting("ann"), undefined]) await t.try("nobody is asked for", () => ask({ v: 2 }, "json", who));
    for (let i = 0; i < 2; i++) {
      await t.try("secret for administrators", () => post("/api/query", { path: "fns:secret", args: {}, format: "json" }, admin));
      await t.try("secret for others", () => post("/api/query", { path: "fns:secret", args: {}, format: "json" }));
    }
    for (const value of ["one", "two", null]) {
      await variable(value);
      await t.try(`variable ${value}`, () => ask({ v: 1 }));
    }
    // Every answer after a commit shows it, whatever others ask meanwhile.
    let late = 0, busy = true;
    const noise = Promise.all(Array.from({ length: 6 }, async () => { while (busy) await ask({ v: 1 }); }));
    for (let i = 0; i < 60; i++) {
      const { body } = await post("/api/mutation", { path: "db:bump", args: { name: "again" }, format: "json" });
      const seen = await Promise.all([ask({ v: 1 }), ask({ v: 1 }), ask({ v: `other ${i}` })]);
      for (const s of seen) if (s.body.value.count !== body.value) late++;
    }
    busy = false;
    await noise;
    t.rec("answers that missed a commit", late);
  },
  // What counts as a query of the database: the reference reads modules, components and variables.
  async finishBooks(t) {
    const go = call(t);
    await t.try("one after another", () => go("query", "finish:counts"));
  },
  // A dry run holds the schema against the documents, and leaves what it needed for that.
  async finishDry(t) {
    const { db, go, whole } = pusher(t), key = { adminKey: t.target.adminKey };
    await whole("code", null);
    await db.insert("finDry", { a: 1 });
    const schema = (tables) => ({ path: "schema.js", environment: "isolate", source: `export default { export: () => ${JSON.stringify(JSON.stringify({ tables, schemaValidation: true }))} };` });
    const indexed = { indexes: [{ indexDescriptor: "by_a", fields: ["a"] }] };
    const push = async (label, tables, more) => {
      const s = await go("POST", "/api/deploy2/start_push", { ...key, functions: "convex/", componentDefinitions: [], nodeDependencies: [], appDefinition: { definition: null, dependencies: [], changedModules: [{ path: "x.js", source: "", environment: "isolate" }], unchangedModuleHashes: [], udfServerVersion: "1.30.0", schema: schema(tables) }, ...more });
      if (s.status !== 200) return t.rec(label, s);
      const w = await go("POST", "/api/deploy2/wait_for_schema", { ...key, schemaChange: s.body.schemaChange, timeoutMs: 10000, dryRun: !!more.dryRun });
      t.rec(label, { id: typeof s.body.schemaChange.schemaIds[""], index: s.body.schemaChange.indexDiffs[""], wait: JSON.parse(JSON.stringify(w).replace(/ID \\\"\w+/, "ID")) });
      return s;
    };
    const seen = () => t.try("tables", async () => Object.keys((await go("GET", "/api/shapes2")).body).filter((n) => n.startsWith("finDry")).sort());
    await push("does not fit", [table("finDry", obj({ a: "string" }), undefined, indexed)], { dryRun: true });
    await push("fits", [table("finDry", obj({ a: "number" }), undefined, indexed), table("finDryNew", any)], { dryRun: true });
    await seen();
    await push("for codegen", [table("finDry", obj({ a: "string" })), table("finDryGen", any)], { dryRun: false, forCodegen: true });
    await push("dry, for codegen", [table("finDry", obj({ a: "string" })), table("finDryBoth", any)], { dryRun: true, forCodegen: true });
    await seen();
    // The same schema in earnest.
    await push("fits again", [table("finDry", obj({ a: "number" }), undefined, indexed)], { dryRun: true });
    await whole("in earnest", [table("finDry", obj({ a: "number" }), undefined, indexed)]);
    await whole("nothing", null);
    await restore(t);
  },
  // Files of a deployment that is paused, and requests that make no sense.
  async finishStopped(t) {
    const run = call(t), key = { authorization: `Convex ${t.target.adminKey}` };
    const go = async (method, url, body, headers = key) => {
      const r = await t.fetch(url, { method, headers: { "content-type": "application/json", ...headers }, body: body && JSON.stringify(body) });
      const text = await r.text();
      try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
    };
    const there = async (url, how = {}) => { const r = await fetch(url, how), text = await r.text(); let body = text; try { body = JSON.parse(text); if (body.storageId) body.storageId = "ID"; } catch {} return { status: r.status, body }; };
    const upload = async () => new URL((await run("mutation", "more:uploadUrl")).body.value);
    const [one, two] = [await upload(), await upload()];
    const put = (u) => there(t.target.url + u.pathname + u.search, { method: "POST", body: "stopped" });
    const id = (await (await fetch(t.target.url + one.pathname + one.search, { method: "POST", body: "stopped" })).json()).storageId;
    const url = new URL((await run("query", "more:fileUrl", { id })).body.value), file = t.target.url + url.pathname;
    await t.try("file", () => there(file));
    await go("POST", "/api/v1/pause_deployment");
    try {
      await t.try("file while paused", () => there(file));
      await t.try("part of a file while paused", () => there(file, { headers: { range: "bytes=1-3" } }));
      await t.try("no file while paused", () => there(`${t.target.url}/api/storage/0a0b0c0d-0a0b-4c0d-8a0b-0a0b0c0d0e0f`));
      await t.try("upload while paused", () => put(two));
      await t.try("upload with a bad token while paused", () => there(`${t.target.url}/api/storage/upload?token=x`, { method: "POST", body: "x" }));
    } finally { await go("POST", "/api/v1/unpause_deployment"); }
    await t.try("upload again", () => put(two));
    await t.try("system query as an action", () => run("action", "_system/cli/tables"));
    await t.try("system query as a mutation", () => run("mutation", "_system/frontend/listAuthProviders"));
    await t.try("mutation at a time", async () => run("query_at_ts", "db:bump", { name: "stopped" }, t.target.adminKey, { ts: (await go("POST", "/api/query_ts", {})).body.ts }));
    await t.try("no component to delete", () => go("POST", "/api/delete_component", {}));
    await t.try("a component that is not there", () => go("POST", "/api/delete_component", { componentId: "jn708c02xm0hkc9zx0rs2hrwcqg4vbs9" }));
    await t.try("the root component", () => go("POST", "/api/delete_component", { componentId: null }));
    await t.try("the schema that is a file", () => go("GET", `/api/schema_state/${id}`));
  },
  // A component that is no longer mounted is still there, without functions.
  async finishRemoved(t) {
    const dir = t.tmp("convex/fingone"), file = t.tmp("convex/convex.config.ts"), app = t.tmp("convex/finGone.ts");
    const deploy = (label) => quiet(t, () => t.cli(label, ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]));
    const { go } = pusher(t);
    const look = async (when) => {
      for (const f of ["there", "never"]) await t.try(`${when}: ${f}`, () => call(t)("mutation", `finGone:${f}`));
      await t.try(`${when}: by its path`, () => call(t)("query", "lib:q", {}, undefined, { componentPath: "gone" }));
      await t.try(`${when}: evaluated`, async () => Object.keys((await go("POST", "/api/deploy2/evaluate_schema", { adminKey: t.target.adminKey, dryRun: false, functions: "convex/", componentDefinitions: [], nodeDependencies: [], appDefinition: { definition: null, dependencies: [], changedModules: [], unchangedModuleHashes: [], udfServerVersion: "1.30.0", schema: null } })).body.componentSchemaEvaluations ?? {}).filter((k) => !k || k.startsWith("gone")));
    };
    fs.mkdirSync(dir, { recursive: true });
    t.write(`${dir}/convex.config.ts`, 'import { defineComponent } from "convex/server"; export default defineComponent("fingone");');
    t.write(`${dir}/lib.ts`, 'import { queryGeneric as query } from "convex/server"; export const q = query({ handler: () => 1 });');
    t.write(app, `import { componentsGeneric } from "convex/server"; import { mutation } from "./_generated/server"; const all = componentsGeneric() as any;
      const said = async (f: () => Promise<any>) => { try { return await f(); } catch (e: any) { return String(e); } };
      export const there = mutation({ handler: async (ctx) => [await said(() => ctx.runQuery(all.gone.lib.q, {})), await said(() => ctx.scheduler.runAfter(1e6, all.gone.lib.q, {}).then(() => "later"))] });
      export const never = mutation({ handler: async (ctx) => [await said(() => ctx.runQuery(all.never.lib.q, {})), await said(() => ctx.scheduler.runAfter(1e6, all.never.lib.q, {}).then(() => "later"))] });`);
    try {
      t.write(file, 'import { defineApp } from "convex/server"; import part from "./fingone/convex.config"; const app = defineApp(); app.use(part, { name: "gone" }); export default app;');
      await deploy("mount");
      await look("mounted");
      t.write(file, 'import { defineApp } from "convex/server"; export default defineApp();');
      await deploy("unmount");
      await look("removed");
    } finally {
      fs.rmSync(app);
      fs.rmSync(file);
      fs.rmSync(dir, { recursive: true });
      await restore(t);
    }
  },
};

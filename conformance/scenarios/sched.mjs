// Scheduled functions and cron jobs. What runs by itself has no fixed moment, so the scenarios wait
// for a state and record that, never how long it took.
import fs from "node:fs";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => { for (const end = Date.now() + ms; ; await sleep(40)) { const v = await f(); if (v || Date.now() > end) return v; } };

// Requests as an administrator, recorded as `{status, body}`.
const admin = (t) => async (method, url, body, key = t.target.adminKey) => {
  const auth = key ? { authorization: `Convex ${key}` } : {};
  const r = await t.fetch(url, { method, headers: { "content-type": "application/json", ...auth }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const system = (t) => async (p, args = {}) => (await admin(t)("POST", "/api/query", { path: `_system/frontend/${p}`, args, format: "json" })).body;
// Times in nanoseconds, IDs of requests and how long something took differ between runs.
const plain = (v, key = "") => {
  if (Array.isArray(v)) return v.map((x) => plain(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x, k)]));
  if (typeof v === "string") return /^(request_id|execution_id)$/.test(key) ? `<${key}>` : /^\d{19}$/.test(v) ? "<ns>" : v.replace(/UnixTimestamp\([-\d.e]+s\)/g, "UnixTimestamp(<s>)").replace(/unix time -?[\d.]+/g, "unix time <s>");
  return key === "executionTime" && typeof v === "number" ? "<seconds>" : v;
};
const DAY = 86400_000;
const settled = (t, id, ms) => until(async () => { const j = await t.http.query("sched:get", { id }); return /success|failed|canceled/.test(j?.state.kind) ? j : null; }, ms);
const values = (t, name, n = 1) => until(async () => { const v = await t.http.query("sched:value", { name }); return v.length >= n ? v : null; });
const jobsOf = async (t, args = {}) => { const r = await system(t)("paginatedScheduledJobs:default", { paginationOpts: { numItems: 100, cursor: null, id: 1 }, ...args }); return r.value?.page ?? r; };
const clean = (t) => admin(t)("POST", "/api/cancel_all_jobs", {});

// Cron expressions: what the reference takes, and what it refuses.
const GOOD = ["0 0 L * *", "0 0 LW * *", "0 12 15W * *", "5 4 * * 5L", "5 4 * * 1#2", "5 4 29 2 *", "0 0 31 * *", "30 6 * JAN-MAR Mon-Fri", "0 5 13 * 5", "10-20/5 22 * * 0", "0 0 L-3 * *", "59 23 * 12 L", "0 0 * * 0-2", "0 0 * * */2", "0 0 */5 * *", "0 0 5/10 * *", "0 0 * * 5-2", "0 0 29-2 * *", "0 0 * 11-2 *", "0 0 * * MON#5", "0 0 * * SUNL", "0 0 * jan mon", "0  0 * * *", "0 0 15W 2 *", "0 0 29W 2 *", "0 0 1-7 * MON", "0 0 1,15-20/2 * *", "59 23 * * 6-1/2", "0 0 1 3-1 *", "0 0 1 3-1/2 *", "0 0 1 5-2/3 *", "0 0 1 4-2/5 *", "0 0 1 6-2/5 *", "0 0 1W 5 *", "0 0 31W 1 *", "0 0 15W 8 *", "0 0 15W 5 *", "0 0 L-1W 1 *", "0 0 L-30 * *", "0 0 * 2 5#5", "000 0 * * *", "0 0 * */11 *", "0 0 * * 6-0", "0 0 29 2 1", "0 0 31W 2 0L", "0 0 L-28 2 *", "0 0 L-28W 2 *", "0 1 20-15/12 * *", "0 1 20-15/16 * *", "0 1 21-3/11 * *", "0 0 * * 3-1/5", "0 0 * * 5-1/1", "0 0 1,1-3/2,9/2 * *", "0 0 1,* * *", "0 0 1-31 * MON", "0 0 */30 * MON", "0 0 31W 2,3 *", "0 0 1 JAN-3 *", "0 0 L * 1#1", "0 0 * * 01L"];
const BAD = ["0 0 31 2 *", "0 0 31 2,4,6,9,11 *", "0 0 L-30 4 *", "0 0 L-29W 2 *", "61 * * * *", "* * * *", "", "0 0 * * 8", "0 0 * * 7", "0 0 * * 1-7", "@daily", "0 0 1 1 ?", "0 0 1,L * *", "0 0 1W,15 * *", "0 0 * * 2#6", "0 0 0 * *", "0 24 * * *", "60 * * * *", "0 0 32 * *", "0 0 * 13 *", "*/0 * * * *", "*/60 * * * *", "0 0 * * */7", "0 0 */31 * *", "0 0 * JANUARY *", " 0 0 * * *", "0 0 * * * ", "0 0 * * * *", "*,1 * * * *", "0 0 L-0 * *", "0 0 L-31 * *", "0 0 W * *", "0 0 l * *", "0 0 * * 5l", "0 0 * * 5L,1", "1, * * * *", "1- * * * *", "1.5 * * * *", "999999999999999999999 0 * * *", "1/ * * * *", "1-2-3 * * * *", "0 0 * * #1", "0 0 * L *", "0 0 * * MON-FRI#2"];

export const scenarios = {
  // Arguments, times and names that cannot be, from mutations and from actions.
  async schedCalls(t) {
    await t.try("bad times", async () => plain(await t.http.mutation("sched:badTimes", {})));
    await t.try("in a query", () => t.http.query("sched:inQuery", {}));
    const ts = Date.now() / 1000 + 600;
    const ok = { name: "sched:note", ts, args: { name: "raw" } };
    const cases = [
      ["no arguments", {}], ["not an object", null], ["no name", { ts, args: {} }], ["no ts", { name: "sched:note", args: {} }], ["no args", { name: "sched:note", ts }],
      ["ts text", { ...ok, ts: "1" }], ["ts null", { ...ok, ts: null }], ["ts negative", { ...ok, ts: -1 }], ["ts huge", { ...ok, ts: 1e300 }], ["ts zero", { ...ok, ts: 0 }], ["ts far", { ...ok, ts: ts + 6 * 366 * 86400 }], ["ts long ago", { ...ok, ts: ts - 6 * 366 * 86400 }], ["ts almost far", { ...ok, ts: ts + 5 * 366 * 86400 - 700 }],
      ["name number", { ...ok, name: 5 }], ["name empty", { ...ok, name: "" }], ["name odd", { ...ok, name: "a b:c" }], ["module only", { ...ok, name: "sched" }], ["no such module", { ...ok, name: "schedNope:x" }], ["no such function", { ...ok, name: "sched:nope" }], ["no default", { ...ok, name: "sched:default" }], ["system", { ...ok, name: "_system/cli/tables:default" }], ["extension", { ...ok, name: "sched.js:note" }],
      ["bad handle", { ts, args: {}, functionHandle: "function://x" }], ["bad handle 2", { ts, args: {}, functionHandle: "nope" }], ["bad reference", { ts, args: {}, reference: "nope" }], ["bad child", { ts, args: {}, reference: "_reference/childComponent/x/y" }], ["reference", { ts, args: { name: "raw" }, reference: "_reference/function/sched/note" }], ["reference to a value", { ts, args: {}, reference: "_reference/currentSystemUdfInComponent/x" }], ["two targets", { ...ok, reference: "_reference/function/sched/note" }],
      ["args list", { ...ok, args: [{ name: "raw" }] }], ["args null", { ...ok, args: null }], ["args text", { ...ok, args: "x" }], ["args of a bad value", { ...ok, args: { x: { $nope: 1 } } }], ["args that do not fit", { ...ok, args: { other: 1 } }], ["a query", { ...ok, name: "sched:read" }], ["an http route", { ...ok, name: "http:default" }],
    ];
    const seen = (v) => (typeof v === "string" && /^[0-9a-z]{31,37}$/.test(v) ? "an ID" : v);
    for (const [label, args] of cases) {
      await t.try(`mutation: ${label}`, async () => plain((await t.http.mutation("sched:raws", { calls: [["1.0/schedule", args]] })).map(seen)));
      await t.try(`action: ${label}`, async () => plain((await t.http.action("sched:rawsA", { calls: [["1.0/actions/schedule", args]] })).map(seen)));
    }
    const doc = await t.http.mutation("db:insert", { table: "counters", doc: { name: "sched", value: 1 } }).catch(() => null);
    const other = doc ?? (await t.http.query("db:collect", { table: "counters" }))[0]._id;
    for (const [label, args] of [["no id", {}], ["null", { id: null }], ["number", { id: 5 }], ["not an ID", { id: "nope" }], ["empty", { id: "" }], ["another table", { id: other }]]) {
      await t.try(`cancel: ${label}`, () => t.http.mutation("sched:raws", { calls: [["1.0/cancel_job", args]] }));
      await t.try(`cancel in action: ${label}`, () => t.http.action("sched:rawsA", { calls: [["1.0/actions/cancel_job", args]] }));
    }
    await t.try("cancel null", () => t.http.mutation("sched:cancel", { id: null }));
    await t.try("cancel nothing", () => t.http.mutation("sched:cancel", {}));
    await clean(t);
  },

  // What users see of a job from its beginning to its end.
  async schedStates(t) {
    await t.try("inside its transaction", () => t.http.mutation("sched:inside", { name: "sched inside" }));
    await t.try("never scheduled", async () => { const e = await t.http.mutation("sched:thenThrow", { name: "sched never" }).catch((e) => e.message); await sleep(300); return [e, await t.http.query("sched:list", { name: "sched never" }), await t.http.query("sched:value", { name: "sched never" })]; });
    await t.try("nested failure", async () => { const [e] = await t.http.mutation("sched:nestedThrow", { name: "sched nested" }); return [e, await values(t, "sched nested kept"), await t.http.query("sched:list", { name: "sched nested" }), await t.http.query("sched:value", { name: "sched nested" })]; });
    const go = async (label, args, ms) => { const [id] = await t.http.mutation("sched:run", args); await t.try(label, () => settled(t, id, ms)); return id; };
    const done = await go("success", { fn: "sched:note", args: { name: "sched done" } });
    await t.try("cancel when it is over", async () => { await t.http.mutation("sched:cancel", { id: done }); await t.http.action("sched:cancelA", { id: done }); return t.http.query("sched:get", { id: done }); });
    await go("a public one", { fn: "db:bump", args: { name: "sched public" } });
    const failed = await go("failed", { fn: "sched:fails", args: { name: "sched failed" } });
    await t.try("nothing is left of it", () => t.http.query("sched:value", { name: "sched failed" }));
    await t.try("cancel a failed one", async () => { await t.http.mutation("sched:cancel", { id: failed }); return (await t.http.query("sched:get", { id: failed })).state; });
    await go("wrong arguments", { fn: "sched:note", args: { other: 1 } });
    await go("extra arguments", { fn: "sched:note", args: { name: "x", more: [1, { a: null }] } });
    await go("a query", { fn: "sched:read", args: {} });
    await go("an action", { fn: "sched:actNote", args: { name: "sched act" } });
    await go("a failed action", { fn: "sched:failsA", args: {} });
    await t.try("in the past", async () => { const [id] = await t.http.mutation("sched:run", { fn: "sched:note", args: { name: "sched past" }, at: Date.now() - 60000 }); return settled(t, id); });
    await t.try("long ago", async () => { const [id] = await t.http.mutation("sched:run", { fn: "sched:note", args: { name: "sched past" }, at: Date.now() - 1000 * DAY }); const j = await settled(t, id); return [j, Date.now() - j.scheduledTime > 999 * DAY]; });
    await t.try("its time is kept", async () => { const at = Date.now() + 400; const [id] = await t.http.mutation("sched:run", { fn: "sched:note", args: { name: "sched at" }, at }); const j = await settled(t, id); return [j.scheduledTime === at, Math.abs(j.completedTime - at) < 2000]; });
    await t.try("fractions of a millisecond", async () => { const at = Date.now() + 100.25; const [id] = await t.http.mutation("sched:run", { fn: "sched:note", args: { name: "sched at" }, at }); return Math.abs((await settled(t, id)).scheduledTime - at) < 0.001; });
    await t.try("by handle", async () => settled(t, await t.http.mutation("sched:byHandle", { name: "sched handle" })));
    await t.http.mutation("sched:run", { fn: "sched:mirror", args: { name: "sched mirror" } });
    await t.try("a job looks at itself", () => until(async () => { const r = await t.http.query("sched:kept", { k: "sched mirror" }); return r.length ? plain(r) : null; }));
    await t.try("its child too", () => until(async () => { const r = await t.http.query("sched:kept", { k: "sched mirror child" }); return r.length ? r : null; }));
    await t.http.mutation("sched:run", { fn: "sched:mirrorA", args: { name: "sched mirrorA" } });
    await t.try("an action looks at itself", () => until(async () => { const r = await t.http.query("sched:kept", { k: "sched mirrorA" }); return r.length ? plain(r) : null; }));
    const [self] = await t.http.mutation("sched:run", { fn: "sched:cancelsItself", args: { name: "sched self" } });
    await t.try("a mutation cancels itself", async () => [await settled(t, self), await t.http.query("sched:kept", { k: "sched self" })]);
    // One counter, many writers: every one of them runs exactly once, whatever they do to each other.
    await t.try("conflicts", async () => { await t.http.mutation("sched:run", { fn: "sched:add", args: { name: "sched conflicts" }, times: 60 }); await until(async () => (await t.http.query("sched:value", { name: "sched conflicts" }))[0] >= 60, 20000); await sleep(200); return t.http.query("sched:value", { name: "sched conflicts" }); });
    await t.try("unknown ID", async () => { const [id] = await t.http.mutation("sched:run", { fn: "sched:note", args: { name: "x" }, delay: 600000 }); await admin(t)("POST", "/api/delete_scheduled_functions_table", {}); return [await t.http.query("sched:get", { id }).catch((e) => e.message), await t.http.mutation("sched:cancel", { id }).catch((e) => e.message)]; });
  },

  // An action schedules at once, whatever becomes of it, and can be cancelled while it runs.
  async schedActions(t) {
    await t.try("although it fails", async () => [await t.http.action("sched:actionThrows", { name: "sched although" }).catch((e) => e.message), await values(t, "sched although")]);
    await t.try("from an action", async () => { const [id] = await t.http.action("sched:runA", { fn: "sched:note", args: { name: "sched from" } }); return settled(t, id); });
    await t.try("an action from an action", async () => { const [id] = await t.http.action("sched:runA", { fn: "sched:actNote", args: { name: "sched from2" } }); return settled(t, id); });
    const [slow] = await t.http.mutation("sched:run", { fn: "sched:sleeps", args: { ms: 700, name: "sched slow" } });
    await values(t, "sched slow started");
    await t.try("in progress", async () => plain(await t.http.query("sched:get", { id: slow })));
    await t.try("private view in progress", async () => plain((await jobsOf(t, { udfPath: "sched.js:sleeps" }))));
    await t.try("cancel while it runs", async () => { await t.http.mutation("sched:cancel", { id: slow }); return t.http.query("sched:get", { id: slow }); });
    await t.try("it runs to its end", async () => [await values(t, "sched slow"), await t.http.query("sched:get", { id: slow })]);
    const [self] = await t.http.mutation("sched:run", { fn: "sched:cancelsItselfA", args: { name: "sched selfA" } });
    await t.try("what a cancelled job schedules is cancelled", async () => { const v = await until(async () => { const r = await t.http.query("sched:kept", { k: "sched selfA" }); return r.length ? r : null; }); await sleep(300); return [v, await t.http.query("sched:get", { id: self }), await t.http.query("sched:value", { name: "sched selfA child" }), await t.http.query("sched:value", { name: "sched selfA grandchild" })]; });
    await t.try("cancel later from an action", async () => { const [id] = await t.http.action("sched:runA", { fn: "sched:note", args: { name: "x" }, delay: 600000 }); await t.http.action("sched:cancelA", { id }); return t.http.query("sched:get", { id }); });
    // They run at the same time, up to a limit.
    await t.try("side by side", async () => { const t0 = Date.now(); const ids = await t.http.mutation("sched:run", { fn: "sched:sleeps", args: { ms: 500, name: "sched side" }, times: 6 }); for (const id of ids) await settled(t, id); return Date.now() - t0 < 2400; });
  },

  async schedLimits(t) {
    const go = admin(t);
    const logs = async (path, args, kind = "mutation") => { const r = await go("POST", `/api/${kind}`, { path, args, format: "json" }); const { value, ...rest } = r.body; return { ...rest, value: Array.isArray(value) ? value.length : value }; };
    await t.try("many", () => logs("sched:run", { fn: "sched:note", args: { name: "x" }, delay: 600000, times: 1000 }));
    await t.try("almost many", () => logs("sched:run", { fn: "sched:note", args: { name: "x" }, delay: 600000, times: 750 }));
    await t.try("too many", () => logs("sched:run", { fn: "sched:note", args: { name: "x" }, delay: 600000, times: 1001 }));
    // The reference takes so many bytes a second and no more.
    await sleep(2500);
    await t.try("big arguments", () => logs("sched:bigArgs", { bytes: 3_600_000, times: 1 }));
    await sleep(2500);
    await t.try("bigger arguments", () => logs("sched:bigArgs", { bytes: 4_300_000, times: 1 }));
    await sleep(2500);
    await t.try("too big together", () => logs("sched:bigArgs", { bytes: 2_000_000, times: 9 }));
    await t.try("cancel them all", () => clean(t));
    await t.try("nothing is left", async () => (await jobsOf(t)).length);
  },

  // The dashboard's view and its buttons.
  async schedAdmin(t) {
    const go = admin(t), sys = system(t);
    await go("POST", "/api/delete_scheduled_functions_table", {});
    const later = async (fn, args, delay = 600000) => (await t.http.mutation("sched:run", { fn, args, delay }))[0];
    const a = await later("sched:note", { name: "one" }), b = await later("sched:actNote", { name: "two", big: 1 }, 500000), c = await later("sched:note", { name: "three" }, 700000);
    const page = await jobsOf(t);
    await t.try("list", () => plain(page));
    await t.try("list of one", async () => plain((await jobsOf(t, { udfPath: "sched.js:note" })).map((j) => j._id)));
    await t.try("list of none", () => jobsOf(t, { udfPath: "sched.js:nope", componentId: null }));
    await t.try("list in pages", async () => { const out = []; let cursor = null; for (let i = 0; i < 5; i++) { const r = (await sys("paginatedScheduledJobs:default", { paginationOpts: { numItems: 2, cursor, id: 1 } })).value; out.push([r.page.map((j) => j._id), r.isDone]); cursor = r.continueCursor; if (r.isDone) break; } return out; });
    await t.try("list without options", () => sys("paginatedScheduledJobs:default", {}));
    await t.try("arguments", async () => plain(await sys("scheduler:getArgs", { argsId: page[0].argsId })));
    await t.try("arguments of the wrong table", async () => sys("scheduler:getArgs", { argsId: a }));
    await t.try("arguments of nothing", async () => sys("scheduler:getArgs", {}));
    await t.try("as a user", () => go("POST", "/api/query", { path: "_system/frontend/paginatedScheduledJobs:default", args: {}, format: "json" }, null));
    for (const [label, body, key] of [["no key", { id: a }, null], ["bad key", { id: a }, "nope"], ["no body", ""], ["no id", {}], ["not an ID", { id: "nope" }], ["public ID", { id: a }], ["null component", { id: page[0]._id, componentId: null }], ["again", { id: page[0]._id }], ["unknown component", { id: page[0]._id, componentId: "nope" }], ["ID of something else", { id: page[1].argsId }]]) await t.try(`cancel_job: ${label}`, () => go("POST", "/api/cancel_job", body, key));
    await t.try("after them", async () => [await t.http.query("sched:get", { id: a }), await t.http.query("sched:get", { id: b }), await t.http.query("sched:get", { id: c })]);
    await go("POST", "/api/delete_scheduled_functions_table", {});
        const make = async () => { await later("sched:note", { name: "one" }, 100000); await later("sched:note", { name: "two" }, 200000); await later("sched:actNote", { name: "three" }, 300000); };
    const left = async () => (await jobsOf(t)).map((j) => [j.udfPath, j.state.type]);
    const base = Date.now(); // the timestamps of this route are nanoseconds, more than JavaScript's numbers hold
    const at = (s) => `${base + s * 1000}000000`;
    for (const [label, body, key] of [["no key", {}, null], ["no body", ""], ["one path", { udfPath: "sched.js:note" }], ["short path", { udfPath: "sched:note" }], ["bad path", { udfPath: "a b" }], ["empty path", { udfPath: "" }], ["from", `{"startNextTs":${at(150)}}`], ["to", `{"endNextTs":${at(150)}}`], ["between", `{"startNextTs":${at(150)},"endNextTs":${at(250)}}`], ["in milliseconds", { endNextTs: base + 150000 }], ["the wrong way round", `{"startNextTs":${at(250)},"endNextTs":${at(150)}}`], ["too far", '{"endNextTs":18446744073709551615}'], ["too far to start", '{"startNextTs":9223372036854775808}'], ["fraction", { startNextTs: 1.5 }], ["negative", { startNextTs: -5 }], ["negative end", { endNextTs: -5 }], ["text", { startNextTs: "x" }], ["path and time", `{"udfPath":"sched.js:note","endNextTs":${at(150)}}`], ["null component", { componentId: null, componentPath: null }], ["component path", { componentPath: "" }], ["unknown component", { componentId: "nope" }], ["unknown component path", { componentPath: "nope" }], ["all", {}]]) {
      await go("POST", "/api/delete_scheduled_functions_table", {});
      await make();
      await t.try(`cancel_all_jobs: ${label}`, async () => [await go("POST", "/api/cancel_all_jobs", body, key), await left()]);
    }
    const [done] = await t.http.mutation("sched:run", { fn: "sched:note", args: { name: "sched table" } });
    await settled(t, done);
    for (const [label, body, key] of [["no key", {}, null], ["no body", ""], ["unknown component", { componentId: "nope" }], ["all", {}], ["again", { componentId: null }]]) await t.try(`delete table: ${label}`, async () => [await go("POST", "/api/delete_scheduled_functions_table", body, key), await left(), await t.http.query("sched:get", { id: done }).catch((e) => e.message)]);
    await t.try("the table still works", async () => settled(t, (await t.http.mutation("sched:run", { fn: "sched:note", args: { name: "sched table" } }))[0]));
    for (const p of ["cancel_job", "cancel_all_jobs", "delete_scheduled_functions_table"]) await t.try(`GET ${p}`, () => go("GET", `/api/${p}`));
    await t.cli("data", ["data", "_scheduled_functions", "--limit", "1", "--format", "jsonLines"]);
  },

  // A paused deployment starts nothing, and makes up for it afterwards.
  async schedPaused(t) {
    const go = admin(t), sys = system(t);
    const ids = [...(await t.http.mutation("sched:run", { fn: "sched:note", args: { name: "sched paused" }, delay: 400, times: 3 })), ...(await t.http.mutation("sched:run", { fn: "sched:actNote", args: { name: "sched pausedA" }, delay: 400 }))];
    await t.try("pause", () => go("POST", "/api/v1/pause_deployment", {}));
    const crons = async () => ((await sys("listCronJobRuns:default")).value ?? []).filter((r) => r.name === "every second").map((r) => r.ts).sort().at(-1);
    await sleep(1200); // One that was due already may still run.
    const last = await crons();
    await sleep(2500);
    t.rec("no cron ran", last === (await crons()));
    const view = await jobsOf(t);
    await t.try("they wait", () => view.filter((j) => /note|actNote/.test(j.udfPath)).map((j) => [j.udfPath, j.state.type]).sort());
    await t.try("unpause", () => go("POST", "/api/v1/unpause_deployment", {}));
    await t.try("they ran", async () => { for (const id of ids) await settled(t, id); return [await t.http.query("sched:states", { ids }), await t.http.query("sched:value", { name: "sched paused" }), await t.http.query("sched:value", { name: "sched pausedA" })]; });
    await t.try("the runs in between were skipped", () => until(async () => (await sys("listCronJobRuns:default")).value.filter((r) => r.name === "every second" && r.status.type === "canceled").map((r) => { const { num_canceled, ...rest } = r.status; return plain({ ...r, _id: "<id>", status: { ...rest, some: Number(num_canceled) >= 1 } }); })[0]));
  },

  async schedCrons(t) {
    const go = admin(t), sys = system(t);
    const jobs = async () => ((await sys("listCronJobs:default")).value ?? []).sort((a, b) => a.name.localeCompare(b.name));
    const runs = async (name) => ((await sys("listCronJobRuns:default")).value ?? []).filter((r) => r.name === name).sort((a, b) => (a.ts < b.ts ? -1 : 1));
    // The minute and second of the next run are drawn by lot unless the schedule says them.
    const when = (j) => { const d = new Date(Number(BigInt(j.nextRun.nextTs) / 1000000n)); return [j.name, /hourly|\*$/.test(j.cronSpec.cronSchedule.type) ? d.getUTCMinutes() : d.toISOString().slice(0, 16)]; };
    // Lets an hour end that is about to, because both backends must see the same one.
    while (3600_000 - (Date.now() % 3600_000) < 30_000) await sleep(500);
    await until(async () => (await runs("sched talks")).length && (await runs("sched action")).length > 1);
    const shown = (j) => plain({ ...j, lastRun: j.lastRun && Object.keys(j.lastRun).sort(), nextRun: { ...j.nextRun, state: j.nextRun.state.type, cronJobId: j.nextRun.cronJobId === j._id, prevTs: typeof j.nextRun.prevTs } });
    await t.try("list", async () => (await jobs()).map((j) => ({ ...shown(j), nextRun: { ...shown(j).nextRun, state: "any" } })));
    await t.try("when", async () => (await jobs()).filter((j) => !/interval/.test(j.cronSpec.cronSchedule.type)).map(when));
    await t.try("as a user", () => go("POST", "/api/query", { path: "_system/frontend/listCronJobs:default", args: {}, format: "json" }, null));
    await t.try("wrong arguments", () => sys("listCronJobRuns:default", { x: 1 }));
    for (const n of ["every second", "sched fails", "sched action", "sched talks"]) await t.try(`run of ${n}`, async () => plain({ ...(await runs(n)).filter((r) => r.status.type !== "canceled").at(-1), _id: "<id>" }));
    await t.try("a failed run leaves nothing", () => t.http.query("sched:value", { name: "sched cron fails" }));
    await t.try("logs are few", async () => (await until(async () => (await runs("every second")).length === 5)) && (await sleep(2300), (await runs("every second")).length));
    await t.try("a second apart", async () => { const r = (await runs("every second")).filter((x) => x.status.type === "success").map((x) => BigInt(x.ts)); return r.length > 1 && (r.at(-1) - r.at(-2)) % 1000000000n === 0n; });

    // A push changes them: what is the same goes on, what is new starts, what is gone goes with its log.
    const file = t.tmp("convex/crons.ts");
    const original = fs.readFileSync(file, "utf8");
    const before = Object.fromEntries((await jobs()).map((j) => [j.name, j]));
    const deploy = ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"];
    t.write(file, `import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
const crons = cronJobs();
crons.interval("sched talks", { minutes: 90 }, internal.schedCrons.talks, { times: 3 });
crons.daily("daily", { hourUTC: 4, minuteUTC: 15 }, internal.more.mark, { name: "daily" });
crons.weekly("sched weekly", { dayOfWeek: "sunday", hourUTC: 23, minuteUTC: 59 }, internal.sched.note, { name: "other arguments" });
crons.interval("sched long", { hours: 1 }, internal.schedCrons.long, {});
crons.interval("sched longA", { hours: 1 }, internal.schedCrons.longA, {});
crons.interval("sched slow", { seconds: 1 }, internal.schedCrons.slow, {});
crons.interval("sched args", { seconds: 1 }, internal.sched.note, {} as any);
for (const [i, c] of ${JSON.stringify(GOOD)}.entries()) crons.cron("sched x" + i, c, internal.sched.note, { name: "never" });
export default crons;
`);
    await t.cli("change the crons", deploy);
    await t.try("list after the push", async () => (await jobs()).map((j) => { const b = before[j.name]; return [j.name, b ? { same: b._id === j._id, next: b.nextRun.nextTs === j.nextRun.nextTs, spec: j.cronSpec } : j.cronSpec.udfPath]; }));
    await t.try("when after the push", async () => (await jobs()).filter((j) => !/interval/.test(j.cronSpec.cronSchedule.type)).map(when));
    await t.try("logs of the gone ones", async () => (await runs("every second")).length);
    for (const n of ["sched long", "sched longA", "sched args"]) await t.try(`run of ${n}`, async () => { await until(async () => (await runs(n)).length); return plain({ ...(await runs(n))[0], _id: "<id>" }); });
    await t.try("a slow one skips", () => until(async () => { const r = await runs("sched slow"); const s = r.find((x) => x.status.type === "canceled"); return s && r.some((x) => x.status.type === "success") ? [plain({ ...s, _id: "<id>", status: { ...s.status, num_canceled: Number(s.status.num_canceled) >= 1 } }), plain({ ...r.find((x) => x.status.type === "success"), _id: "<id>" })] : null; }));
    // Impossible ones. A push that only starts changes nothing.
    const mod = (path, source) => ({ path, source, environment: "isolate" });
    const start = (cron, kind = "Mutation") => go("POST", "/api/deploy2/start_push", { adminKey: t.target.adminKey, dryRun: false, functions: "convex/", componentDefinitions: [], nodeDependencies: [], appDefinition: { definition: null, dependencies: [], schema: null, unchangedModuleHashes: [], udfServerVersion: "1.52.0", changedModules: [mod("a.js", `export const m = Object.assign((x) => x, { is${kind}: true, isPublic: true, exportArgs: () => '{"type":"any"}', exportReturns: () => '{"type":"any"}', invoke${kind}: async () => "null", _handler: () => null });`), mod("crons.js", `export default { isCrons: true, export: () => ${JSON.stringify(JSON.stringify({ x: { name: "a:m", args: [{}], schedule: { type: "cron", cron } } }))} };`)] } });
    for (const c of BAD) await t.try(`impossible ${c}`, async () => { const r = await start(c); return r.status === 200 ? 200 : r; });
    await t.try("a cron of a query", () => start("0 0 1 * *", "Query"));
    await t.try("possible, but never", async () => { const r = await start("0 0 31W 2 *"); return [r.status, r.status === 200 && (await go("POST", "/api/deploy2/finish_push", { adminKey: t.target.adminKey, dryRun: false, startPush: r.body }))]; });
    t.write(file, original);
    await t.cli("restore the app", deploy);
    await t.try("they are back", async () => (await jobs()).map((j) => j.name));
  },

  // Jobs and crons of components have tables of their own.
  async schedComponents(t) {
    const go = admin(t), sys = system(t);
    const convex = (p) => t.tmp(path.join("convex", p));
    const deploy = ["deploy", "--typecheck", "disable", "-y"];
    const q = (p, args = {}, componentPath) => go("POST", "/api/function", { path: p, args, format: "json", ...(componentPath ? { componentPath } : {}) }).then((r) => r.body);
    fs.mkdirSync(convex("schedComp"));
    t.write(convex("convex.config.ts"), `import { defineApp } from "convex/server";\nimport c from "./schedComp/convex.config";\nconst app = defineApp();\napp.use(c, { name: "schedC" });\nexport default app;\n`);
    t.write(convex("schedComp/convex.config.ts"), `import { defineComponent } from "convex/server";\nexport default defineComponent("schedComp");\n`);
    t.write(convex("schedComp/schema.ts"), `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ marks: defineTable({ name: v.string() }) });\n`);
    t.write(convex("schedComp/crons.ts"), `import { cronJobs } from "convex/server";\nimport { internal } from "./_generated/api";\nconst crons = cronJobs();\ncrons.interval("inside", { seconds: 1 }, internal.jobs.mark, { name: "cron" });\nexport default crons;\n`);
    t.write(convex("schedComp/jobs.ts"), `import { mutation, query, action, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
export const mark = internalMutation({ args: { name: v.string() }, handler: async (ctx, a) => { await ctx.db.insert("marks", a); } });
export const open = mutation({ args: { name: v.string() }, handler: async (ctx, a) => { await ctx.db.insert("marks", a); } });
export const fails = internalMutation({ args: {}, handler: () => { throw new Error("inside"); } });
export const read = internalMutation({ args: {}, handler: () => 1 });
export const sched = mutation({ args: { name: v.string(), delay: v.number() }, handler: async (ctx, { name, delay }) => await ctx.scheduler.runAfter(delay, internal.jobs.mark, { name }) });
export const schedA = action({ args: { name: v.string(), delay: v.number() }, handler: async (ctx, { name, delay }) => await ctx.scheduler.runAfter(delay, internal.jobs.mark, { name }) });
export const schedFails = mutation({ args: {}, handler: async (ctx) => await ctx.scheduler.runAfter(0, internal.jobs.fails, {}) });
export const cancel = mutation({ args: { id: v.string() }, handler: async (ctx, { id }) => { await ctx.scheduler.cancel(id as any); } });
export const cancelA = action({ args: { id: v.string() }, handler: async (ctx, { id }) => { await ctx.scheduler.cancel(id as any); } });
export const job = query({ args: { id: v.string() }, handler: async (ctx, { id }) => await ctx.db.system.get(id as any) });
export const back = mutation({ args: { handle: v.string() }, handler: async (ctx, { handle }) => await ctx.scheduler.runAfter(0, handle as any, { name: "sched back" }) });
export const count = query({ args: { name: v.string() }, handler: async (ctx, { name }) => (await ctx.db.query("marks").collect()).filter((m) => m.name === name).length });
`);
    t.write(convex("schedMounts.ts"), `import { mutation, action } from "./_generated/server";
import { components, internal } from "./_generated/api";
import { createFunctionHandle } from "convex/server";
import { v } from "convex/values";
const c = (components as any).schedC.jobs;
const said = (e: any) => \`\${e.name}: \${e.message}\`.replace(/\\[Request ID: \\w+\\] /, "");
export const into = mutation({ args: { delay: v.number() }, handler: async (ctx, { delay }) => await ctx.scheduler.runAfter(delay, c.open, { name: "into" }) });
export const intoA = action({ args: { delay: v.number() }, handler: async (ctx, { delay }) => await ctx.scheduler.runAfter(delay, c.open, { name: "intoA" }) });
export const hidden = mutation({ args: {}, handler: async (ctx) => await ctx.scheduler.runAfter(0, c.mark, { name: "hidden" }).catch(said) });
export const missing = mutation({ args: {}, handler: async (ctx) => await ctx.scheduler.runAfter(0, (components as any).nope.jobs.x, {}).catch(said) });
export const back = mutation({ args: {}, handler: async (ctx) => await ctx.runMutation(c.back, { handle: await createFunctionHandle(internal.sched.note) }) });
export const within = mutation({ args: {}, handler: async (ctx) => { const id = await ctx.runMutation(c.sched, { name: "within", delay: 0 }); return [typeof id, await ctx.db.system.get(id).then((d) => d, said), await ctx.scheduler.cancel(id).then(() => "canceled", said)]; } });
`);
    await t.cli("mount", deploy);
    const C = "schedC";
    const id = ((await sys("components:list")).value ?? []).find((c) => c.path === C)?.id;
    const over = (job, component) => until(async () => { const j = await q(component ? "jobs:job" : "sched:get", { id: job }, component); return /success|failed|canceled/.test(j.value?.state?.kind) ? j : null; });
    for (const f of ["into", "intoA"]) await t.try(f, async () => { const job = (await q(`schedMounts:${f}`, { delay: 0 })).value; return [await over(job), await q("jobs:count", { name: f }, C)]; });
    for (const f of ["hidden", "missing", "within"]) await t.try(f, () => q(`schedMounts:${f}`));
    await t.try("back to the app", async () => { const job = (await q("schedMounts:back")).value; return [await over(job, C), await q("sched:value", { name: "sched back" })]; });
    await t.try("in the component", async () => over((await q("jobs:sched", { name: "a", delay: 0 }, C)).value, C));
    await t.try("in the component, by its action", async () => over((await q("jobs:schedA", { name: "b", delay: 0 }, C)).value, C));
    await t.try("fails in the component", async () => over((await q("jobs:schedFails", {}, C)).value, C));
    const later = (await q("jobs:sched", { name: "later", delay: 600000 }, C)).value;
    await t.try("cancelled by its action", async () => { const r = await q("jobs:cancelA", { id: later }, C); return [r, (await q("jobs:job", { id: later }, C)).value?.state]; });
    await t.try("cancelled by its mutation", async () => { const r = await q("jobs:cancel", { id: later }, C); return [r, (await q("jobs:job", { id: later }, C)).value?.state]; });
    await q("jobs:sched", { name: "later", delay: 600000 }, C);
    await q("schedMounts:into", { delay: 600000 });
    const view = await jobsOf(t, { componentId: id });
    await t.try("list of the component", () => plain(view));
    await t.try("arguments in the component", async () => plain(await sys("scheduler:getArgs", { argsId: view[0].argsId, componentId: id })));
    await t.try("list of the app", async () => plain((await jobsOf(t)).filter((j) => /jobs/.test(j.udfPath))));
    await t.try("list of an unknown component", () => jobsOf(t, { componentId: "nope" }));
    await t.try("cancel in the wrong place", () => go("POST", "/api/cancel_job", { id: view[0]._id }));
    await t.try("cancel in the component", async () => [await go("POST", "/api/cancel_job", { id: view[0]._id, componentId: id }), (await jobsOf(t, { componentId: id })).length]);
    await q("jobs:sched", { name: "later", delay: 600000 }, C);
    await t.try("cancel all by path", async () => [await go("POST", "/api/cancel_all_jobs", { componentPath: C, udfPath: "jobs.js:mark", componentId: id }), (await jobsOf(t, { componentId: id })).length]);
    await t.try("cancel all of what runs there", async () => [await go("POST", "/api/cancel_all_jobs", { componentPath: C, udfPath: "jobs.js:open" }), (await jobsOf(t)).filter((j) => /jobs/.test(j.udfPath)).length]);
    await t.try("delete the component's table", async () => [await go("POST", "/api/delete_scheduled_functions_table", { componentId: id }), await q("jobs:job", { id: later }, C)]);
    await t.try("cron in the component", async () => { await until(async () => (await q("jobs:count", { name: "cron" }, C)).value > 1); const [j] = (await sys("listCronJobs:default", { componentId: id })).value; const r = (await sys("listCronJobRuns:default", { componentId: id })).value; return [j.name, j.cronSpec, plain({ ...r.at(-1), _id: "<id>" }), (await sys("listCronJobs:default")).value.some((x) => x.name === "inside")]; });
    // The app forgets the component while it still has work.
    const orphan = (await q("schedMounts:into", { delay: 6000 })).value;
    for (const f of ["convex.config.ts", "schedMounts.ts", "schedComp"]) fs.rmSync(convex(f), { recursive: true });
    await t.cli("unmount", deploy);
    await t.try("no function any more", async () => { const j = await until(async () => { const j = await q("sched:get", { id: orphan }); return j.value?.state.kind === "pending" ? null : j; }, 15000); return j; });
    await clean(t);
  },
};

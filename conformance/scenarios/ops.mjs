// Logs, metrics, log streams, the audit log, usage limits and integrations. What depends on time or
// load is compared by shape: `plain` keeps whether there was a time or a duration, not which.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import { ConvexClient } from "convex/browser";
import { anyApi } from "convex/server";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 15000) => { for (const end = Date.now() + ms; ; await sleep(60)) { const v = await f(); if (v || Date.now() > end) return v; } };
const CLI = { "convex-client": "npm-cli-1.30.0" };

const admin = (t) => async (method, url, body, headers = {}, key = t.target.adminKey) => {
  const auth = key ? { authorization: `Convex ${key}` } : {};
  const r = await t.fetch(url, { method, headers: { "content-type": "application/json", ...auth, ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const call = (t) => async (kind, path, args = {}, headers = {}) => (await admin(t)("POST", `/api/${kind}`, { path, args, format: "json" }, headers, null)).body;
const system = (t) => async (path, args = {}) => (await admin(t)("POST", "/api/query", { path: `_system/frontend/${path}`, args, format: "json" })).body;

// A name for each request, execution and so on, in the order in which they appear.
const namer = () => { const seen = new Map(); return (kind, v) => { const k = kind + v; if (!seen.has(k)) seen.set(k, `<${kind} ${[...seen.keys()].filter((x) => x.startsWith(kind)).length + 1}>`); return seen.get(k); }; };
const IDS = { requestId: "request", request_id: "request", executionId: "execution", parentExecutionId: "execution", execution_id: "execution" };
const TIMES = new Set(["timestamp", "executionTimestamp", "_time", "createTime"]);
const SPANS = new Set(["executionTime", "userExecutionTime", "execution_time_ms", "user_execution_time_ms"]);
const plain = (v, name, key = "") => {
  if (Array.isArray(v)) return v.filter((x) => !JSON.stringify(x).includes("@@syscall")).map((x) => plain(x, name));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x, name, k)]));
  if (IDS[key] && typeof v === "string") return name(IDS[key], v);
  if (TIMES.has(key) && typeof v === "number") return v > 1.6e12 && v < 3e12 ? "<ms>" : v > 1.6e9 && v < 3e9 ? "<s>" : v;
  if (SPANS.has(key) && typeof v === "number") return key.endsWith("ms") ? (v >= 0 && v < 60000 ? "<took>" : v) : v === 0 ? 0 : v > 0 && v < 60 ? "<took>" : v;
  // Where the bundler put a line is none of our business here.
  if (key === "error" || key === "error_message") return typeof v === "string" ? v.replace(/\n {4}at .*(\n {4}at .*)*/g, "\n    <frames>") : v;
  return v;
};
const mine = (e) => /^ops:|^(GET|POST) \/(ops|nothing-of-ops)/.test(e.identifier);
// Several nodes write down what ran at different moments, so with them something earlier may come after
// what is last. Then we wait until everything has come, and compare it in any order (see
// cluster-tests/tests/conformance.mjs).
const stragglers = (ms) => (+process.env.OPENCVX_NODES > 1 ? sleep(ms) : null);
// Every entry since `cursor`, until the one that `last` accepts.
const follow = async (t, url, cursor, last, headers = {}, whose = mine) => {
  const out = [], from = cursor;
  let again = +process.env.OPENCVX_NODES > 1;
  await until(async () => {
    if (again && out.some(last)) { again = false; await stragglers(700); out.length = 0; cursor = from; }
    const r = await admin(t)("GET", `${url}cursor=${cursor}`, undefined, headers);
    if (r.status !== 200) return true;
    cursor = r.body.newCursor;
    out.push(...r.body.entries.filter(whose));
    return !again && out.some(last);
  });
  return { entries: out, cursor };
};
// The cursor after everything until now. Logs may be some moments late, so it has to stand still.
const now = async (t) => {
  await call(t)("query", "ops:quiet", { n: Math.random() });
  const at = async () => (await admin(t)("GET", "/api/stream_function_logs?cursor=0&sessionId=3f0f4b0e-0000-4000-8000-000000000000&clientRequestCounter=1")).body.newCursor;
  let c = 0;
  await until(async () => { const old = c; await sleep(400); c = await at(); return c > 0 && c === old; });
  return c;
};

const ends = (id, n = 1) => { let seen = 0; return (e) => e.kind === "Completion" && e.identifier === id && ++seen >= n; };

// Takes what is delivered. An address with ?s=N answers with that status, and `fail` is how many of
// the next requests get a 503.
const receiver = async () => {
  const o = { got: [], fail: 0 };
  const s = http.createServer(async (req, res) => {
    let text = "";
    req.setEncoding("utf8");
    try { for await (const c of req) text += c; } catch { return; }
    const ok = !o.fail, status = ok ? Number(new URL(req.url, "http://x").searchParams.get("s") ?? 200) : 503;
    if (!ok) o.fail--;
    let events = [];
    if (/^\/(in|a|b|x)/.test(req.url)) try { events = text.startsWith("[") ? JSON.parse(text) : text.split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch {}
    o.got.push({ method: req.method, url: req.url, headers: req.headers, text, events, ok: status < 400 });
    const to = new URL(req.url, "http://x").searchParams.get("to");
    if (to && status >= 300 && status < 400) res.setHeader("location", to);
    res.statusCode = status; res.end("{}");
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  s.unref();
  return Object.assign(o, { url: `http://127.0.0.1:${s.address().port}`, stop: () => (s.close(), s.closeAllConnections()) });
};

export const scenarios = {
  // Every kind of function, how it ends, and how both streams tell it.
  async opsLogs(t) {
    const req = admin(t), run = call(t);
    const from = await now(t);
    const steps = [
      ["query", "query", "ops:read", { k: "logs" }], ["again, from memory", "query", "ops:read", { k: "logs" }], ["mutation", "mutation", "ops:write", { k: "logs" }], ["after a write", "query", "ops:read", { k: "logs" }],
      ["bad arguments", "query", "ops:read", {}], ["no such function", "query", "ops:nope", {}], ["another kind", "mutation", "ops:read", { k: "x" }], ["error", "mutation", "ops:fails", { how: "plain" }], ["application error", "mutation", "ops:fails", { how: "convex" }], ["long lines", "query", "ops:long", {}],
    ];
    for (const [label, kind, path, args] of steps) t.rec(`run: ${label}`, (await run(kind, path, args)).status);
    // One mark that is certainly last, because entries come in the order in which things ended.
    await run("query", "ops:many", { n: 300 });
    const texts = await follow(t, "/api/stream_udf_execution?", from, ends("ops:many"));
    const lines = await follow(t, "/api/stream_function_logs?", from, ends("ops:many"), CLI);
    const old = await follow(t, "/api/app_metrics/stream_udf_execution?", from, ends("ops:many"));
    const older = await follow(t, "/api/app_metrics/stream_function_logs?", from, ends("ops:many"));
    const tell = (label, xs) => { const n = namer(); xs.forEach((e, i) => t.rec(`${label} ${i}: ${e.kind} ${e.identifier}`, plain(e, n))); };
    tell("text", texts.entries);
    tell("lines", lines.entries);
    t.rec("the old addresses say the same", [t.show(old.entries) === t.show(texts.entries), t.show(older.entries) === t.show(texts.entries)]);
    // The same request twice gives the same answer, and nothing is new after the last cursor.
    const again = await req("GET", `/api/stream_udf_execution?cursor=${from}`);
    t.rec("cursor", { grows: again.body.newCursor >= texts.cursor, number: typeof again.body.newCursor });
    for (const [label, q, key] of [["no cursor", ""], ["cursor text", "?cursor=x"], ["two cursors", "?cursor=1&cursor=2"], ["nobody", "?cursor=0", null], ["bad key", "?cursor=0", "nope|00"]]) {
      await t.try(`functions: ${label}`, () => req("GET", `/api/stream_function_logs${q}`, undefined, {}, key));
      await t.try(`executions: ${label}`, () => req("GET", `/api/stream_udf_execution${q}`, undefined, {}, key));
    }
    await t.try("bad session", () => req("GET", "/api/stream_function_logs?cursor=0&sessionId=zz&clientRequestCounter=1"));
    await t.try("bad counter", () => req("GET", "/api/stream_function_logs?cursor=0&sessionId=zz&clientRequestCounter=x"));
    await t.try("another session", async () => { const r = await req("GET", "/api/stream_function_logs?cursor=0&sessionId=3f0f4b0e-0000-4000-8000-000000000000&clientRequestCounter=1"); return { entries: r.body.entries, moved: r.body.newCursor > 0 }; });
  },

  // Actions tell their lines while they run. What they call names them as its parent.
  // The same for actions in Node.js, whose lines take another way.
  async opsNode(t) {
    const from = await now(t), run = call(t);
    for (const [path, args] of [["nodeActs:give", { v: 1 }], ["nodeErrors:print", { kind: "levels" }], ["nodeErrors:print", { kind: "many" }], ["nodeErrors:fail", { kind: "plain" }], ["nodeErrors:fail", { kind: "convex" }], ["nodeActs:typed", { n: "x" }], ["nodeFar:callNode", { v: 1 }]]) t.rec(`${path} ${args.kind ?? ""}`, (await run("action", path, args)).status);
    await run("query", "ops:many", { n: 1 });
    const { entries } = await follow(t, "/api/stream_function_logs?", from, ends("ops:many"), CLI, (e) => /^(node|ops:many)/.test(e.identifier));
    const n = namer(), lines = new Map();
    for (const e of entries.filter((e) => e.kind === "Progress")) { const x = lines.get(e.executionId) ?? { ...e, logLines: [] }; x.logLines.push(...e.logLines); lines.set(e.executionId, x); }
    entries.filter((e) => e.kind === "Completion").forEach((e, i) => { t.rec(`end ${i}: ${e.identifier}`, plain(e, n)); if (lines.has(e.executionId)) t.rec(`lines ${i}: ${e.identifier}`, plain(lines.get(e.executionId), n)); });
  },
  async opsActions(t) {
    const req = admin(t), run = call(t);
    const from = await now(t);
    t.rec("action", (await run("action", "ops:act", { k: "acts" })).status);
    await follow(t, "/api/stream_udf_execution?", from, ends("ops:later"));
    t.rec("action fails", (await run("action", "ops:act", { k: "acts", fail: true })).status);
    await follow(t, "/api/stream_udf_execution?", from, ends("ops:later", 2));
    t.rec("bad arguments", (await run("action", "ops:act", {})).status);
    for (const [m, p] of [["GET", "/ops/page"], ["GET", "/ops/page?status=503"], ["GET", "/ops/page?fail=1"], ["POST", "/ops/under/x"], ["GET", "/nothing-of-ops"]]) t.rec(`${m} ${p}`, (await fetch(t.target.siteUrl + p, { method: m })).status);
    // The end of a request may be written down a moment after its answer.
    await sleep(100);
    await run("query", "ops:many", { n: 1 });
    const { entries } = await follow(t, "/api/stream_function_logs?", from, ends("ops:many"), CLI);
    const n = namer();
    // A progress entry may hold one line or several.
    const lines = new Map();
    for (const e of entries.filter((e) => e.kind === "Progress")) { const x = lines.get(e.executionId) ?? { ...e, logLines: [] }; x.logLines.push(...e.logLines); lines.set(e.executionId, x); }
    // What the action schedules may end before it or after it.
    const ended = entries.filter((e) => e.kind === "Completion"), later = (e) => e.identifier === "ops:later";
    const known = [...ended.filter((e) => !later(e)), ...ended.filter(later)];
    known.forEach((e, i) => { t.rec(`end ${i}: ${e.identifier}`, plain(e, n)); if (lines.has(e.executionId)) t.rec(`lines ${i}: ${e.identifier}`, plain(lines.get(e.executionId), n)); });
    const texts = await follow(t, "/api/stream_udf_execution?", from, ends("ops:many"));
    const m = namer();
    texts.entries.filter((e) => /Action/.test(e.udfType)).forEach((e, i) => t.rec(`text ${i}: ${e.identifier}`, plain(e, m)));
    // Lines arrive before the action has ended.
    const mid = await now(t);
    const slow = run("action", "ops:act", { k: "slow", wait: 2500 });
    let seen = [];
    await until(async () => { const r = await req("GET", `/api/stream_function_logs?cursor=${mid}`, undefined, CLI); seen = r.body.entries.filter((e) => e.identifier === "ops:act"); return seen.length; }, 2000);
    t.rec("while it runs", { some: seen.length > 0, kinds: [...new Set(seen.map((e) => e.kind))] });
    await slow;
  },

  // A long poll answers as soon as something happens, wherever that is.
  async opsWaits(t) {
    const req = admin(t), run = call(t);
    const from = await now(t);
    const got = follow(t, "/api/stream_function_logs?", from, ends("ops:quiet"), CLI);
    await sleep(300);
    const t0 = Date.now();
    await run("query", "ops:quiet", { n: 0.25 });
    const r = await got;
    t.rec("it came", { found: r.entries.some((e) => e.identifier === "ops:quiet"), soon: Date.now() - t0 < 3000 });
    // A client asks for the lines of its own request.
    const c = new ConvexClient(t.target.url, { logger: false });
    const session = c.client.sessionId, at = await now(t);
    await c.mutation(anyApi.ops.write, { k: "socket" });
    await c.action(anyApi.ops.act, { k: "socket" });
    await run("query", "ops:many", { n: 1 });
    await follow(t, "/api/stream_udf_execution?", at, ends("ops:many"));
    for (const n of [0, 1, 2, 3]) await t.try(`request ${n}`, async () => {
      const r = await req("GET", `/api/stream_function_logs?cursor=${at}&sessionId=${session}&clientRequestCounter=${n}`, undefined, CLI);
      return [...new Set(r.body.entries.map((e) => `${e.kind} ${e.udfType} ${e.identifier} ${e.caller ?? ""}`))];
    });
    await c.close();
    const { entries } = await follow(t, "/api/stream_udf_execution?", at, ends("ops:many"));
    const n = namer();
    entries.filter((e) => e.caller === "SyncWorker").forEach((e, i) => t.rec(`from a session ${i}`, plain(e, n)));
  },

  async opsErrors(t) {
    const req = admin(t), run = call(t);
    await run("mutation", "ops:fails", { how: "first" });
    await run("query", "ops:absent", {});
    await run("mutation", "ops:fails", { how: "second" });
    await run("action", "ops:act", { k: "err", fail: true });
    let r;
    await until(async () => { r = await req("GET", "/api/recent_errors"); const es = r.body.entries; return es.findIndex((e) => e.error?.includes("second")) >= 0 && es.at(-1).identifier === "ops:act"; });
    const n = namer();
    t.rec("cursor", r.body.newCursor);
    r.body.entries.filter((e) => /^ops:(fails|absent|act)$/.test(e.identifier)).slice(-3).forEach((e) => t.rec(`error of ${e.identifier}`, plain(e, n)));
    await t.try("nobody", () => req("GET", "/api/recent_errors", undefined, {}, null));
  },

  // Series over time. Where the buckets begin depends on when the server started, so a series is
  // compared by its sum, and by whether it says nothing before and after what is known.
  async opsMetrics(t) {
    const req = admin(t), run = call(t);
    const s = (n) => ({ secs_since_epoch: Math.floor(Date.now() / 1000) + n, nanos_since_epoch: 0 });
    const w = (o = {}) => encodeURIComponent(JSON.stringify({ start: s(-600), end: s(200), num_buckets: 5, ...o }));
    const get = (p) => req("GET", `/api/app_metrics/${p}`);
    const near = (x) => Math.round(x * 1e4) / 1e4;
    const sum = (ps) => Array.isArray(ps) && ps.every((p) => Array.isArray(p) && p[0]?.secs_since_epoch) ? { buckets: ps.length, sum: near(ps.reduce((a, [, v]) => a + (v ?? 0), 0) * 160) } : ps;
    const most = (ps) => (Array.isArray(ps) ? { buckets: ps.length, most: Math.max(-1, ...ps.map(([, v]) => v ?? -1)) } : ps);
    await run("query", "ops:read", { k: "metrics" }); await run("query", "ops:read", { k: "metrics" }); await run("query", "ops:read", { k: "metrics" }); await run("query", "ops:read", {});
    await run("mutation", "ops:write", { k: "metrics" }); await run("mutation", "ops:fails", { how: "metrics" }); await run("action", "ops:act", { k: "metrics" });
    await fetch(t.target.siteUrl + "/ops/page");
    await sleep(2500);
    const f = "&path=ops:quiet&udfType=Query";
    const base = {};
    // Other scenarios may run the same functions, so only what is added counts.
    const rate = async (metric, path, type) => { const r = await get(`udf_rate?window=${w()}&metric=${metric}&path=${encodeURIComponent(path)}&udfType=${type}`); return r.status === 200 ? sum(r.body).sum : r; };
    const ask = [["invocations", "ops:quiet", "Query"], ["errors", "ops:quiet", "Query"], ["cacheHits", "ops:quiet", "Query"], ["cacheMisses", "ops:quiet", "Query"], ["subscriptionInvalidations", "ops:quiet", "Query"], ["errors", "ops:fails", "Mutation"], ["invocations", "ops:fails", "Mutation"], ["invocations", "ops:act", "Action"], ["invocations", "ops:later", "Mutation"], ["invocations", "GET /ops/page", "HttpAction"], ["errors", "GET /ops/page", "HttpAction"]];
    for (const a of ask) base[a.join()] = await rate(...a);
    await run("query", "ops:quiet", { n: 101 }); await run("query", "ops:quiet", { n: 101 }); await run("query", "ops:quiet", { n: 101 }); await run("query", "ops:quiet", { n: "x" });
    await run("mutation", "ops:fails", { how: "metrics" }); await run("action", "ops:act", { k: "metrics" }); await fetch(t.target.siteUrl + "/ops/page?fail=1");
    await sleep(2500);
    for (const a of ask) t.rec(`added: ${a.join(" ")}`, near((await rate(...a)) - base[a.join()]));
    for (const m of ["invocations", "errors"]) await t.try(`unknown function, ${m}`, async () => sum((await get(`udf_rate?window=${w()}&metric=${m}&path=never:was&udfType=Query`)).body));
    await t.try("without a type", async () => (await get(`udf_rate?window=${w()}&metric=errors&path=ops:quiet`)).status);
    await t.try("in a component", async () => sum((await get(`udf_rate?window=${w()}&metric=invocations&path=ops:quiet&udfType=Query&componentPath=nope`)).body));
    await t.try("by its other name", async () => (await get(`udf_rate?window=${w()}&metric=errors&udfPath=ops:quiet&udfType=query`)).status);
    await t.try("hits in percent", async () => { const r = await get(`cache_hit_percentage?window=${w()}${f}`); const v = Math.max(...r.body.map((x) => x[1] ?? -1)); return { buckets: r.body.length, sane: v > 0 && v < 100 }; });
    await t.try("latency", async () => (await get(`latency_percentiles?window=${w()}${f}&percentiles=${encodeURIComponent("[99,50,90]")}`)).body.map(([p, ps]) => [p, ps.length, ps.every(([, v]) => v === null || (v >= 0 && v < 5)), ps.some(([, v]) => v > 0)]));
    await t.try("rows written", async () => { const r = (await get(`table_rate?window=${w()}&name=opsRows&metric=rowsWritten`)).body; return { some: sum(r).sum > 0, buckets: r.length }; });
    await t.try("rows read", async () => sum((await get(`table_rate?window=${w()}&name=opsRows&metric=rowsRead`)).body));
    await t.try("no such table", async () => sum((await get(`table_rate?window=${w()}&name=nothere&metric=rowsRead`)).body));
    for (const r of ["cache_hit_percentage_top_k", "failure_percentage_top_k", "function_call_count_top_k"]) {
      await t.try(`${r}: names`, async () => { const { body } = await get(`${r}?window=${w()}&k=25`); return body.map(([n]) => n).filter((n) => /^(ops.js:(quiet|fails|read)|GET \/ops)/.test(n)).sort(); });
      await t.try(`${r}: one`, async () => { const { body } = await get(`${r}?window=${w()}&k=1`); return [body.length, body.at(-1)[0], body.every(([, ps]) => ps.length === 5)]; });
    }
    await t.try("failures", async () => { const { body } = await get(`failure_percentage_top_k?window=${w()}&k=25`); return most(body.find(([n]) => n === "ops.js:fails")?.[1]); });
    await t.try("concurrency", async () => Object.fromEntries(Object.entries((await get(`function_concurrency?window=${w()}`)).body).map(([k, ps]) => [k, ps.length]).filter(([k]) => /isolate/.test(k))));
    await t.try("lag", async () => { const { body } = await get(`scheduled_job_lag?window=${w()}`); return { buckets: body.length, sane: body.every(([, v]) => v === null || (v >= 0 && v < 30)) }; });
    for (const r of ["udf_rate", "udf_rate?window=x", "udf_rate?udfPath=a", "udf_rate?udfPath=a&window=x", "cache_hit_percentage", "cache_hit_percentage?path=a", "latency_percentiles", "latency_percentiles?path=a", "latency_percentiles?path=a&percentiles=x", "table_rate", "table_rate?name=a", "table_rate?name=a&metric=b", "scheduled_job_lag", "active_subscriptions", "function_concurrency", "subscription_invalidations_top_k", "cache_hit_percentage_top_k", "failure_percentage_top_k", "function_call_count_top_k", "function_call_count_top_k?window=x"]) await t.try(r, () => get(r));
    for (const k of [0, 26, -1, "x"]) for (const r of ["cache_hit_percentage_top_k", "failure_percentage_top_k", "function_call_count_top_k", "subscription_invalidations_top_k"]) await t.try(`${r} of ${k}`, () => get(`${r}?window=${w()}&k=${k}`));
    const odd = { "no buckets": { num_buckets: 0 }, "many buckets": { num_buckets: 10001 }, "no time": { end: s(-600), start: s(-600) }, backwards: { start: s(0), end: s(-60) }, "no end": { end: undefined }, "text": { num_buckets: "5" } };
    for (const [l, o] of Object.entries(odd)) await t.try(`window: ${l}`, () => get(`udf_rate?window=${w(o)}&metric=errors${f}`));
    await t.try("window: most buckets", async () => (await get(`udf_rate?window=${w({ num_buckets: 10000 })}&metric=errors${f}`)).body.length);
    for (const [l, q] of [["metric", `metric=nope${f}`], ["type", "metric=errors&path=ops:quiet&udfType=nope"], ["path", "metric=errors&path=a b&udfType=Query"], ["route", "metric=errors&path=ops:quiet&udfType=HttpAction"], ["component", `metric=errors&componentPath=a b${f}`]]) await t.try(`odd ${l}`, () => get(`udf_rate?window=${w()}&${q}`).then((r) => (Array.isArray(r.body) ? sum(r.body) : r)));
    for (const p of ["[]", "[50]", "[1,2,3,4,5,6]", "[101]", "[-1]", "[1.5]", "{}"]) await t.try(`percentiles ${p}`, async () => { const r = await get(`latency_percentiles?window=${w()}${f}&percentiles=${encodeURIComponent(p)}`); return r.status === 200 ? r.body.map((x) => x[0]) : r; });
    for (const n of ["", "a b", "_scheduled_jobs"]) await t.try(`table ${n}`, async () => { const r = await get(`table_rate?window=${w()}&name=${encodeURIComponent(n)}&metric=rowsRead`); return r.status === 200 ? r.body.length : r; });
    await t.try("nobody", () => req("GET", `/api/app_metrics/function_concurrency?window=${w()}`, undefined, {}, null));
  },

  // Who watches, and what makes them look again.
  async opsWatched(t) {
    const req = admin(t), run = call(t);
    const s = (n) => ({ secs_since_epoch: Math.floor(Date.now() / 1000) + n, nanos_since_epoch: 0 });
    const w = () => encodeURIComponent(JSON.stringify({ start: s(-600), end: s(60), num_buckets: 5 }));
    const get = (p) => req("GET", `/api/app_metrics/${p}`).then((r) => r.body);
    const from = await now(t);
    // Those of the scenario before this one may still be going.
    await until(async () => (await get(`active_subscriptions?window=${w()}`)).current === 0);
    const before = (await get(`active_subscriptions?window=${w()}`)).current;
    const c = new ConvexClient(t.target.url, { logger: false });
    let last;
    c.onUpdate(anyApi.ops.read, { k: "watched" }, (v) => (last = v));
    await until(() => last === 0);
    await until(async () => (await get(`active_subscriptions?window=${w()}`)).current > before);
    const open = await get(`active_subscriptions?window=${w()}`);
    t.rec("open", { more: open.current - before, buckets: open.timeseries.length });
    await run("mutation", "ops:write", { k: "watched" });
    await until(() => last === 1);
    const by = async (q) => (await get(`subscription_invalidations_top_k?window=${w()}&k=25${q}`));
    await until(async () => (await by("&path=ops:write&udfType=Mutation")).length);
    await t.try("by table", async () => (await by("&path=ops:write&udfType=Mutation")).map(([n, ps]) => [n, ps.reduce((a, [, v]) => a + (v ?? 0), 0)]));
    await until(async () => (await by("")).some(([n]) => n.includes("opsRows")));
    await t.try("by mutation", async () => (await by("")).map(([n]) => n).filter((n) => n.includes("opsRows")));
    await t.try("rate", async () => (await get(`udf_rate?window=${w()}&metric=subscriptionInvalidations&path=ops:write&udfType=Mutation`)).reduce((a, [, v]) => a + (v ?? 0), 0) > 0);
    await run("query", "ops:many", { n: 1 });
    const { entries } = await follow(t, "/api/stream_udf_execution?", from, ends("ops:many"));
    const n = namer();
    entries.filter((e) => e.caller === "SyncWorker").forEach((e, i) => t.rec(`from the session ${i}`, plain(e, n)));
    await c.close();
    t.rec("closed", await until(async () => (await get(`active_subscriptions?window=${w()}`)).current === before));
  },

  // Every kind of log stream: what may be said when it is made and changed, and what is told of it.
  async opsStreams(t) {
    const req = admin(t), hook = await receiver();
    // Services with an address of their own are asked over the internet, so how that went is left out.
    const tidy = (r, name) => ({ status: r.status, body: JSON.parse(JSON.stringify(r.body ?? null).replaceAll(hook.url.slice(7), "<receiver>"), (k, v) => (k === "hmacSecret" ? /^[0-9a-f]{32}$/.test(v) : k === "roleExternalId" ? /^[A-Za-z0-9]{32}$/.test(v) : k === "id" ? name("stream", v) : v)) });
    const n = namer();
    const go = async (label, method, url, body, key) => { let r; await t.try(label, async () => { r = await req(method, url, body, {}, key); return tidy(r, n); }); return r.body; };
    const settled = async (id) => { let r; await until(async () => { r = await req("GET", `/api/v1/integrations/${id}`); return !/pending|restarting/.test(r.body.status?.type); }, 30000); return r; };
    const V1 = "/api/v1/integrations";
    await go("none", "GET", V1); await go("none, old", "GET", "/api/v1/list_log_streams");
    const good = {
      datadog: { siteLocation: "US3", ddApiKey: "none", ddTags: ["a:b"], service: "me", topics: ["console"] },
      webhook: { url: hook.url + "/a?x=1", format: "jsonl" },
      axiom: { apiKey: "none", datasetName: "d", attributes: [{ key: "k", value: "v" }], ingestUrl: "https://us-east-1.aws.edge.axiom.co" },
      sentry: { dsn: hook.url.replace("//", "//pub@") + "/7", tags: { a: "b" } },
      postHogLogs: { apiKey: "none", host: hook.url, serviceName: "me", topics: ["function_execution", "console"] },
      postHogErrorTracking: { apiKey: "none", host: hook.url },
      s3Export: { bucket: "some-bucket", region: "us-east-1", prefix: "a/b" },
    };
    const ids = {};
    for (const [type, a] of Object.entries(good)) ids[type] = (await go(`create ${type}`, "POST", V1, { logStreamType: type, ...a })).id;
    for (const [type, a] of Object.entries(good)) await go(`create ${type} again`, "POST", type === "webhook" ? "/api/v1/create_log_stream" : V1, { logStreamType: type, ...a });
    for (const [type, id] of Object.entries(ids)) {
      const local = !/datadog|axiom/.test(type);
      await t.try(`get ${type}`, async () => { const r = tidy(await settled(id), n); if (!local) delete r.body.status; return r; });
      const change = { datadog: [{ siteLocation: "EU", service: null, topics: null, ddTags: [] }], webhook: [{ format: "json" }, { url: hook.url + "/b", topics: ["audit_log"] }], axiom: [{ datasetName: "e", ingestUrl: null, attributes: [] }], sentry: [{ tags: null }, { dsn: hook.url.replace("//", "//other:secret@") + "/base/8", tags: { c: "d" } }], postHogLogs: [{ serviceName: null, host: null, topics: null }, { apiKey: "other", host: hook.url + "/" }], postHogErrorTracking: [{ host: hook.url }], s3Export: [{ prefix: null }, { roleArn: "arn:aws:iam::123456789012:role/x" }] }[type];
      for (const [i, c] of change.entries()) {
        await go(`change ${type} ${i}`, i ? "POST" : "PATCH", i ? `/api/v1/update_log_stream/${id}` : `${V1}/${id}`, { logStreamType: type, ...c });
        await t.try(`changed ${type} ${i}`, async () => { const r = tidy(await req("GET", `/api/v1/get_log_stream/${id}`), n); delete r.body.status; return r; });
      }
    }
    await t.try("as the dashboard sees them", async () => (await system(t)("listConfiguredSinks:default")).value.map(({ _id, _creationTime, status, config }) => [n("stream", _id), tidy({ body: config }, n).body]));
    // The order of the list is that of the IDs, which are random.
    await t.try("all", async () => (await req("GET", V1)).body.map((x) => [x.logStreamType, Object.keys(x)]).sort());
    const w = ids.webhook, bad = {
      "no body": "", "no type": {}, "another type": { logStreamType: "nope" }, "text": "x", "without what it needs": { logStreamType: "webhook" },
      "bad format": { logStreamType: "webhook", url: "http://x", format: "xml" }, "bad url": { logStreamType: "webhook", url: "x", format: "json" }, "ftp": { logStreamType: "webhook", url: "ftp://x", format: "json" },
      "no topics": { logStreamType: "webhook", url: hook.url, format: "json", topics: [] }, "topic verification": { logStreamType: "webhook", url: hook.url, format: "json", topics: ["verification"] }, "topic exception": { logStreamType: "webhook", url: hook.url, format: "json", topics: ["console", "exception"] }, "topic unknown": { logStreamType: "webhook", url: hook.url, format: "json", topics: ["nope"] }, "topic custom": { logStreamType: "webhook", url: hook.url, format: "json", topics: ["custom_audit"] },
      "bad site": { logStreamType: "datadog", siteLocation: "XX", ddApiKey: "k", ddTags: [] }, "ingest": { logStreamType: "axiom", apiKey: "k", datasetName: "d", attributes: [], ingestUrl: "https://example.com" }, "bad dsn": { logStreamType: "sentry", dsn: "x" }, "dsn without a key": { logStreamType: "sentry", dsn: "http://x/1" }, "dsn without a project": { logStreamType: "sentry", dsn: "http://k@x" },
      "bad host": { logStreamType: "postHogLogs", apiKey: "k", host: "x" }, "bad host, errors": { logStreamType: "postHogErrorTracking", apiKey: "k", host: "x y" },
      "bad bucket": { logStreamType: "s3Export", bucket: "A", region: "us-east-1" }, "no region": { logStreamType: "s3Export", bucket: "abc", region: "" }, "bad prefix": { logStreamType: "s3Export", bucket: "abc", region: "r", prefix: "a*" }, "more": { logStreamType: "s3Export", bucket: "abc", region: "r", more: 1 }, "more, webhook": { logStreamType: "webhook", url: hook.url, format: "json", more: 1 }, "fields": { logStreamType: "s3Export", bucket: "abc", region: "r", selection: { _other: "included", "": { opsRows: { text: "excluded", _other: "included" } } } },
    };
    for (const type of Object.keys(good)) await go(`delete ${type}`, type === "axiom" ? "POST" : "DELETE", type === "axiom" ? `/api/v1/delete_log_stream/${ids[type]}` : `${V1}/${ids[type]}`);
    await until(async () => (await req("GET", V1)).body.length === 0, 30000);
    for (const [l, b] of Object.entries(bad)) { const { id } = await go(`create: ${l}`, "POST", V1, b); if (id) { await req("DELETE", `${V1}/${id}`); await until(async () => (await req("GET", V1)).body.length === 0, 30000); } }
    for (const [l, id] of [["gone", w], ["not an ID", "nope"]]) {
      await go(`get ${l}`, "GET", `${V1}/${id}`); await go(`change ${l}`, "PATCH", `${V1}/${id}`, { logStreamType: "webhook", format: "json" });
      await go(`delete ${l}`, "DELETE", `${V1}/${id}`); await go(`rotate ${l}`, "POST", `${V1}/${id}/rotate_webhook_secret`);
    }
    const h = await go("create a hook", "POST", V1, { logStreamType: "webhook", url: hook.url, format: "json", topics: ["console"] });
    await go("change it to another type", "PATCH", `${V1}/${h.id}`, { logStreamType: "sentry", dsn: "http://k@x/1" });
    for (const [l, c] of [["nothing", { logStreamType: "webhook" }], ["to a bad url", { logStreamType: "webhook", url: "x" }], ["to no topics", { logStreamType: "webhook", topics: [] }], ["no type", {}]]) await go(`change ${l}`, "PATCH", `${V1}/${h.id}`, c);
    const s = await go("create a sentry", "POST", V1, { logStreamType: "sentry", dsn: "http://k@127.0.0.1:1/1" });
    await go("rotate without a secret", "POST", `${V1}/${s.id}/rotate_webhook_secret`);
    await go("rotate", "POST", `/api/v1/rotate_webhook_secret/${h.id}`);
    for (const [m, u, b] of [["GET", V1], ["POST", V1, { logStreamType: "webhook", url: "http://x", format: "json" }], ["GET", `${V1}/${h.id}`], ["PATCH", `${V1}/${h.id}`, { logStreamType: "webhook" }], ["DELETE", `${V1}/${h.id}`], ["POST", `${V1}/${h.id}/rotate_webhook_secret`], ["GET", "/api/v1/list_log_streams"]]) await go(`nobody: ${m} ${u.replace(h.id, "<id>")}`, m, u, b, null);
    await go("delete it", "DELETE", `${V1}/${h.id}`); await go("delete the other", "DELETE", `${V1}/${s.id}`);
    await until(async () => (await req("GET", V1)).body.length === 0, 30000);
    hook.stop();
  },

  // What a webhook is sent, how it is signed, and what happens when it fails.
  async opsHooks(t) {
    const req = admin(t), run = call(t), V1 = "/api/v1/integrations";
    const hook = await receiver();
    const status = async (id) => { let r; await until(async () => { r = (await req("GET", `${V1}/${id}`)).body; return !/pending|restarting/.test(r.status?.type); }, 30000); return r.status; };
    const make = async (label, a) => { const r = (await req("POST", V1, a)).body; await t.try(label, () => status(r.id)); return r; };
    const drop = async (id) => { await req("DELETE", `${V1}/${id}`); await until(async () => !(await req("GET", V1)).body.length, 30000); };
    const refused = await make("refused", { logStreamType: "webhook", url: hook.url + "/x?s=401", format: "json" });
    t.rec("asked once", hook.got.length); await drop(refused.id);
    hook.got.length = 0;
    const broken = await make("broken", { logStreamType: "webhook", url: hook.url + "/x?s=500", format: "json" });
    t.rec("asked", hook.got.length); await drop(broken.id);
    hook.got.length = 0;
    const s = await make("made", { logStreamType: "webhook", url: hook.url + "/in", format: "json" });
    const seen = () => hook.got.filter((g) => g.ok).flatMap((g) => g.events);
    const of = (e) => e.function?.path ?? "";
    const act = async () => { await run("query", "ops:read", { k: "hook" }); await run("query", "ops:quiet", { n: 77 }); await run("query", "ops:quiet", { n: 77 }); await run("mutation", "ops:write", { k: "hook" }); await run("mutation", "ops:fails", { how: "hook" }); await run("action", "ops:act", { k: "hook", fail: true }); await fetch(t.target.siteUrl + "/ops/page"); await run("query", "ops:long", { fresh: Date.now() }); await run("query", "ops:quiet", { n: "x" }); await run("query", "ops:nope", {}); };
    await act();
    await until(() => seen().filter((e) => e.topic === "function_execution" && /^ops:(later|nope)$/.test(of(e))).length === 2, 20000);
    await stragglers(8000);
    const n = namer();
    const first = hook.got[0];
    const convex = (g) => g.events.map(({ convex, ...e }) => ({ ...e, convex: { ...convex, deployment_name: typeof convex.deployment_name } }));
    t.rec("test message", { method: first.method, url: first.url, type: first.headers["content-type"], agent: first.headers["user-agent"], body: plain(convex(first), n) });
    t.rec("signed", hook.got.every((g) => g.headers["x-webhook-signature"] === "sha256=" + crypto.createHmac("sha256", s.hmacSecret).update(g.text).digest("hex")));
    // Functions that run at the same time may end in any order, but each tells its own in order. Whether the
    // page's query is still in memory depends on what other scenarios did.
    const groups = {};
    for (const e of seen().filter((e) => /^ops:|\/ops/.test(of(e)))) { if (/@@syscall/.test(e.message)) continue; const { convex, ...x } = e; if (x.message?.length > 200) x.message = x.message.length; if (x.run_reason === "action" && of(e) === "ops:quiet") x.function.cached = typeof x.function.cached; (groups[`${e.topic} ${of(e)}`] ??= []).push(plain(x, namer())); }
    for (const k of Object.keys(groups).sort()) groups[k].forEach((e, i) => t.rec(`${k} ${i}`, e));
    // A failure on the way is tried again, and nothing is lost.
    hook.fail = 1; hook.got.length = 0;
    await run("query", "ops:many", { n: 3 });
    await until(() => seen().some((e) => e.topic === "function_execution" && of(e) === "ops:many"), 20000);
    t.rec("again after a failure", { failed: hook.got.filter((g) => !g.ok).length, lines: seen().filter((e) => e.topic === "console" && of(e) === "ops:many" && !/@@/.test(e.message)).map((e) => e.message) });
    // Only what was asked for, one event in each line, signed with the new secret.
    const { hmacSecret } = (await req("POST", `${V1}/${s.id}/rotate_webhook_secret`)).body;
    await req("PATCH", `${V1}/${s.id}`, { logStreamType: "webhook", format: "jsonl", topics: ["audit_log"] });
    await status(s.id); hook.got.length = 0;
    await run("query", "ops:many", { n: 4 });
    await req("POST", "/api/update_environment_variables", { changes: [{ name: "OPS_HOOK", value: "1" }] });
    await req("POST", "/api/update_environment_variables", { changes: [{ name: "OPS_HOOK", value: null }] });
    const told = () => seen().filter((e) => !/integration/.test(e.audit_log_action));
    await until(() => told().length >= 2, 20000);
    t.rec("only the audit log", told().map(({ convex, ...e }) => plain({ ...e, audit_log_metadata: JSON.parse(e.audit_log_metadata.replaceAll(hook.url, "<receiver>")) }, n)));
    t.rec("lines, new secret", hook.got.every((g) => g.headers["x-webhook-signature"] === "sha256=" + crypto.createHmac("sha256", hmacSecret).update(g.text).digest("hex") && g.text.split("\n").every((l) => JSON.parse(l))));
    await drop(s.id);
    hook.stop();
  },

  // What people rarely do: odd cursors, odd names, the same failure again, and receivers that send elsewhere.
  async opsEdges(t) {
    const req = admin(t), run = call(t), V1 = "/api/v1/integrations", from = await now(t);
    const own = "&sessionId=3f0f4b0e-0000-4000-8000-000000000001&clientRequestCounter=7";
    for (const c of ["nan", "inf", "-inf", "-1", "-0", "1e300", "+5", ".5", "0x10", "%201", ""]) await t.try(`cursor ${c}`, async () => { const r = await req("GET", `/api/stream_function_logs?cursor=${c}${own}`); return r.status === 200 ? { entries: r.body.entries, cursor: r.body.newCursor > 1e11 && r.body.newCursor < 1e14 ? "<now>" : r.body.newCursor } : r; });
    const deep = "ops/" + "deep/".repeat(800) + "x", names = { "a long path": deep + ":y", "a long name": "ops:" + "n".repeat(70), "no name": "ops:", "another alphabet": "ops:é", "a zero": "ops:a\u0000b", "a line break": "ops:a\nb", "a quote": 'ops:"' };
    for (const [l, p] of Object.entries(names)) t.rec(`call ${l}`, await run("query", p, {}).then(({ requestId, ...r }) => r));
    for (const x of ["\u0000", "\u2028", '"\\'] ) await run("mutation", "ops:write", { k: "edge" + x });
    await run("mutation", "ops:fails", { how: "same" }); await run("mutation", "ops:fails", { how: "same" });
    await run("query", "ops:many", { n: 5 });
    const { entries } = await follow(t, "/api/stream_function_logs?", from, ends("ops:many"), CLI, (e) => /^ops/.test(e.identifier));
    const n = namer();
    entries.forEach((e, i) => t.rec(`entry ${i}`, plain(e, n)));
    await t.try("failures", async () => { let r; await until(async () => { r = (await req("GET", "/api/recent_errors")).body.entries.filter((e) => /same/.test(e.error)); return r.length; }); return r.length; });
    const hook = await receiver(), seen = () => hook.got.map((g) => `${g.method} ${g.url}`);
    for (const s of [204, 302, 304, 307, 308, 404, 429]) {
      hook.got.length = 0;
      const { id } = (await req("POST", V1, { logStreamType: "webhook", url: `${hook.url}/x?s=${s}&to=/in`, format: "json", topics: ["console"] })).body;
      let r;
      await until(async () => { r = (await req("GET", `${V1}/${id}`)).body; return r.status?.type !== "pending"; }, 30000);
      t.rec(`answer ${s}`, { status: r.status, asked: seen() });
      await req("DELETE", `${V1}/${id}`); await until(async () => !(await req("GET", V1)).body.length, 30000);
    }
    hook.stop();
  },

  // What the other services are sent.
  async opsServices(t) {
    const req = admin(t), run = call(t), V1 = "/api/v1/integrations";
    const hook = await receiver();
    const made = [];
    for (const a of [{ logStreamType: "sentry", dsn: hook.url.replace("//", "//pub:sec@") + "/7", tags: { mine: "yes" } }, { logStreamType: "postHogLogs", apiKey: "key1", host: hook.url }, { logStreamType: "postHogErrorTracking", apiKey: "key2", host: hook.url }]) made.push((await req("POST", V1, a)).body.id);
    for (const id of made) await until(async () => (await req("GET", `${V1}/${id}`)).body.status.type === "active", 30000);
    await run("mutation", "ops:fails", { how: "convex" }); await run("query", "ops:read", { k: "services" }); await run("action", "ops:act", { k: "services", fail: true });
    const all = (p) => hook.got.filter((g) => g.url.startsWith(p));
    await until(() => ["/api/7", "/i/v1/logs", "/i/v0/e/"].every((p) => all(p).some((g) => /action failed/.test(g.text))), 20000);
    await stragglers(8000);
    const strip = (v, names = namer()) => JSON.parse(JSON.stringify(v).replace(/"[0-9]{19}"/g, '"<ns>"').replace(/"\d{4}-\d\d-\d\dT[0-9:.]+(Z|\+00:00)"/g, '"<iso>"').replace(/\b[0-9a-f]{16}\b/g, (x) => names("request", x)), (k, x) => (k === "event_id" ? "<event>" : /^(lineno|colno)$/.test(k) ? typeof x : /^(filename|\$exception_sources)$/.test(k) ? typeof x : x));
    const heads = (g) => Object.fromEntries(Object.entries(g.headers).filter(([k]) => /^(authorization|content-type|x-|user-agent)/.test(k)).map(([k, v]) => [k, v.replace(/sentry_timestamp=[0-9.]+/, "sentry_timestamp=<s>")]));
    for (const p of ["/decide", "/api/7", "/i/v1/logs", "/i/v0/e/"]) t.rec(`to ${p}`, { url: all(p)[0].url, method: all(p)[0].method, headers: heads(all(p)[0]) });
    const one = namer();
    t.rec("errors", all("/i/v0/e/").flatMap((g) => JSON.parse(g.text)).flatMap((b) => b.batch.map((e) => [b.api_key, e])).filter(([, e]) => /^ops/.test(e.properties.convex_function)).map((x) => strip(x, one)));
    const envelopes = all("/api/7").flatMap((g) => g.text.split("\n").filter(Boolean)).map((l) => JSON.parse(l)).filter((x) => x.exception && /^ops:/.test(x.tags?.func));
    envelopes.forEach((x, i) => t.rec(`sentry ${i}`, strip({ ...x, timestamp: typeof x.timestamp })));
    const logs = all("/i/v1/logs").flatMap((g) => JSON.parse(g.text).resourceLogs);
    t.rec("resource", strip(logs[0].resource)); t.rec("scope", logs[0].scopeLogs[0].scope);
    const records = logs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords)).filter((r) => r.attributes.some((a) => a.key === "convex.function.path" && a.value.stringValue.startsWith("ops:read")));
    records.filter((r) => !/@@syscall/.test(r.body.stringValue)).forEach((r, i) => t.rec(`record ${i}`, strip({ ...r, body: plain(JSON.parse(r.body.stringValue), namer()) })));
    for (const id of made) await req("DELETE", `${V1}/${id}`);
    await until(async () => !(await req("GET", V1)).body.length, 30000);
    hook.stop();
  },

  async opsLimits(t) {
    const req = admin(t), n = namer();
    const tidy = (r) => ({ status: r.status, body: JSON.parse(JSON.stringify(r.body ?? null), (k, v) => (k === "id" ? n("limit", v) : k === "message" ? v.replace(/usage of \d+/, "usage of N") : v)) });
    const go = async (label, method, url, body, key) => { let r; await t.try(label, async () => { r = await req(method, `/api/v1/${url}`, body, {}, key); return tidy(r); }); return r.body; };
    const a = { metric: "functionCalls", window: "day", limitType: "warning", limit: 1000000000, enabled: true };
    await go("none", "GET", "list_usage_limits");
    const one = await go("create", "POST", "create_usage_limit", a);
    await go("again", "POST", "create_usage_limit", { ...a, limit: 2000000000 });
    for (const [l, b] of Object.entries({ "another window": { ...a, window: "month" }, "another type": { ...a, limitType: "disable" }, "zero": { ...a, limit: 0, window: "month", limitType: "disable" }, "negative": { ...a, limit: -1 }, "fraction": { ...a, limit: 1.5 }, "text": { ...a, limit: "5" }, "huge": { ...a, metric: "databaseIoGb", limit: 18446744073709551615n + "" }, "bad metric": { ...a, metric: "nope" }, "bad window": { ...a, window: "week" }, "bad type": { ...a, limitType: "x" }, "no enabled": { ...a, enabled: undefined }, "below what was used": { ...a, limitType: "disable", window: "month", limit: 1 }, "below, but off": { ...a, metric: "functionCalls", limitType: "disable", window: "month", limit: 1, enabled: false }, "no body": "", "more": { ...a, metric: "searchQueryGb", more: 1 } })) await go(`create: ${l}`, "POST", "create_usage_limit", b);
    for (const metric of ["databaseIoGb", "dataEgressGb", "queryMutationComputeGbHours", "actionComputeConvexGbHours", "actionComputeNodeJsGbHours", "actionComputeCpuGbHours", "aiGatewayCostDollars"]) await go(`create: ${metric}`, "POST", "create_usage_limit", { ...a, metric, limit: 5 });
    await go("change", "POST", `update_usage_limit/${one.usageLimit?.id}`, { ...a, limit: 7000000000 });
    await go("change to another's", "POST", `update_usage_limit/${one.usageLimit?.id}`, { ...a, window: "month" });
    await go("change to zero", "POST", `update_usage_limit/${one.usageLimit?.id}`, { ...a, limit: 0 });
    await go("change to too little", "POST", `update_usage_limit/${one.usageLimit?.id}`, { ...a, limit: 1 });
    await go("change what is not", "POST", "update_usage_limit/nope", a);
    await go("delete what is not", "POST", "delete_usage_limit/nope");
    const all = ((await req("GET", "/api/v1/list_usage_limits")).body.usageLimits ?? []).sort((x, y) => JSON.stringify(Object.values({ ...x, id: 0 })).localeCompare(JSON.stringify(Object.values({ ...y, id: 0 }))));
    await t.try("list", async () => all.map((x) => ({ ...x, id: n("limit", x.id) })));
    for (const [l, id] of [["gone", all[0]?.id]]) { await go("delete", "POST", `delete_usage_limit/${id}`); await go(`delete ${l}`, "POST", `delete_usage_limit/${id}`); await go(`change ${l}`, "POST", `update_usage_limit/${id}`, a); }
    for (const x of all.slice(1)) await req("POST", `/api/v1/delete_usage_limit/${x.id}`);
    await go("none again", "GET", "list_usage_limits");
    await t.try("usage", async () => { const { metrics, ...r } = (await req("GET", "/api/v1/get_current_usage")).body; return { ...r, metrics: Object.fromEntries(Object.entries(metrics).map(([k, m]) => [k, { ...m, usage: Object.fromEntries(Object.entries(m.usage).map(([w, x]) => [w, k === "functionCalls" ? x > 0 : typeof x])) }])) }; });
    const count = async () => (await req("GET", "/api/v1/get_current_usage")).body.metrics.functionCalls.usage;
    const before = await count();
    for (let i = 0; i < 30; i++) await call(t)("query", "ops:quiet", { n: 1000 });
    await t.try("it counts", async () => { let u; await until(async () => { u = await count(); return u.current_day - before.current_day >= 30; }, 30000); return [u.current_day - before.current_day >= 30, u.current_month >= u.current_day]; });
    // A limit that is reached stops the deployment, and going away starts it again.
    const at = (await count()).current_day + 5;
    const stop = (await req("POST", "/api/v1/create_usage_limit", { ...a, limitType: "disable", limit: at })).body.usageLimit;
    for (let i = 0; i < 10; i++) await call(t)("query", "ops:quiet", { n: 1001 });
    let r;
    await until(async () => { r = await call(t)("query", "ops:quiet", { n: 1002 }); return r.status !== "success"; }, 90000);
    t.rec("stopped", r);
    await t.try("state", async () => (await system(t)("backendState:backendState")).value);
    const events = async () => (await system(t)("paginatedDeploymentEvents:default", { paginationOpts: { numItems: 5, cursor: null }, filters: { minDate: 0, actions: ["usage_limit_exceeded", "change_usage_limit_stop_state"] } })).value.page.map(({ action, metadata, member_id, client_ip }) => ({ action, member_id, client_ip, metadata: tidy({ body: metadata }).body })).map((e) => (e.metadata.config ? { ...e, metadata: { ...e.metadata, config: { ...e.metadata.config, limit: typeof e.metadata.config.limit } } } : e));
    await t.try("told", events);
    await go("remove it", "POST", `delete_usage_limit/${stop?.id}`);
    await until(async () => (r = await call(t)("query", "ops:quiet", { n: 1002 })).status === "success", 90000);
    t.rec("goes on", r);
    await t.try("told again", events);
    for (const [m, u, b] of [["GET", "list_usage_limits"], ["GET", "get_current_usage"], ["POST", "create_usage_limit", a], ["POST", "update_usage_limit/x", a], ["POST", "delete_usage_limit/x"]]) await go(`nobody: ${m} ${u}`, m, u, b, null);
  },

  // Whatever is done to a deployment is written down, with who did it.
  async opsAudit(t) {
    const req = admin(t), sys = system(t), n = namer();
    const from = (await sys("listDeploymentEventsFromTime:default", { fromTimestamp: 0 })).value.at(-1)._creationTime;
    const post = (p, b, m = "POST") => req(m, p, b), mut = (path, args) => req("POST", "/api/mutation", { path: `_system/frontend/${path}`, args, format: "json" });
    let done = 0;
    const all = async () => (await sys("listDeploymentEventsFromTime:default", { fromTimestamp: from + 0.01 })).value;
    const tidy = (e) => { const { _id, _creationTime, ...x } = e; return JSON.parse(JSON.stringify(x), (k, v) => (/^(id|component_id|scheduled_function_id)$/.test(k) && v ? n("id", v) : /^(document_ids|storage_ids)$/.test(k) ? v.map((y) => n("id", y)) : k === "expiration_ts_ms" ? typeof v : typeof v === "string" && k === "client_user_agent" ? v.replace(/[0-9.]+/g, "N") : v)); };
    const step = async (label, f, count = 1) => {
      const answer = await f();
      let es = [];
      await until(async () => (es = (await all()).slice(done)).length >= count, count ? 15000 : 0);
      t.rec(label, { status: answer?.status, events: es.map(tidy) });
      done += es.length;
      return answer?.body;
    };
    await step("add variables", () => post("/api/update_environment_variables", { changes: [{ name: "OPS_A", value: "1" }, { name: "OPS_B", value: "2" }] }), 2);
    await step("change a variable", () => post("/api/update_environment_variables", { changes: [{ name: "OPS_A", value: "3" }] }));
    await step("the same value", () => post("/api/update_environment_variables", { changes: [{ name: "OPS_A", value: "3" }] }), 0);
    await step("variables, new address", () => post("/api/v1/update_environment_variables", { changes: [{ name: "OPS_A", value: "4" }, { name: "OPS_C", value: "5" }] }), 2);
    await step("remove variables", () => post("/api/update_environment_variables", { changes: [{ name: "OPS_A", value: null }, { name: "OPS_B", value: null }, { name: "OPS_C", value: null }, { name: "OPS_NONE", value: null }] }), 3);
    await step("canonical url", () => post("/api/v1/update_canonical_url", { requestDestination: "convexCloud", url: "https://ops.example.com" }));
    await step("no canonical url", () => post("/api/v1/update_canonical_url", { requestDestination: "convexCloud", url: null }));
    await step("pause", () => post("/api/v1/pause_deployment"));
    await step("pause again", () => post("/api/v1/pause_deployment"), 0);
    await step("unpause", () => post("/api/v1/unpause_deployment"));
    await step("create a table", () => mut("createTable:default", { table: "opsBoard" }));
    await step("add documents", () => mut("addDocument:default", { table: "opsBoard", documents: [{ n: 1 }, { n: 2 }, { n: 3 }] }));
    const docs = (await sys("paginatedTableDocuments:default", { table: "opsBoard", paginationOpts: { numItems: 10, cursor: null }, filters: null })).value?.page ?? [];
    await step("change documents", () => mut("patchDocumentsFields:default", { table: "opsBoard", ids: [docs[0]?._id], fields: { n: 10 } }));
    await step("replace a document", () => mut("replaceDocument:default", { id: docs[1]?._id, document: { n: 20 } }));
    await step("delete documents", () => mut("deleteDocuments:default", { toDelete: [{ id: docs[2]?._id, tableName: "opsBoard" }] }));
    await step("clear a table", () => mut("clearTablePage:default", { tableName: "opsBoard", cursor: null }));
    await step("delete tables", () => post("/api/delete_tables", { tableNames: ["opsBoard"], componentId: null }));
    await step("an upload url", () => mut("fileStorageV2:generateUploadUrl", {}));
    const up = (await mut("fileStorageV2:generateUploadUrl", {})).body?.value; done++;
    const file = (await (await fetch(up, { method: "POST", body: "x" })).json()).storageId;
    await step("delete files", () => mut("fileStorageV2:deleteFiles", { storageIds: [file] }));
    const later = async () => (await call(t)("mutation", "sched:run", { fn: "sched:note", args: { name: "audit" }, delay: 600000 })).value;
    await later(); await later();
    const job = (await sys("paginatedScheduledJobs:default", { paginationOpts: { numItems: 5, cursor: null } })).value?.page?.[0]?._id;
    await step("cancel a job", () => post("/api/cancel_job", { id: job }));
    await step("cancel all jobs", () => post("/api/cancel_all_jobs", {}));
    await step("delete the jobs", () => post("/api/delete_scheduled_functions_table", {}));
    const exp = (label) => step(label, () => post("/api/export/request/zip?includeStorage=false"));
    const latest = async () => { let e; await until(async () => { e = (await sys("latestExport:default")).value; return e && !/requested|in_progress/.test(e.state); }, 30000); return e; };
    await exp("export");
    const e = await latest();
    await step("read the export", async () => { const r = await t.fetch(`/api/export/zip/${e._id}?adminKey=${encodeURIComponent(t.target.adminKey)}`); await r.arrayBuffer(); return { status: r.status }; });
    await step("keep the export longer", () => post(`/api/export/set_expiration/${e._id}`, { expirationTsNs: Number.MAX_SAFE_INTEGER }));
    await step("delete the export", () => post(`/api/export/delete/${e._id}`));
    t.write(t.tmp("ops.jsonl"), '{"n":1}\n{"n":2}\n');
    await step("import", async () => { await t.cli("import says", ["import", "--table", "opsBoard", t.tmp("ops.jsonl"), "-y"]); });
    await step("delete what came", () => post("/api/delete_tables", { tableNames: ["opsBoard"], componentId: null }));
    await step("usage limit", async () => { const c = { metric: "searchQueryGb", window: "day", limitType: "warning", limit: 9, enabled: true }; const r = await post("/api/v1/create_usage_limit", c); const id = r.body.usageLimit?.id; await post(`/api/v1/update_usage_limit/${id}`, { ...c, enabled: false }); await post(`/api/v1/delete_usage_limit/${id}`); return { status: r.status }; }, 3);
    const hook = await receiver();
    await step("log streams", async () => {
      const r = await post("/api/v1/integrations", { logStreamType: "webhook", url: "http://u:p@127.0.0.1:1/secret?q=1", format: "json" }), id = r.body.id;
      await post(`/api/v1/integrations/${id}`, { logStreamType: "webhook", url: "http://127.0.0.1:1/other" }, "PATCH"); await post(`/api/v1/integrations/${id}`, { logStreamType: "webhook", format: "jsonl", topics: ["console"] }, "PATCH");
      await post(`/api/v1/integrations/${id}/rotate_webhook_secret`); await post(`/api/v1/integrations/${id}`, undefined, "DELETE");
      const s = await post("/api/v1/integrations", { logStreamType: "sentry", dsn: "http://k@127.0.0.1:1/9", tags: { a: "b" } }); await post(`/api/v1/integrations/${s.body.id}`, { logStreamType: "sentry", dsn: "http://j@127.0.0.1:1/9" }, "PATCH"); await post(`/api/v1/integrations/${s.body.id}`, undefined, "DELETE");
      const x = await post("/api/v1/integrations", { logStreamType: "s3Export", bucket: "abc", region: "us-east-1" }); await post(`/api/v1/integrations/${x.body.id}`, { logStreamType: "s3Export", roleArn: "arn:aws:iam::123456789012:role/x" }, "PATCH"); await post(`/api/v1/integrations/${x.body.id}`, undefined, "DELETE");
      return { status: r.status };
    }, 11);
    hook.stop();
    await until(async () => !(await req("GET", "/api/v1/integrations")).body.length, 30000);
    // Nothing else may be written down by things that only look.
    await step("nothing by reading", () => post("/api/v1/list_environment_variables", undefined, "GET"), 0);
    const total = (await all()).length;
    const page = async (label, a) => t.try(label, async () => { const { value: v, ...r } = await sys("paginatedDeploymentEvents:default", a); return v ? { page: v.page.map((x) => x.action), done: v.isDone, cursor: typeof v.continueCursor } : { ...r, errorMessage: String(r.errorMessage).split("\n")[0] }; });
    const o = (x) => ({ paginationOpts: { numItems: 3, cursor: null }, filters: { minDate: from + 0.01, ...x } });
    await page("newest", o({})); await page("of one kind", o({ actions: ["pause_deployment", "unpause_deployment"] })); await page("of no kind", o({ actions: [] })); await page("by nobody", o({ authorMemberIds: [] })); await page("by the admin", o({ authorMemberIds: [{ $integer: "AAAAAAAAAAA=" }], actions: ["pause_deployment"] })); await page("by another", o({ authorMemberIds: [{ $integer: "BwAAAAAAAAA=" }] })); await page("until then", o({ maxDate: from + 0.02 })); await page("without filters", { paginationOpts: { numItems: 3, cursor: null } });
    await t.try("every page", async () => { let c = null, k = 0; for (let i = 0; i < 100; i++) { const v = (await sys("paginatedDeploymentEvents:default", { paginationOpts: { numItems: 7, cursor: c }, filters: { minDate: from + 0.01 } })).value; k += v.page.length; c = v.continueCursor; if (v.isDone) break; } return k === total; });
    for (const [l, a] of [["nobody", null], ["bad", "x|0"]]) await t.try(`events: ${l}`, async () => { const { requestId, ...r } = (await req("POST", "/api/query", { path: "_system/frontend/listDeploymentEventsFromTime:default", args: { fromTimestamp: 0 }, format: "json" }, {}, a)).body; return { ...r, errorMessage: String(r.errorMessage).replace(/\[Request ID: \w+\]/, "") }; });
    for (const q of ["", "?from=x", "?from=0", "?from=0&limit=0", "?from=0&limit=101", "?from=0&limit=x", "?from=0&cursor=zz", "?limit=0"]) await t.try(`list_audit_log_events${q}`, () => req("GET", `/api/v1/list_audit_log_events${q}`));
    await t.try("list_audit_log_events: nobody", () => req("GET", "/api/v1/list_audit_log_events?from=0", undefined, {}, null));
    await req("POST", "/api/delete_scheduled_functions_table", {});
  },

  // A push says what it changed.
  // How the event of a push tells of issuers that come and go.
  async opsPushesAuth(t) {
    const file = t.tmp("convex/auth.config.ts"), told = async () => (await system(t)("deploymentEvents:lastPushEvent", {})).value.metadata.auth_diff;
    const jwt = { type: "customJwt", issuer: "https://one.example", jwks: "https://one.example/jwks", algorithm: "RS256" };
    for (const [l, providers] of Object.entries({ "two come": [jwt, { domain: "https://two.example", applicationID: "two" }], "one changes": [{ ...jwt, algorithm: "ES256", applicationID: "one" }], "none left": null })) {
      if (providers) t.write(file, `export default { providers: ${JSON.stringify(providers)} };`); else fs.rmSync(file);
      await t.cli(`deploy: ${l}`, ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
      await t.try(l, told);
    }
  },

  async opsPushes(t) {
    const sys = system(t), last = async () => { const { _id, _creationTime, client_user_agent, ...e } = (await sys("deploymentEvents:lastPushEvent", {})).value; return { ...e, client: client_user_agent?.replace(/[0-9.]+/g, "N") }; };
    await t.try("the first", last);
    const schema = fs.readFileSync(t.tmp("convex/schema.ts"), "utf8"), crons = fs.readFileSync(t.tmp("convex/crons.ts"), "utf8");
    t.write(t.tmp("convex/opsMore.ts"), 'import { query } from "./_generated/server";\nexport default query({ handler: () => 1 });\n');
    t.write(t.tmp("convex/schema.ts"), schema.replace('.index("by_k", ["k"]),\n', (x) => x).replace(/opsRows: defineTable\((.*?)\)\.index\("by_k", \["k"\]\)/, 'opsRows: defineTable($1).index("by_k", ["k"]).index("by_text", ["text"])'));
    t.write(t.tmp("convex/crons.ts"), crons.replace("export default", 'crons.interval("ops slow", { hours: 100 }, "ops:later" as any, { k: "cron" });\nexport default'));
    t.write(t.tmp("convex/auth.config.ts.new"), "");
    await t.cli("deploy more", ["deploy", "--typecheck", "disable", "-y"]);
    await t.try("the second", last);
    await t.cli("deploy the same", ["deploy", "--typecheck", "disable", "-y"]);
    await t.try("the same", last);
    fs.rmSync(t.tmp("convex/opsMore.ts")); t.write(t.tmp("convex/schema.ts"), schema); t.write(t.tmp("convex/crons.ts"), crons);
    await t.cli("deploy as before", ["deploy", "--typecheck", "disable", "-y"]);
    await t.try("the last", last);
    // The crons came back with the last push. The schema comes back once more, in the same bundle but with another push.
    const more = schema.replace("opsRows:", "opsMore: defineTable({ a: v.string() }),\n  opsRows:");
    t.write(t.tmp("convex/schema.ts"), more); await t.cli("change the schema", ["deploy", "--typecheck", "disable", "-y"]);
    t.write(t.tmp("convex/schema.ts"), schema); await t.cli("change it back", ["deploy", "--typecheck", "disable", "-y"]);
    await t.try("the push that a module came with", async () => { const all = (await sys("modules:listForAllComponents", {})).value.map(([, ms]) => Object.fromEntries(ms)).find((ms) => ms["ops.js"]); return all["schema.js"].sourcePackageId === all["crons.js"].sourcePackageId; });
    await t.try("in a component", async () => (await sys("deploymentEvents:lastPushEvent", { componentId: "nope" })).value ?? null);
  },

  async opsSyscalls(t) {
    const run = call(t);
    const say = async (kind, fn, calls) => { const r = await run(kind, `ops:${fn}`, { calls: calls.map(([k, op, a]) => [k, op, typeof a === "string" ? a : JSON.stringify(a)]) }); (r.value ?? [r]).forEach((x, i) => t.rec(`${kind} ${calls[i]?.[0]} ${calls[i]?.[1]} ${JSON.stringify(calls[i]?.[2]).slice(0, 80)}`, x)); };
    const audit = [["asyncSyscall", "1.0/auditLog", { body: { a: 1 } }], ["asyncSyscall", "1.0/auditLog", { body: "x" }], ["asyncSyscall", "1.0/auditLog", {}], ["asyncSyscall", "1.0/auditLog", { body: null }], ["asyncSyscall", "1.0/auditLog", { body: { $integer: "AQAAAAAAAAA=" } }], ["asyncSyscall", "1.0/auditLog", { body: { a: { $bytes: "AA==" } } }], ["asyncSyscall", "1.0/auditLog", { body: { action: "x", nested: { list: [1, "two", null, true] } } }], ["asyncSyscall", "1.0/auditLog", { body: { big: "x".repeat(70000) } }], ["asyncSyscall", "1.0/auditLog", { body: { $ip: 1 } }], ["asyncSyscall", "1.0/auditLog", "nope"], ["syscall", "1.0/auditLog", { body: 1 }]];
    const own = [["asyncSyscall", "1.0/writeDeploymentAuditLog", { action: "create_table", metadata: {} }], ["asyncSyscall", "1.0/writeDeploymentAuditLog", {}], ["syscall", "1.0/writeDeploymentAuditLog", {}]];
    await say("mutation", "rawM", [...audit, ...own]); await say("query", "rawQ", [...audit.slice(0, 4), ...own]); await say("action", "rawA", [...audit.slice(0, 3), ...own.slice(0, 1), ["asyncSyscall", "1.0/actions/auditLog", { body: { a: 1 } }]]);
    const ask = "1.0/actions/analyticsQuery";
    await say("action", "rawA", [["asyncSyscall", ask, { sql: "select 1" }], ["asyncSyscall", ask, {}], ["asyncSyscall", ask, { sql: 1 }], ["asyncSyscall", ask, { sql: "" }], ["asyncSyscall", ask, { sql: "select 1", parameters: { a: 1 }, timeoutMs: 5 }], ["asyncSyscall", ask, { sql: "select 1", timeoutMs: -1 }], ["asyncSyscall", ask, "x"]]);
    await say("mutation", "rawM", [["asyncSyscall", ask, { sql: "select 1" }]]);
    await t.try("with an export set up", async () => {
      const { body } = await admin(t)("POST", "/api/v1/integrations", { logStreamType: "s3Export", bucket: "abc", region: "us-east-1", roleArn: "arn:aws:iam::123456789012:role/x" });
      const r = await run("action", "ops:rawA", { calls: [["asyncSyscall", ask, { sql: "select 1" }]] });
      await admin(t)("DELETE", `/api/v1/integrations/${body.id}`);
      await until(async () => !(await admin(t)("GET", "/api/v1/integrations")).body.length, 30000);
      return r.value;
    });
    await say("query", "rawQ", [["asyncSyscall", "1.0/getSnapshotTs", {}], ["syscall", "1.0/getSnapshotTs", "nope"]]); await say("action", "rawA", [["syscall", "1.0/getSnapshotTs", {}]]);
    await t.try("snapshot", async () => (await run("query", "ops:snapshot", {})).value);
    await t.try("the snapshot moves on", async () => { const at = async () => Buffer.from((await run("mutation", "ops:ts", {})).value, "base64").readBigInt64LE(); const a = await at(); await run("mutation", "ops:write", { k: "ts" }); const b = await at(), now = BigInt(Date.now()) * 1000000n; return { grows: b > a, near: now - b < 60000000000n && b - now < 10000000000n }; });
  },

  // Mutations that meet run again, and each attempt is told.
  async opsConflicts(t) {
    const run = call(t), from = await now(t);
    await run("mutation", "ops:bump", { ms: 0 });
    let es = [];
    await until(async () => {
      const rs = await Promise.all(Array.from({ length: 8 }, () => run("mutation", "ops:bump", { ms: 5 })));
      if (rs.some((r) => r.status !== "success")) t.rec("failed", rs.map((r) => r.status));
      await run("query", "ops:many", { n: 1 });
      es = (await follow(t, "/api/stream_udf_execution?", from, ends("ops:many"))).entries.filter((e) => e.identifier === "ops:bump").sort((a, b) => a.timestamp - b.timestamp);
      return es.some((e) => e.occInfo);
    }, 30000);
    const e = es.find((e) => e.occInfo?.retryCount === 0);
    t.rec("an attempt that met another", plain({ ...e, occInfo: { ...e?.occInfo, documentId: typeof e?.occInfo?.documentId } }, namer()));
    t.rec("one that did not", plain(es.find((e) => !e.occInfo), namer()));
    const again = es.filter((x) => x.requestId === e?.requestId);
    t.rec("one request", { attempts: again.length > 1, executions: new Set(again.map((x) => x.executionId)).size === again.length ? "each its own" : "shared", last: again.at(-1)?.error ?? null });
  },

  // More than 4 MiB in one second is too much.
  async opsWriteRate(t) {
    const run = call(t);
    let refused;
    const some = async () => { const rs = await Promise.all(Array.from({ length: 6 }, () => run("mutation", "ops:heavy", { bytes: 7000000 }))); refused ??= rs.find((r) => r.status !== "success"); };
    await until(async () => { await some(); return refused; }, 40000);
    t.rec("refused", refused);
    await t.try("again later", async () => until(async () => (await run("mutation", "ops:write", { k: "rate" })).status === "success", 20000));
    for (let left = 1; left; ) left = (await until(async () => { const r = await run("mutation", "ops:clear", { k: "heavy" }); return r.status === "success" ? r : null; }, 20000)).value;
  },
};

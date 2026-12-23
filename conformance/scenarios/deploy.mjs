// What the CLI and the dashboard do to a deployment. Scenarios that push other code end by
// deploying the app again, because later scenarios use it.
import fs from "node:fs";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Requests as an administrator, recorded as `{status, body}`.
const admin = (t) => async (method, url, body, key = t.target.adminKey) => {
  const auth = key ? { authorization: `Convex ${key}` } : {};
  const r = await t.fetch(url, { method, headers: { "content-type": "application/json", ...auth }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
};
const system = (t) => (path, args = {}, componentPath) => admin(t)("POST", "/api/query", { path, args, format: "json", ...(componentPath ? { componentPath } : {}) });
// IDs are random, so they must not decide the order.
const canonical = (x) => JSON.stringify(x, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const orderKey = (x) => (typeof x?.path === "string" ? x.path : canonical(x));
const rows = (xs) => (Array.isArray(xs) ? [...xs].sort((a, b) => orderKey(a).localeCompare(orderKey(b))) : xs);

const restore = (t) => t.cli("restore the app", ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);

// A push made by hand: small modules, no bundler, every step visible.
const fn = (kind, body = "null", more = "") => `Object.assign((x) => x, { is${kind}: true, isPublic: true, exportArgs: () => '{"type":"any"}', exportReturns: () => '{"type":"any"}', invoke${kind}: async (...a) => JSON.stringify(${body}), _handler: () => ${body}${more} })`;
const mod = (path, source, environment = "isolate") => ({ path, source, environment });
const table = (tableName, documentType, indexes = [], more = {}) => ({ tableName, indexes, stagedDbIndexes: [], searchIndexes: [], stagedSearchIndexes: [], vectorIndexes: [], stagedVectorIndexes: [], documentType, ...more });
const schemaModule = (tables, schemaValidation = true) => mod("schema.js", `export default { export: () => ${JSON.stringify(JSON.stringify({ tables, schemaValidation }))} };`);
const app = (changedModules, more = {}) => ({ definition: null, dependencies: [], schema: null, changedModules, unchangedModuleHashes: [], udfServerVersion: "1.52.0", ...more });
const push = (t, appDefinition, more = {}) => ({ adminKey: t.target.adminKey, dryRun: false, functions: "convex/", appDefinition, componentDefinitions: [], nodeDependencies: [], ...more });
const obj = (fields) => ({ type: "object", value: Object.fromEntries(Object.entries(fields).map(([k, x]) => [k, { fieldType: typeof x === "string" ? { type: x } : x, optional: false }])) });
const ix = (indexDescriptor, ...fields) => ({ indexDescriptor, fields });

// Seeds and hashes differ from one push to the next, and lists of indexes have no fixed order.
const tidy = (v) => {
  if (Array.isArray(v)) return v.map(tidy);
  if (v === null || typeof v !== "object") return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = /^(importPhaseRngSeed|importPhaseUnixTimestamp|sha256|storageKey|unzippedSizeBytes|zippedSizeBytes|hash|schemaIds|allocatedComponentIds)$/.test(k) ? (x && typeof x === "object" ? Object.keys(x) : `<${k}>`) : /_indexes$|^indexes$/.test(k) ? rows(x) : tidy(x);
  return out;
};

// IDs in the CLI's output: some end in what looks like a duration, and columns are as wide as
// their longest value.
const plainIds = async (t, f) => {
  const { rec } = t;
  const clean = (l) => l.replace(/\b[0-9a-z]{24,37}(<dur>)?/g, "ID").replace(/ {2,}/g, " ").replace(/[-─]{4,}/g, "----");
  t.rec = (label, value) => rec(label, Array.isArray(value?.out) ? { ...value, out: value.out.map(clean), err: value.err?.map(clean) } : value);
  try { return await f(); } finally { t.rec = rec; }
};

export const scenarios = {
  async deployEnv(t) {
    const go = admin(t), sys = system(t);
    const post = (changes, url = "/api/update_environment_variables", key) => go("POST", url, { changes }, key);
    const patch = (body) => go("PATCH", "/api/v1/environment_variables", body);
    const list = async () => (await go("GET", "/api/v1/environment_variables")).body;
    await t.try("set two", () => post([{ name: "ONE", value: "1" }, { name: "two_2", value: "ünï\n\"x\"" }]));
    await t.try("list", () => go("GET", "/api/list_environment_variables"));
    await t.try("list v1", () => go("GET", "/api/v1/list_environment_variables"));
    await t.try("list with secrets", list);
    await t.try("overwrite and unset", () => post([{ name: "ONE", value: "one" }, { name: "two_2" }], "/api/v1/update_environment_variables"));
    await t.try("unset unknown", () => post([{ name: "NEVER" }]));
    await t.try("no changes", () => post([]));
    for (const [label, change] of Object.entries({ digit: { name: "1A", value: "x" }, dash: { name: "A-B", value: "x" }, empty: { name: "", value: "x" }, underscore: { name: "_A", value: "x" }, "long name": { name: "A".repeat(41), value: "x" }, "longest name": { name: "A".repeat(40), value: "x" }, "large value": { name: "BIG", value: "x".repeat(8193) }, "largest value": { name: "BIG", value: "x".repeat(8192) }, builtin: { name: "CONVEX_CLOUD_URL", value: "x" }, "builtin site": { name: "CONVEX_SITE_URL", value: "x" }, "unset builtin": { name: "CONVEX_SITE_URL" }, "bad unset": { name: "1A" } })) await t.try(`bad ${label}`, () => post([change]));
    await t.try("set twice", () => post([{ name: "ONE", value: "a" }, { name: "ONE", value: "b" }]));
    await t.try("unset and set", () => post([{ name: "ONE", value: "c" }, { name: "ONE" }]));
    await t.try("all or nothing", async () => [await post([{ name: "GOOD", value: "a" }, { name: "B-D", value: "b" }]), await list()]);
    await t.try("not JSON", () => go("POST", "/api/update_environment_variables", "{"));
    await t.try("no changes field", () => go("POST", "/api/update_environment_variables", {}));
    await t.try("change without a name", () => post([{ value: "x" }]));
    await t.try("number as value", () => post([{ name: "N", value: 1 }]));
    for (const [label, key] of [["no key", null], ["bad key", "nope"], ["other deployment's key", "other|0123"]]) {
      await t.try(`update with ${label}`, () => go("POST", "/api/update_environment_variables", { changes: [] }, key));
      await t.try(`list with ${label}`, () => go("GET", "/api/v1/environment_variables", undefined, key));
    }
    // Secrets: written, never read back.
    await t.try("dry run", () => patch({ changes: [{ name: "ONE", value: "z" }, { name: "SEC", value: "s", secret: true }], dryRun: true }));
    await t.try("make secret", () => patch({ changes: [{ name: "SEC", value: "s3cret", secret: true }, { name: "CONF", value: "c", secret: false }, { name: "ONE", value: "c" }] }));
    await t.try("secret is hidden", async () => [await list(), await go("GET", "/api/v1/list_environment_variables")]);
    await t.try("function reads a secret", () => t.http.query("more:env", { name: "SEC" }));
    await t.try("same value", () => patch({ changes: [{ name: "SEC", value: "s3cret" }] }));
    await t.try("dry run on a secret", () => patch({ changes: [{ name: "SEC", value: "s3cret" }], dryRun: true }));
    await t.try("secret to config", () => patch({ changes: [{ name: "SEC", value: "s3cret", secret: false }] }));
    await t.try("delete reports", () => patch({ changes: [{ name: "SEC" }, { name: "NEVER" }] }));
    await t.try("secret without value", () => patch({ changes: [{ name: "SEC", secret: true }] }));
    await t.try("unknown field", () => patch({ changes: [], extra: 1 }));
    await t.try("placeholder", () => post([{ name: "P", value: "[Secret omitted]" }]));
    await t.try("cli get", () => sys("_system/cli/queryEnvironmentVariables:get", { name: "ONE" }));
    await t.try("cli get missing", () => sys("_system/cli/queryEnvironmentVariables:get", { name: "NEVER" }));
    await t.try("cli list", () => sys("_system/cli/queryEnvironmentVariables"));
    await t.try("dashboard list", () => sys("_system/frontend/listEnvironmentVariables"));
    await t.try("system query without a key", () => go("POST", "/api/query", { path: "_system/cli/queryEnvironmentVariables", args: {}, format: "json" }, null));
    await t.try("unknown system query", () => sys("_system/cli/nothing:here"));
    await t.try("limit", async () => [await post(Array.from({ length: 513 }, (_, i) => ({ name: `V${i}`, value: "x" }))), (await list()).items.length]);
    await t.try("size limit", async () => { const r = await post(Array.from({ length: 200 }, (_, i) => ({ name: `V${i}`, value: "x".repeat(8000) }))); return r; });
    // A subscription must notice, although no table changed.
    await t.cli("env set stdin-free", ["env", "set", "FROM_CLI", "a b"]);
    await t.cli("env set bad", ["env", "set", "BAD-NAME", "x"]);
    await t.cli("env get missing", ["env", "get", "MISSING"]);
    t.write(t.tmp("vars.env"), "FILE_A=1\nFILE_B=\"two words\"\n# comment\n");
    await t.cli("env set from file", ["env", "set", "--from-file", "vars.env"]);
    await t.cli("env list", ["env", "list"]);
    await t.cli("env remove missing", ["env", "remove", "MISSING"]);
    await t.try("clean up", async () => { const { items } = await list(); await post(items.map(({ name }) => ({ name }))); return list(); });
  },

  async deployState(t) {
    const go = admin(t), sys = system(t);
    const urls = () => t.http.query("deploy:urls", {});
    await t.try("deployment info", () => go("GET", "/api/v1/deployment_info"));
    await t.try("deployment info without a key", () => go("GET", "/api/v1/deployment_info", undefined, null));
    await t.try("version", () => sys("_system/frontend/getVersion"));
    await t.try("cloud url", () => sys("_system/cli/convexUrl:cloudUrl"));
    await t.try("site url", () => sys("_system/frontend/convexSiteUrl"));
    await t.try("canonical urls", () => go("GET", "/api/v1/get_canonical_urls"));
    await t.try("canonical urls without a key", () => go("GET", "/api/v1/get_canonical_urls", undefined, null));
    await t.try("set cloud url", () => go("POST", "/api/update_canonical_url", { requestDestination: "convexCloud", url: "https://api.example.com" }));
    await t.try("set site url", () => go("POST", "/api/v1/update_canonical_url", { requestDestination: "convexSite", url: "https://site.example.com/" }));
    await t.try("canonical urls changed", async () => [await go("GET", "/api/v1/get_canonical_urls"), await urls(), await sys("_system/cli/convexUrl:cloudUrl"), await sys("_system/frontend/convexSiteUrl")]);
    await t.try("bad destination", () => go("POST", "/api/update_canonical_url", { requestDestination: "other", url: "https://x.com" }));
    await t.try("not a url", () => go("POST", "/api/update_canonical_url", { requestDestination: "convexCloud", url: "nonsense" }));
    await t.try("reset urls", async () => [await go("POST", "/api/update_canonical_url", { requestDestination: "convexCloud" }), await go("POST", "/api/update_canonical_url", { requestDestination: "convexSite", url: null }), await urls()]);
    const states = async () => [await sys("_system/frontend/backendState:backendState"), await sys("_system/frontend/deploymentState:deploymentState")];
    await t.try("running", states);
    await t.try("unpause while running", () => go("POST", "/api/v1/unpause_deployment"));
    await t.try("pause without a key", () => go("POST", "/api/v1/pause_deployment", undefined, null));
    await t.try("pause", () => go("POST", "/api/v1/pause_deployment"));
    await t.try("paused", states);
    await t.try("query while paused", () => t.http.query("fns:echo", { v: 1 }));
    await t.try("mutation while paused", () => t.http.mutation("db:bump", { name: "paused" }));
    await t.try("action while paused", () => t.http.action("more:leaf", { x: 1 }));
    await t.try("admin query while paused", () => go("POST", "/api/query", { path: "fns:echo", args: { v: 1 }, format: "json" }));
    await t.try("http action while paused", async () => { const r = await fetch(t.target.siteUrl + "/hello?who=me"); return [r.status, await r.text()]; });
    await t.try("pause again", () => go("POST", "/api/v1/pause_deployment"));
    await t.try("unpause", () => go("POST", "/api/v1/unpause_deployment"));
    await t.try("running again", async () => [await states(), await t.http.query("fns:echo", { v: 1 }), await t.http.query("db:counter", { name: "paused" })]);
    for (const [type, f] of [["query", "handle"], ["query", "handleInternal"], ["query", "badHandle"], ["mutation", "viaHandle"], ["action", "actionHandle"], ["query", "metaQuery"], ["action", "metaAction"]]) await t.try(`functions: ${f}`, () => t.http[type](`deploy:${f}`, f === "viaHandle" ? { name: "handled" } : {}));
  },

  async deploySystem(t) {
    const go = admin(t), sys = system(t);
    await t.try("api spec", async () => { const r = await sys("_system/cli/modules:apiSpec"); return { status: r.status, value: rows(r.body.value), error: r.body.errorMessage }; });
    await t.try("api spec pages", async () => {
      const all = [];
      let cursor = null, n = 0;
      for (; n < 50; n++) { const { body } = await sys("_system/cli/modules:paginatedApiSpec", { paginationOpts: { numItems: 3, cursor } }); if (body.errorMessage) return body; all.push(...body.value.page); cursor = body.value.continueCursor; if (n === 0) t.rec("first page's fields", Object.keys(body.value).sort()); if (body.value.isDone) break; }
      return rows(all);
    });
    await t.try("modules", async () => { const r = await sys("_system/frontend/modules:list"); return { status: r.status, value: rows(r.body.value) }; });
    await t.try("modules everywhere", async () => { const r = await sys("_system/frontend/modules:listForAllComponents"); return { status: r.status, value: r.body.value?.map(([c, ms]) => [c, rows(ms)]) }; });
    for (const f of ["fns:typed", "fns:noValidator", "fns:missing", "nomodule:x", "crons"]) await t.try(`args validator ${f}`, () => sys("_system/frontend/modules:argsValidator", { function: f }));
    await t.try("components", () => sys("_system/frontend/components:list"));
    await t.try("schemas", () => sys("_system/frontend/getSchemas"));
    for (const f of ["schemaValidationProgress", "schemaValidationProgressByTable", "stagedSchemaValidationProgress"]) await t.try(f, () => sys(`_system/frontend/getSchemas:${f}`));
    await t.try("indexes", async () => { const out = {}; for (const tableName of ["messages", "vectors", "shapes", "nothing", null]) { const r = await sys("_system/frontend/indexes", { tableName, tableNamespace: null }); out[tableName] = { ...r.body, value: rows(r.body.value) }; } return out; });
    await t.try("backfilling", () => sys("_system/frontend/indexes:backfilling"));
    await t.try("bad args", () => sys("_system/frontend/indexes", { nope: 1 }));
    await t.try("GET indexes", async () => { const r = await go("GET", "/api/get_indexes"); return { ...r, body: { ...r.body, indexes: rows(r.body.indexes) } }; });
  },

  async deployPush(t) {
    const go = admin(t);
    const start = (def, more) => go("POST", "/api/deploy2/start_push", push(t, def, more));
    const code = { status: 0 };
    await t.try("config hashes", async () => { const r = await go("POST", "/api/get_config_hashes", { adminKey: t.target.adminKey }); return { ...tidy(r), body: { ...tidy(r.body), moduleHashes: rows(tidy(r.body.moduleHashes)) } }; });
    await t.try("config", async () => { const r = await go("POST", "/api/get_config", { adminKey: t.target.adminKey }); return { ...r, body: { ...r.body, modules: rows(r.body.modules?.filter((m) => !m.path.startsWith("_deps/")).map(({ source, sourceMap, ...m }) => ({ ...m, source: source.length > 0, map: !!sourceMap }))) } }; });
    await t.try("bad key", () => go("POST", "/api/deploy2/start_push", { ...push(t, app([])), adminKey: "nope" }));
    await t.try("no key", () => go("POST", "/api/get_config_hashes", {}));
    const small = [mod("a.js", `export const q = ${fn("Query", "1")};\nexport const m = ${fn("Mutation", "2")};`), mod("dir/b.js", `export default ${fn("Action", "3")};`)];
    // Module analysis: what cannot be deployed, and why.
    const bad = {
      "syntax error": [mod("a.js", "export const = 1;")],
      "throws at import": [mod("a.js", "throw new Error('at import');")],
      "throws a string": [mod("a.js", "throw 'text';")],
      "logs at import": [mod("a.js", "console.log('hello', 1); throw new TypeError('after a log');")],
      "missing import": [mod("a.js", "import './nothing.js';")],
      "missing export": [mod("a.js", "import { x } from './b.js'; x;"), mod("b.js", "export const y = 1;")],
      "bad path": [mod("a-b.js", "export const x = 1;")],
      "path without js": [mod("a", "export const x = 1;")],
      "bad function name": [mod("a.js", `const f = ${fn("Query")}; export { f as "a-b" };`)],
      "both kinds": [mod("a.js", `export const f = ${fn("Query", "1", ", isMutation: true")};`)],
      "public and internal": [mod("a.js", `export const f = ${fn("Query", "1", ", isInternal: true")};`)],
      "args not a string": [mod("a.js", `export const f = ${fn("Query", "1", ", exportArgs: () => 5")};`)],
      "args not JSON": [mod("a.js", `export const f = ${fn("Query", "1", ", exportArgs: () => '{'")};`)],
      "args wrong type": [mod("a.js", `export const f = ${fn("Query", "1", `, exportArgs: () => '{"type":"string"}'`)};`)],
      "args not a function": [mod("a.js", `export const f = ${fn("Query", "1", ", exportArgs: 5")};`)],
      "returns not a string": [mod("a.js", `export const f = ${fn("Query", "1", ", exportReturns: () => 5")};`)],
      "returns not a function": [mod("a.js", `export const f = ${fn("Query", "1", ", exportReturns: 5")};`)],
      "handler not a function": [mod("a.js", `export const f = ${fn("Query", "1", ", _handler: 5")};`)],
      "http without default": [mod("http.js", "export const x = 1;")],
      "http not a router": [mod("http.js", "export default 5;")],
      "http not a router object": [mod("http.js", "export default {};")],
      "http without getRoutes": [mod("http.js", "export default { isRouter: true };")],
      "http routes not a list": [mod("http.js", "export default { isRouter: true, getRoutes: () => 5 };")],
      "http bad method": [mod("http.js", "export default { isRouter: true, getRoutes: () => [['/x', 'HEAD', () => 1]] };")],
      "http bad path": [mod("http.js", "export default { isRouter: true, getRoutes: () => [[5, 'GET', () => 1]] };")],
      "http bad handler": [mod("http.js", "export default { isRouter: true, getRoutes: () => [['/x', 'GET', 5]] };")],
      "crons without default": [mod("crons.js", "export const x = 1;")],
      "crons not crons": [mod("crons.js", "export default {};")],
      "crons without export": [mod("crons.js", "export default { isCrons: true };")],
      "crons bad spec": [mod("crons.js", `export default { isCrons: true, export: () => '{"x":{"name":"a:m","args":[{}],"schedule":{"type":"cron","cron":"nope"}}}' };`)],
      "crons missing function": [mod("a.js", "export const x = 1;"), mod("crons.js", `export default { isCrons: true, export: () => '{"x":{"name":"a:m","args":[{}],"schedule":{"type":"interval","seconds":"${Buffer.from(new BigInt64Array([60n]).buffer).toString("base64")}"}}}' };`)],
      "fetch at import": [mod("a.js", "await fetch('http://127.0.0.1:1/');")],
      "syscall at import": [mod("a.js", "await Convex.asyncSyscall('1.0/get', '{}');")],
      "sync syscall at import": [mod("a.js", "Convex.syscall('1.0/queryStream', '{}');")],
      "timer at import": [mod("a.js", "await new Promise((r) => setTimeout(r, 1));")],
      "env at import": [mod("a.js", "throw new Error('env ' + process.env.NOTHING + ' ' + process.env.CONVEX_CLOUD_URL);")],
      "random at import": [mod("a.js", "throw new Error('random ' + typeof Math.random() + ' ' + typeof Date.now());")],
      "endless import": [mod("a.js", "for (;;) {}")],
      "unknown environment": [mod("a.js", "export const x = 1;", "moon")],
    };
    for (const [label, modules] of Object.entries(bad)) await t.try(`bad: ${label}`, async () => { const r = await start(app(modules), { dryRun: true }); return r.status === 200 ? { status: 200, functions: tidy(r.body.analysis[""].functions) } : r; });
    await t.try("bad: version", () => start(app(small, { udfServerVersion: "nope" }), { dryRun: true }));
    await t.try("bad: old version", async () => { const r = await start(app(small, { udfServerVersion: "0.1.0" }), { dryRun: true }); return r.status === 200 ? 200 : r; });
    await t.try("bad: unknown unchanged module", () => start(app(small, { unchangedModuleHashes: [{ path: "zzz.js", environment: "isolate", sha256: "00".repeat(32) }] }), { dryRun: true }));
    // Keys differ in length, so the column does too.
    await t.try("bad: no app", async () => { const r = await go("POST", "/api/deploy2/start_push", { adminKey: t.target.adminKey }); r.body.message = r.body.message.replace(/column \d+/, "column N"); return r; });
    for (const [label, body] of Object.entries({ "schema throws": "throw new Error('in schema');", "schema without default": "export const x = 1;", "schema not a schema": "export default 5;", "schema not JSON": "export default { export: () => '{' };", "schema reads env": "export default { export: () => process.env.X };", "schema imports": "import './a.js'; export default {};" })) {
      await t.try(`bad: ${label}`, () => start(app(small, { schema: mod("schema.js", body) }), { dryRun: true }));
      await t.try(`evaluate: ${label}`, () => go("POST", "/api/deploy2/evaluate_schema", push(t, app([], { schema: mod("schema.js", body) }))));
    }
    // A whole push by hand, then one that removes and changes modules, then a lost race.
    const status = (start) => go("POST", "/api/deploy2/wait_for_schema", { adminKey: t.target.adminKey, schemaChange: start.body.schemaChange, timeoutMs: 10000, dryRun: false });
    const finish = (start, more = {}) => go("POST", "/api/deploy2/finish_push", { adminKey: t.target.adminKey, startPush: start.body, dryRun: false, ...more });
    const one = await start(app(small));
    t.rec("push", tidy(one));
    await t.try("wait", () => status(one));
    await t.try("finish without committing", async () => tidy(await finish(one, { dryRun: true })));
    await t.try("finish", async () => { const r = tidy(await finish(one)); const d = r.body.componentDiffs?.[""]; if (d) { d.moduleDiff.removed = d.moduleDiff.removed.filter((p) => !p.startsWith("_deps/")); delete d.schemaDiff; } return r; });
    await t.try("runs new code", () => go("POST", "/api/query", { path: "a:q", args: {}, format: "json" }));
    await t.try("old code is gone", () => go("POST", "/api/query", { path: "fns:echo", args: { v: 1 }, format: "json" }));
    await t.try("finish again", async () => tidy(await finish(one)));
    const hashes = (await go("POST", "/api/get_config_hashes", { adminKey: t.target.adminKey })).body.moduleHashes;
    const kept = hashes.filter((h) => h.path === "a.js").map((h) => ({ path: h.path, environment: h.environment, sha256: h.hash }));
    const two = await start(app([mod("c.js", `export const x = ${fn("Query", "4")};`)], { unchangedModuleHashes: kept, udfServerVersion: "1.51.0" }));
    t.rec("push with an unchanged module", tidy(two));
    await t.try("finish it", async () => tidy(await finish(two)));
    await t.try("wrong hash of an unchanged module", () => start(app([], { unchangedModuleHashes: kept.map((k) => ({ ...k, sha256: "00".repeat(32) })) })));
    const three = await start(app(small));
    await go("POST", "/api/update_environment_variables", { changes: [{ name: "RACE", value: "1" }] });
    await t.try("environment changed during the push", () => finish(three));
    await go("POST", "/api/update_environment_variables", { changes: [{ name: "RACE" }] });
    await t.try("evaluate push", async () => tidy(await go("POST", "/api/deploy2/evaluate_push", push(t, app(small, { schema: schemaModule([table("t1", obj({ a: "string" }), [ix("by_a", "a")])]) })))));
    await t.try("for codegen", async () => tidy(await start(app(small), { dryRun: true, forCodegen: true })));
    await t.try("report completed", () => go("POST", "/api/deploy2/report_push_completed", { adminKey: t.target.adminKey, spans: [] }));
    await t.try("auth config", async () => {
      const auth = (body) => [mod("auth.config.js", body)];
      const out = {};
      for (const [k, body] of Object.entries({ good: "export default { providers: [{ domain: 'https://x.example.com', applicationID: 'convex' }] };", "no default": "export const x = 1;", "not an object": "export default 5;", "no providers": "export default {};", "bad provider": "export default { providers: [{ domain: 1 }] };", "extra field": "export default { providers: [{ domain: 'https://x.example.com', applicationID: 'c', extra: 1 }] };", jwt: "export default { providers: [{ type: 'customJwt', issuer: 'https://i.example.com', jwks: 'https://i.example.com/jwks', algorithm: 'RS256', applicationID: 'a' }] };", throws: "throw new Error('auth');", "needs env": "export default { providers: [{ domain: process.env.MISSING_DOMAIN, applicationID: 'convex' }] };" })) {
        const r = await start(app(auth(body)), { dryRun: true });
        out[k] = r.status === 200 ? r.body.appAuth : r;
      }
      return out;
    });
    await restore(t);
    await t.try("the app works", () => t.http.query("fns:echo", { v: 1 }));
    return code;
  },

  async deploySchema(t) {
    const go = admin(t), sys = system(t);
    const key = { adminKey: t.target.adminKey };
    const m = [mod("a.js", `export const q = ${fn("Query", "1")};`)];
    const start = (tables, more = {}, validate = true) => go("POST", "/api/deploy2/start_push", push(t, app(m, { schema: tables && schemaModule(tables, validate) }), more));
    const wait = (s, timeoutMs = 10000) => go("POST", "/api/deploy2/wait_for_schema", { ...key, schemaChange: s.body.schemaChange, timeoutMs, dryRun: false });
    const finish = (s) => go("POST", "/api/deploy2/finish_push", { ...key, startPush: s.body, dryRun: false });
    const diffs = (r) => (r.status === 200 ? tidy({ index: r.body.componentDiffs[""].indexDiff, schema: r.body.componentDiffs[""].schemaDiff }) : r);
    const whole = async (label, tables, validate) => {
      const s = await start(tables, {}, validate);
      t.rec(`${label}: start`, s.status === 200 ? tidy({ change: s.body.schemaChange, schema: s.body.analysis[""].schema }) : s);
      if (s.status !== 200) return;
      const w = await wait(s);
      t.rec(`${label}: wait`, w);
      if (w.body.type === "complete") t.rec(`${label}: finish`, diffs(await finish(s)));
    };
    const evaluate = async (tables, validate) => tidy(await go("POST", "/api/deploy2/evaluate_schema", push(t, app([], { schema: tables && schemaModule(tables, validate) }))));
    const ids = {};
    for (const doc of [{ kind: "circle", r: 1 }, { kind: "sq", side: 2 }]) ids[doc.kind] = await t.http.mutation("db:insert", { table: "shapes", doc });
    // Documents are validated in the order of their random IDs, so only one of them may be wrong.
    await t.http.mutation("db:clear", { table: "anything" });
    await t.http.mutation("db:insertMany", { table: "anything", docs: [{ v: "a" }, { v: 2 }, { w: 3 }] });
    const any = { type: "any" };
    await whole("violated", [table("shapes", obj({ kind: "string", r: "number" }))]);
    await whole("violated union", [table("anything", { type: "union", value: [obj({ v: "string" }), obj({ w: "number" })] })]);
    await whole("not enforced", [table("shapes", obj({ kind: "string" }))], false);
    await whole("back to strict", [table("shapes", { type: "union", value: [obj({ kind: "string" }), obj({ kind: "string", r: "number" })] })]);
    await whole("indexes", [table("shapes", any, [ix("by_kind", "kind"), ix("by_two", "kind", "r")]), table("fresh", obj({ a: "string" }), [ix("by_a", "a")])]);
    await t.try("evaluate same", () => evaluate([table("shapes", any, [ix("by_kind", "kind"), ix("by_two", "kind", "r")]), table("fresh", obj({ a: "string" }), [ix("by_a", "a")])]));
    await t.try("evaluate changed", () => evaluate([table("shapes", any, [ix("by_kind", "r")], { stagedDbIndexes: [ix("by_new", "side")] }), table("other", any, [ix("x", "y")])]));
    await t.try("evaluate none", () => evaluate(null));
    await whole("indexes again", [table("shapes", any, [ix("by_kind", "kind"), ix("by_two", "kind", "r")]), table("fresh", obj({ a: "string" }), [ix("by_a", "a")])]);
    await whole("index changed and removed", [table("shapes", any, [ix("by_kind", "r")]), table("fresh", obj({ a: "string" }))]);
    await whole("staged index", [table("shapes", any, [ix("by_kind", "r")], { stagedDbIndexes: [ix("by_later", "side")] })]);
    // Nobody waits for a staged index, so its backfill may still be running.
    await t.try("staged is listed", async () => { for (let i = 0; ; i++) { const xs = (await sys("_system/frontend/indexes", { tableName: "shapes", tableNamespace: null })).body.value; if (i === 200 || !xs.some((x) => x.backfill.state === "backfilling")) return rows(xs); await sleep(50); } });
    await whole("staged index enabled", [table("shapes", any, [ix("by_kind", "r"), ix("by_later", "side")])]);
    await whole("index disabled", [table("shapes", any, [ix("by_later", "side")], { stagedDbIndexes: [ix("by_kind", "r")] })]);
    await whole("search and vector", [table("shapes", any, [], { searchIndexes: [{ indexDescriptor: "s", searchField: "kind", filterFields: ["r"] }], vectorIndexes: [{ indexDescriptor: "v", vectorField: "e", dimensions: 3, filterFields: [] }] })]);
    await t.try("evaluate search", () => evaluate([table("shapes", any, [], { searchIndexes: [{ indexDescriptor: "s", searchField: "side", filterFields: [] }] })]));
    await whole("no schema", null);
    const invalid = {
      "reserved index": [table("shapes", any, [ix("by_id", "a")])],
      "creation time index": [table("shapes", any, [ix("by_creation_time", "a")])],
      "index name": [table("shapes", any, [ix("a-b", "a")])],
      "underscore index": [table("shapes", any, [ix("_a", "a")])],
      "no fields": [table("shapes", any, [ix("a")])],
      "duplicate field": [table("shapes", any, [ix("a", "x", "x")])],
      "ends in creation time": [table("shapes", any, [ix("a", "x", "_creationTime")])],
      "system field": [table("shapes", any, [ix("a", "_id")])],
      "duplicate index": [table("shapes", any, [ix("a", "x"), ix("a", "y")])],
      "too many fields": [table("shapes", any, [ix("a", ...Array.from({ length: 17 }, (_, i) => `f${i}`))])],
      "too many indexes": [table("shapes", any, Array.from({ length: 65 }, (_, i) => ix(`i${i}`, `f${i}`)))],
      "missing field": [table("shapes", obj({ kind: "string" }), [ix("a", "nope")])],
      "bad table name": [table("a-b", any)],
      "system table": [table("_users", any)],
      "duplicate table": [table("shapes", any), table("shapes", any)],
      "not an object": [table("shapes", { type: "string" })],
      "system field in document": [table("nodocs", obj({ _id: "string" }))],
      "bad field": [table("shapes", obj({ $a: "string" }))],
      "unknown type": [table("shapes", obj({ a: "potato" }))],
      "id of unknown table": [table("nodocs", obj({ kind: { type: "id", tableName: "nowhere" } }))],
      "vector dimensions": [table("shapes", any, [], { vectorIndexes: [{ indexDescriptor: "v", vectorField: "e", dimensions: 1, filterFields: [] }] })],
      "vector filter": [table("shapes", any, [], { vectorIndexes: [{ indexDescriptor: "v", vectorField: "e", dimensions: 3, filterFields: ["e", "e"] }] })],
      "search filters": [table("shapes", any, [], { searchIndexes: [{ indexDescriptor: "s", searchField: "e", filterFields: ["a", "a"] }] })],
    };
    for (const [label, tables] of Object.entries(invalid)) await t.try(`invalid: ${label}`, async () => { const r = await start(tables, { dryRun: true }); return r.status === 200 ? { status: 200, state: await wait(r) } : r; });
    await t.try("invalid: extra key", () => go("POST", "/api/deploy2/evaluate_schema", push(t, app([], { schema: mod("schema.js", `export default { export: () => '{"tables":5}' };`) }))));
    // Two pushes with different schemas: the later one wins.
    const first = await start([table("shapes", any, [ix("one", "a")])]);
    const second = await start([table("shapes", any, [ix("two", "b")])]);
    await t.try("raced", async () => [await wait(first), await wait(second)]);
    await t.try("finish the loser", () => finish(first));
    await t.try("finish the winner", async () => diffs(await finish(second)));
    // A write that breaks a schema still on its way.
    await whole("open", [table("shapes", any)]);
    const legacy = (tables, dryRun) => go("POST", "/api/prepare_schema", { ...key, bundle: schemaModule(tables), dryRun });
    await t.try("prepare: dry run", async () => { const { status, body } = await legacy([table("shapes", any, [ix("p", "a")])], true); return { status, body: { ...body, schemaId: typeof body.schemaId } }; });
    const prepared = await legacy([table("shapes", any, [ix("p", "a")]), table("later", obj({ a: "string" }))], false);
    t.rec("prepare", { ...prepared, body: { ...prepared.body, schemaId: typeof prepared.body.schemaId } });
    const state = async (id) => { for (let i = 0; i < 200; i++) { const r = await go("GET", `/api/schema_state/${id}`); if (r.body.schemaState?.state !== "pending" && !r.body.indexes?.some((x) => x.backfill.state !== "done")) return { ...r, body: { ...r.body, ...(r.body.indexes ? { indexes: rows(r.body.indexes) } : {}) } }; await sleep(50); } };
    await t.try("schema state", () => state(prepared.body.schemaId));
    await t.try("schema state of nonsense", async () => [await go("GET", "/api/schema_state/nonsense"), await go("GET", `/api/schema_state/${ids.sq}`)]);
    const config = (more) => go("POST", "/api/push_config", { ...key, config: { functions: "convex/" }, modules: m, udfServerVersion: "1.52.0", schemaId: prepared.body.schemaId, ...more });
    await t.try("push config", () => config({}));
    await t.try("push config works", () => go("POST", "/api/query", { path: "a:q", args: {}, format: "json" }));
    await t.try("push config, bad version", () => config({ udfServerVersion: "x" }));
    await t.try("push config, bad module", () => config({ modules: [mod("a.js", "throw new Error('x')")] }));
    await t.try("push config without a schema", () => config({ schemaId: undefined }));
    await t.try("schemas", () => sys("_system/frontend/getSchemas"));
    await restore(t);
    await t.http.mutation("db:clear", { table: "shapes" });
    await t.http.mutation("db:clear", { table: "anything" });
  },

  // The CLI itself, with files that a developer would write.
  async deployCli(t) {
    const convex = (p) => t.tmp(path.join("convex", p));
    const deploy = ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"];
    await t.cli("dry run", [...deploy, "--dry-run"]);
    await t.cli("codegen", ["codegen", "--typecheck", "disable"]);
    t.rec("generated", fs.readdirSync(convex("_generated")).sort().map((f) => [f, fs.readFileSync(convex(`_generated/${f}`), "utf8")]));
    await t.cli("codegen dry run", ["codegen", "--typecheck", "disable", "--dry-run"]);
    await t.cli("dev once", ["dev", "--once", "--typecheck", "disable", "--codegen", "disable"]);
    await t.cli("dev once, run", ["dev", "--once", "--typecheck", "disable", "--codegen", "disable", "--run", "fns:secret"]);
    await t.cli("run push", ["run", "--push", "--typecheck", "disable", "--codegen", "disable", "fns:echo", '{"v":1}']);
    await t.cli("run identity", ["run", "more:identity", "--identity", '{"name":"Ann","subject":"s1","issuer":"https://i.example.com"}']);
    await t.cli("run bad args", ["run", "fns:required"]);
    await t.cli("run not JSON", ["run", "fns:echo", "{"]);
    await t.cli("run mutation", ["run", "db:bump", '{"name":"cli"}']);
    await t.cli("run action", ["run", "more:leaf", '{"x":2}']);
    await t.cli("run unknown component", ["run", "--component", "nope", "fns:echo", "{}"]);
    await t.cli("run system table missing", ["data", "nothing_here"]);
    await t.http.mutation("db:clear", { table: "imported" });
    await t.http.mutation("db:insertMany", { table: "imported", docs: [{ name: "d1", value: 1 }, { name: "d2", value: 2.5 }] });
    for (const format of ["pretty", "json", "jsonArray", "jsonl", "jsonLines", "csv"]) await plainIds(t, () => t.cli(`data ${format}`, ["data", "imported", "--limit", "2", "--order", "desc", "--format", format]));
    await t.cli("data unknown component", ["data", "--component", "nope"]);
    const { rec } = t;
    t.rec = (label, value) => rec(label, { ...value, out: value.out.map((l) => l.replace(/\d+\.json/, "N.json")) });
    await t.cli("function spec to a file", ["function-spec", "--file"]);
    t.rec = rec;
    await t.try("function spec file", () => fs.readdirSync(t.tmp("")).filter((f) => f.startsWith("function_spec")).map((f) => { const p = t.tmp(f), s = JSON.parse(fs.readFileSync(p, "utf8")); fs.rmSync(p); return [f.replace(/\d+/, "N"), Object.keys(s), s.functions.length]; }));
    await t.http.mutation("db:remove", { id: (await t.http.query("db:collect", { table: "imported" }))[0]._id });
    const originals = Object.fromEntries(["schema.ts", "crons.ts"].map((f) => [f, fs.readFileSync(convex(f), "utf8")]));
    const schema = originals["schema.ts"];
    const broken = async (label, file, text) => {
      t.write(convex(file), text);
      await plainIds(t, () => t.cli(label, deploy));
      if (originals[file]) t.write(convex(file), originals[file]); else fs.rmSync(convex(file));
    };
    await broken("broken module", "deployTmp.ts", "export const x: number = 1;\nfunction inner() {\n  throw new Error('no import for you');\n}\ninner();\n");
    await broken("broken crons", "crons.ts", `import { cronJobs } from "convex/server";\nconst c = cronJobs();\nc.cron("x", "61 * * * *", "a:b" as any);\nexport default c;\n`);
    await broken("schema that does not fit", "schema.ts", schema.replace("imported: defineTable({ name: v.string(), value: v.number() })", "imported: defineTable({ name: v.string(), value: v.string() })"));
// One change at a time: the CLI prints several in no fixed order.
    const imported = "imported: defineTable({ name: v.string(), value: v.number() })";
    await broken("schema with a new index", "schema.ts", schema.replace(imported, `${imported}.index("by_value", ["value"])`));
    await broken("schema with a search index", "schema.ts", schema.replace(imported, `${imported}.index("by_value", ["value"]).searchIndex("by_text", { searchField: "name" })`));
    await broken("schema with a staged index", "schema.ts", schema.replace(imported, `${imported}.index("by_value", ["value"]).index("by_name", { fields: ["name"], staged: true })`));
    await broken("schema with one index", "schema.ts", schema.replace(imported, `${imported}.index("by_value", ["value"])`));
    await restore(t);
    t.write(convex("deployTmp.ts"), `import { query } from "./_generated/server";\nexport const hi = query({ args: {}, handler: () => "hi" });\n`);
    await t.cli("add a module", deploy);
    await t.cli("run it", ["run", "deployTmp:hi"]);
    fs.rmSync(convex("deployTmp.ts"));
    await t.cli("remove a module", deploy);
    await t.cli("it is gone", ["run", "deployTmp:hi"]);
    await t.http.mutation("db:clear", { table: "imported" });
  },

  // The app grows components, uses them, and loses them again.
  async deployComponents(t) {
    const go = admin(t), sys = system(t);
    const convex = (p) => t.tmp(path.join("convex", p));
    const source = path.join(import.meta.dirname, "../apps/components");
    const deploy = ["deploy", "--typecheck", "disable", "-y"];
    // Only this route takes a component; `/api/query` ignores the field.
    const q = (path, args = {}, componentPath) => go("POST", "/api/function", { path, args, format: "json", ...(componentPath !== undefined ? { componentPath } : {}) });
    const m = q;
    const site = async (p, init) => { const r = await fetch(t.target.siteUrl + p, init); return [r.status, await r.text()]; };
    await go("POST", "/api/update_environment_variables", { changes: [{ name: "SHARED", value: "from the app" }] });
    fs.cpSync(source, t.tmp("convex"), { recursive: true });
    await t.cli("mount", deploy);
    t.rec("generated", ["convex/_generated", "convex/counter/_generated"].flatMap((d) => (fs.existsSync(t.tmp(d)) ? fs.readdirSync(t.tmp(d)).sort().map((f) => [`${d}/${f}`, fs.readFileSync(t.tmp(`${d}/${f}`), "utf8")]) : [])));
    const all = await sys("_system/frontend/components:list");
    t.rec("components", { ...all, body: { ...all.body, value: rows(all.body.value) } });
    const ids = Object.fromEntries((all.body.value ?? []).map((c) => [c.path, c.id]));
    for (const f of ["bumpBoth", "bumpThenFail", "caught", "throwInside", "internalOfComponent", "wrongArgs", "returnsBad"]) await t.try(`mutation ${f}`, () => t.http.mutation(`deployMounts:${f}`, {}));
    for (const f of ["readBoth", "envs", "handles", "paginated", "nested"]) await t.try(`query ${f}`, () => t.http.query(`deployMounts:${f}`, {}));
    for (const f of ["act", "scheduled", "handleAcross"]) await t.try(`action ${f}`, () => t.http.action(`deployMounts:${f}`, {}));
    await t.try("tables are separate", async () => [await q("lib:list", {}, "first"), await q("lib:list", {}, "second"), await q("lib:list", {}, "first/inner")]);
    await t.try("component from outside", async () => [await q("lib:list"), await go("POST", "/api/function", { path: "lib:list", args: {}, format: "json", componentPath: "first" }, null), await go("POST", "/api/query", { path: "lib:list", args: {}, format: "json", componentPath: "first" }), await q("lib:list", {}, "nope"), await q("lib:nope", {}, "first")]);
    await t.try("internal in component", () => m("lib:hidden", {}, "first"));
    for (const p of ["/one/ping", "/one/ping/x", "/two/ping", "/one", "/one/none", "/one/deep/ping", "/hello?who=me"]) await t.try(`http ${p}`, () => site(p));
    await t.cli("run in component", ["run", "--component", "first", "lib:add", '{"n":5}']);
    await t.cli("run in nested component", ["run", "--component", "first/inner", "lib:list"]);
    await t.cli("data tables in component", ["data", "--component", "first"]);
    await plainIds(t, () => t.cli("data in component", ["data", "--component", "first", "counts", "--format", "jsonLines"]));
    await t.cli("env does not reach in", ["run", "--component", "second", "lib:env"]);
    await t.try("modules everywhere", async () => { const r = await sys("_system/frontend/modules:listForAllComponents"); return rows(r.body.value?.map(([c, ms]) => [Object.keys(ids).find((k) => ids[k] === c) ?? c, rows(ms)])); });
    await t.try("modules of one", async () => { const r = await sys("_system/frontend/modules:list", { componentId: ids.first }); return rows(r.body.value); });
    await t.try("schemas of one", async () => tidy(await sys("_system/frontend/getSchemas", { componentId: ids.first })));
    await t.try("indexes of one", () => sys("_system/frontend/indexes", { tableName: "counts", tableNamespace: ids.first }));
    await t.cli("mount again", [...deploy, "--codegen", "disable"]);
    // Definitions that cannot work.
    const config = fs.readFileSync(convex("convex.config.ts"), "utf8");
    for (const [label, from, to] of [
      ["same name twice", 'name: "second"', 'name: "first"'],
      ["missing env", 'env: { MODE: "literal", FROM_APP: app.env.SHARED }', "env: {}"],
      ["unknown env", 'MODE: "literal"', 'NOPE: "literal"'],
      ["undeclared parent env", "app.env.SHARED", "app.env.OTHER"],
      ["same prefix", 'httpPrefix: "/two/"', 'httpPrefix: "/one/"'],
      ["bad prefix", 'httpPrefix: "/two/"', 'httpPrefix: "two"'],
      ["bad name", 'name: "second"', 'name: "se-cond"'],
      ["empty name", 'name: "second"', 'name: ""'],
      ["throws", "export default app", "throw new Error('config'); export default app"],
      ["not an app", "export default app", "export default 5"],
      ["required env missing", "SHARED: v.string()", "SHARED: v.string(), REQUIRED: v.string()"],
      ["env of wrong value", "SHARED: v.string()", 'SHARED: v.literal("x")'],
      ["env of wrong type", "SHARED: v.string()", "SHARED: v.number()"],
    ]) {
      if (!config.includes(from)) throw new Error(`the components app lacks ${from}`);
      t.write(convex("convex.config.ts"), config.replace(from, to));
      await t.cli(`bad: ${label}`, [...deploy, "--codegen", "disable"]);
    }
    await t.try("required env cannot go", () => go("POST", "/api/update_environment_variables", { changes: [{ name: "SHARED" }] }));
    await t.try("delete while mounted", () => go("POST", "/api/delete_component", { componentId: ids.second }));
    // `second` goes, comes back with its data, and then everything goes.
    t.write(convex("convex.config.ts"), config.replace(/app\.use\(counter, \{ name: "second".*\n/, ""));
    await t.cli("unmount second", [...deploy, "--codegen", "disable"]);
    await t.try("second is unmounted", async () => [rows((await sys("_system/frontend/components:list")).body.value), await q("lib:list", {}, "second"), await site("/two/ping")]);
    t.write(convex("convex.config.ts"), config);
    await t.cli("remount second", [...deploy, "--codegen", "disable"]);
    await t.try("second kept its data", () => q("lib:list", {}, "second"));
    for (const f of fs.readdirSync(source, { recursive: true, withFileTypes: true })) if (f.isFile()) fs.rmSync(path.join(f.parentPath.replace(source, t.tmp("convex")), f.name));
    fs.rmSync(convex("counter"), { recursive: true, force: true });
    await restore(t);
    await t.try("all unmounted", async () => rows((await sys("_system/frontend/components:list")).body.value));
    await t.try("delete parts", async () => { const out = []; for (const p of ["second", "first", "first"]) out.push(await go("POST", "/api/delete_component", { componentId: ids[p] })); return out; });
    await t.try("delete nonsense", async () => [await go("POST", "/api/delete_component", { componentId: "nope" }), await go("POST", "/api/delete_component", {}), await go("POST", "/api/delete_component", { componentId: null })]);
    await t.try("all deleted", async () => rows((await sys("_system/frontend/components:list")).body.value));
    await go("POST", "/api/update_environment_variables", { changes: [{ name: "SHARED" }] });
  },
};

// Actions in Node.js: what they get, how they fail, what they call and how they are pushed.
import fs from "node:fs";
import path from "node:path";
import esbuild from "esbuild";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = async (t, method, url, body, headers = {}) => {
  const r = await t.fetch(url, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const admin = (t) => ({ authorization: `Convex ${t.target.adminKey}` });
// The whole answer, with its log lines. Lines about durations differ between any two runs.
const run = async (t, path, args = {}, headers = {}) => {
  const { status, body } = await send(t, "POST", "/api/action", { path, args, format: "json" }, headers);
  if (body?.logLines) body.logLines = body.logLines.map((l) => l.replace(/\b\d+(\.\d+)?ms\b/g, "<ms>"));
  return { status, body };
};
const system = (t, path, args = {}) => send(t, "POST", "/api/query", { path, args, format: "json" }, admin(t));
const setEnv = (t, vars) => send(t, "POST", "/api/update_environment_variables", { changes: Object.entries(vars).map(([name, value]) => (value === null ? { name } : { name, value })) }, admin(t));
const settled = async (t, id) => {
  for (let i = 0; i < 200; i++) {
    const j = await t.http.query("nodeFar:job", { id });
    if (!["pending", "inProgress"].includes(j?.state.kind)) return j;
    await sleep(50);
  }
  throw new Error("the job never ended");
};

export const scenarios = {
  async nodeRuns(t) {
    for (const [label, v] of [["null", null], ["big", 5n], ["bytes", new Uint8Array([0, 1, 255]).buffer], ["numbers", [NaN, -0, Infinity, 1.5]], ["deep", { a: [{ b: { c: "é😀" } }] }], ["long", "x".repeat(100000)]]) await t.try(`give ${label}`, () => t.http.action("nodeActs:give", { v }));
    await t.try("internal from outside", () => t.http.action("nodeActs:hidden", { v: 1 }));
    await t.try("internal as administrator", () => run(t, "nodeActs:hidden", { v: { a: [1, "x"] } }, admin(t)));
    await t.try("as a query", () => t.http.query("nodeActs:give", { v: 1 }));
    await t.try("as a mutation", () => t.http.mutation("nodeActs:give", { v: 1 }));
    for (const args of [{ n: 1 }, { n: "x" }, {}, { n: 1, more: 2 }, { n: 1, s: "wrong" }]) await t.try("typed", () => run(t, "nodeActs:typed", args));
    for (const f of ["plain", "helped", "default", "notAFunction", "notWrapped", "nope"]) await t.try(f, () => run(t, `nodeActs:${f}`));
    await t.try("the default export", () => run(t, "nodeActs"));
    await t.try("no such module", () => run(t, "nodeNope:x"));
    await setEnv(t, { NODE_VAR: "ünï \"x\"\n$HOME", NODE_ECHO: t.echo });
    for (const kind of await t.http.action("nodeActs:probes", {})) await t.try(`probe ${kind}`, () => run(t, "nodeActs:probe", { kind }));
    await setEnv(t, { NODE_VAR: "changed" });
    await t.try("a changed variable", () => run(t, "nodeActs:probe", { kind: "own" }));
    await setEnv(t, { NODE_VAR: null });
    await setEnv(t, { NODE_ECHO: null });
    await t.try("no variable", () => run(t, "nodeActs:probe", { kind: "own" }));
    await t.try("called from the other runtime", () => run(t, "nodeFar:callNode", { v: [1, { a: null }] }));
    for (const kind of ["none", "method", "convexNested", "number", "returnDate", "returnUndefined"]) await t.try(`called from the other runtime ${kind}`, () => run(t, "nodeFar:callNodeKind", { kind }));
    await t.try("side by side", async () => { const at = Date.now(); const r = await Promise.all(Array.from({ length: 12 }, (_, i) => t.http.action("nodeActs:give", { v: i }))); return [r, Date.now() - at < 10000]; });
  },
  async nodeErrors(t) {
    for (const kind of await t.http.action("nodeErrors:kinds", {})) await t.try(kind, () => run(t, "nodeErrors:fail", { kind }));
    for (const kind of ["convex", "convexNested", "convexNull"]) await t.try(`client ${kind}`, () => t.http.action("nodeErrors:fail", { kind }));
    for (const kind of ["rejection", "rejectionText", "rejectionNull", "exception", "exit", "exitCode", "exitLater", "printsThenExits"]) {
      await t.try(`end ${kind}`, () => run(t, "nodeErrors:end", { kind }));
      await t.try(`after ${kind}`, () => run(t, "nodeErrors:end", { kind: "again" }));
    }
    for (const kind of ["mutation", "several", "storage", "timer"]) await t.try(`dangling ${kind}`, () => run(t, "nodeErrors:dangling", { kind }));
  },
  async nodeConsole(t) {
    for (const kind of await t.http.action("nodeErrors:printKinds", {})) await t.try(kind, async () => {
      const r = await run(t, "nodeErrors:print", { kind });
      // A stack goes on into the backend's own code, which differs between two backends.
      if (kind === "trace") r.body.logLines = r.body.logLines.map((l) => l.split("\\n").slice(0, 3));
      return r;
    });
    await t.try("timed", () => run(t, "nodeErrors:timed"));
    for (const args of [{ n: 255 }, { n: 256 }, { n: 257 }, { n: 1023 }, { n: 1024 }, { n: 1025 }, { n: 3000 }, { n: 40, size: 32000 }]) await t.try(`many ${args.n}`, async () => { const r = await run(t, "nodeErrors:printMany", args); const ls = r.body.logLines ?? []; return { status: r.body.status, value: r.body.value, lines: ls.length, lengths: ls.reduce((n, l) => n + l.length, 0), last: ls.slice(-2).map((l) => l.slice(0, 200)) }; });
  },
  async nodeCalls(t) {
    await setEnv(t, { NODE_ECHO: t.echo });
    for (const kind of await t.http.action("nodeActs:callKinds", {})) await t.try(kind, () => run(t, "nodeActs:call", { kind }));
    const as = (identity) => ({ authorization: `Convex ${t.target.adminKey}:${Buffer.from(JSON.stringify(identity)).toString("base64")}` });
    const ann = { subject: "ann", issuer: "https://issuer.example", name: "Ann", emailVerified: true };
    await t.try("auth as a user", () => run(t, "nodeActs:call", { kind: "auth" }, as(ann)));
    await t.try("auth as an administrator", () => run(t, "nodeActs:call", { kind: "auth" }, admin(t)));
    await t.http.mutation("nodeFar:clear", { name: "nodeSched" });
    await t.try("scheduled", async () => await settled(t, await t.http.mutation("nodeFar:later", { name: "nodeSched", by: 3 })));
    await t.try("it ran once", () => t.http.query("nodeFar:peek", { name: "nodeSched" }));
    for (const kind of ["none", "method", "convexNested", "number"]) await t.try(`scheduled ${kind}`, async () => await settled(t, await t.http.mutation("nodeFar:laterFails", { kind })));
    await t.try("cancelled", async () => { const id = await t.http.mutation("nodeFar:laterFar", {}); await t.http.mutation("nodeFar:cancel", { id }); return await settled(t, id); });
    await setEnv(t, { NODE_ECHO: null });
  },
  async nodeEdges(t) {
    for (const kind of await t.http.action("nodeEdges:kinds", {})) await t.try(kind, () => run(t, "nodeEdges:edge", { kind }));
  },
  async nodeRoutes(t) {
    const borrowed = await t.http.action("nodeActs:borrow", {});
    t.rec("headers of a call", Object.keys(borrowed).filter((k) => !/^(host|connection|content-length|accept|user-agent|sec-|accept-|traceparent)/.test(k)).sort());
    t.rec("open headers", { name: borrowed["convex-action-function-name"], client: borrowed["convex-client"]?.replace(/[\d.]+$/, "N"), type: borrowed["content-type"] });
    const token = "convex-action-callback-token", links = [];
    const post = async (what, body, more = {}) => { const r = await send(t, "POST", `/api/actions/${what}`, body, { ...borrowed, ...more }); if (typeof r.body?.url === "string") { links.push(r.body.url); r.body.url = r.body.url.replace(/(token=)\w+/, "$1TOKEN"); } return r; };
    const each = async (what, bodies) => { for (const [label, body] of Object.entries(bodies)) await t.try(`${what} ${label}`, () => post(what, body)); };
    const routes = ["query", "mutation", "action", "vector_search", "schedule_job", "cancel_job", "create_function_handle", "sign_jwt", "create_service_token", "create_integration_runtime_token", "get_service_url", "storage_generate_upload_url", "storage_get_url", "storage_get_metadata", "storage_delete", "audit_log", "analytics_query"];
    for (const what of routes) {
      const { [token]: _, ...bare } = borrowed;
      await t.try(`${what} without a token`, () => send(t, "POST", `/api/actions/${what}`, {}, bare));
      await t.try(`${what} with a wrong token`, () => post(what, {}, { [token]: "nonsense" }));
      await t.try(`${what} with a changed token`, () => post(what, {}, { [token]: borrowed[token].slice(0, -3) + (borrowed[token].endsWith("aaa") ? "bbb" : "aaa") }));
      await t.try(`${what} GET`, () => send(t, "GET", `/api/actions/${what}`, undefined, borrowed));
      await t.try(`${what} GET without a token`, () => send(t, "GET", `/api/actions/${what}`, undefined, bare));
      await each(what, { "with nothing": {}, "with no JSON": "{", "with a list": [], "with no body": undefined });
    }
    const read = { path: "nodeFar:read", args: [{ name: "x" }] };
    await each("query", { good: read, "object of args": { ...read, args: { name: "x" } }, "no args": { path: "nodeFar:read" }, format: { ...read, format: "json" }, "encoded format": { ...read, format: "convex_encoded_json" }, "unknown field": { ...read, more: 1 }, "wrong args": { ...read, args: [{}] }, failing: { path: "nodeFar:failQ", args: [{ kind: "convex" }] }, missing: { path: "nodeFar:nope", args: [{}] }, "bad path": { path: "::", args: [{}] }, "a mutation": { path: "nodeFar:add", args: [{ name: "x", by: 1 }] }, both: { ...read, reference: "_reference/childComponent/x/y" }, reference: { reference: "_reference/childComponent/nope/lib/x", args: [{}] }, "bad reference": { reference: "nope", args: [{}] }, "bad handle": { functionHandle: "function://nope", args: [{}] }, "number as path": { path: 5, args: [{}] } });
    await t.http.mutation("nodeFar:clear", { name: "nodeRoutes" });
    const add = { path: "nodeFar:add", args: [{ name: "nodeRoutes", by: 1 }] };
    const once = { sessionId: "6b0c8a56-5a53-4c1e-9d0b-0f3f6a1f7a01", requestId: 1 };
    await each("mutation", { good: add, once: { ...add, mutationIdentifier: once }, again: { ...add, mutationIdentifier: once }, next: { ...add, mutationIdentifier: { ...once, requestId: 2 } }, "bad identifier": { ...add, mutationIdentifier: { sessionId: "x", requestId: 1 } }, failing: { path: "nodeFar:failM", args: [{ kind: "plain" }] }, "a query": read, format: { ...add, format: "json" } });
    await t.try("mutations ran", () => t.http.query("nodeFar:peek", { name: "nodeRoutes" }));
    await each("action", { good: { path: "nodeActs:hidden", args: [{ v: 1 }] }, failing: { path: "nodeErrors:inner", args: [{ kind: "convexNested" }] }, "a query": read, "other runtime": { path: "nodeFar:slow", args: [{ ms: 1 }] } });
    const far = Date.now() / 1000 + 3600;
    const jobs = {};
    for (const [label, body] of Object.entries({ good: { udfPath: "nodeFar:add", udfArgs: [{ name: "x", by: 1 }], scheduledTs: far }, "object of args": { udfPath: "nodeFar:add", udfArgs: { name: "x", by: 1 }, scheduledTs: far }, "no time": { udfPath: "nodeFar:add", udfArgs: [{}] }, "bad time": { udfPath: "nodeFar:add", udfArgs: [{}], scheduledTs: -1 }, "huge time": { udfPath: "nodeFar:add", udfArgs: [{}], scheduledTs: 1e30 }, "text as time": { udfPath: "nodeFar:add", udfArgs: [{}], scheduledTs: "x" }, "bad path": { udfPath: "::", udfArgs: [{}], scheduledTs: far }, missing: { udfPath: "nodeFar:nope", udfArgs: [{}], scheduledTs: far }, "wrong args": { udfPath: "nodeFar:add", udfArgs: [{}], scheduledTs: far }, "no function": { udfArgs: [{}], scheduledTs: far }, "bad handle": { functionHandle: "function://nope", udfArgs: [{}], scheduledTs: far } })) await t.try(`schedule_job ${label}`, async () => { const r = await post("schedule_job", body); jobs[label] = r.body?.jobId; return r; });
    await t.try("the job", () => t.http.query("nodeFar:job", { id: jobs.good }));
    await each("cancel_job", { good: { id: jobs.good }, "one that is over": { id: jobs.good }, "bad id": { id: "nope" }, "id of a file": { id: "kg2abcdefghjkmnpqrstvwxyz012345678" }, "number as id": { id: 5 } });
    await t.try("the job is cancelled", () => t.http.query("nodeFar:job", { id: jobs.good }));
    await each("create_function_handle", { good: { udfPath: "nodeFar:read" }, node: { udfPath: "nodeActs:hidden" }, missing: { udfPath: "nodeFar:nope" }, "bad path": { udfPath: "::" }, "bad reference": { reference: "nope" }, both: { udfPath: "nodeFar:read", reference: "nope" } });
    await each("sign_jwt", { "no lifetime": { claims: { a: 1 } }, good: { claims: { sub: "x" }, expiresInSeconds: 60 }, "claims as text": { claims: "x", expiresInSeconds: 60 }, "bad lifetime": { claims: {}, expiresInSeconds: -1 }, reserved: { claims: { exp: 1 }, expiresInSeconds: 60 } });
    await each("create_integration_runtime_token", { unknown: { integration: "nope" }, number: { integration: 5 } });
    const vector = { indexName: "vectors.by_e", vector: [1, 0, 0], limit: 1 };
    await each("vector_search", { good: { query: vector }, "bad index": { query: { ...vector, indexName: "nope.nope" } }, "bad query": { query: {} }, "text as query": { query: "x" } });
    let file;
    await t.try("upload", async () => { const { body } = await post("storage_generate_upload_url", {}); const r = await fetch(links.at(-1), { method: "POST", headers: { "content-type": "text/x" }, body: "stored" }); file = (await r.json()).storageId; return [body, r.status, file]; });
    for (const what of ["storage_get_url", "storage_get_metadata", "storage_delete", "storage_get_url", "storage_get_metadata", "storage_delete"]) await each(what, { "a file": { storageId: file }, "bad id": { storageId: "nope" }, "old id": { storageId: "0a0b0c0d-0a0b-4c0d-8a0b-0a0b0c0d0e0f" }, "number as id": { storageId: 5 } });
    await each("audit_log", { good: { body: { a: 1 } } });
    await each("analytics_query", { good: { sql: "SELECT 1" }, "number as SQL": { sql: 5 } });
    await t.try("unknown route", () => post("nope", {}));
    // An identity goes along in a header of its own.
    const as = { authorization: `Convex ${t.target.adminKey}:${Buffer.from(JSON.stringify({ subject: "ann", issuer: "https://issuer.example" })).toString("base64")}` };
    await t.try("identity", () => post("query", { path: "nodeFar:who", args: [{}] }, as));
    await t.try("bad identity", () => post("query", { path: "nodeFar:who", args: [{}] }, { authorization: "Bearer nonsense" }));
    await t.try("bad key", () => post("query", { path: "nodeFar:who", args: [{}] }, { authorization: "Convex nonsense" }));
  },
  async nodeDeploy(t) {
    const convex = (p) => path.join(t.tmp("convex"), p);
    const deploy = ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"];
    // The errors of Node.js name the temporary directory of the backend.
    const tidyCli = async (label, args) => {
      const { rec } = t;
      const clean = (l) => l.replace(/\/\S*\/modules\//g, "<modules>/");
      t.rec = (l, v) => rec(l, Array.isArray(v?.out) ? { ...v, out: v.out.map(clean), err: v.err?.map(clean) } : v);
      try { await t.cli(label, args); } finally { t.rec = rec; }
    };
    const hashes = async () => { const { body } = await send(t, "POST", "/api/get_config_hashes", { adminKey: t.target.adminKey }); const { moduleHashes, ...rest } = body; return { ...rest, node: moduleHashes.filter((m) => m.environment === "node" && !m.path.startsWith("_deps")).map((m) => m.path).sort() }; };
    const config = (node) => t.write(t.tmp("convex.json"), JSON.stringify({ node }));
    const version = () => system(t, "_system/frontend/node:version");
    await t.try("version", version);
    await t.try("hashes", hashes);
    await t.cli("function spec", ["function-spec"]);
    await t.try("modules", async () => { const r = await system(t, "_system/frontend/modules:list"); return r.body.value.filter(([p]) => /node/.test(p) && !p.startsWith("_deps")).sort(([a], [b]) => a.localeCompare(b)); });
    const uses = (body) => t.write(convex("nodeTmp.ts"), `"use node";\nimport { action } from "./_generated/server";\nimport { v } from "convex/values";\n${body}\n`);
    uses('import { parse } from "postgres-array";\nimport xtend from "xtend";\nexport const go = action({ args: {}, handler: () => [parse("{1,2}"), xtend({ a: 1 }, { b: 2 })] });');
    await t.cli("bundled packages", deploy);
    await t.cli("run bundled", ["run", "nodeTmp:go"]);
    config({ externalPackages: ["postgres-array", "xtend"] });
    await t.cli("external packages", deploy);
    await t.cli("run external", ["run", "nodeTmp:go"]);
    await t.try("hashes with external packages", hashes);
    await t.cli("external packages again", deploy);
    config({ externalPackages: ["*"] });
    await t.cli("all external", deploy);
    await t.cli("run all external", ["run", "nodeTmp:go"]);
    config({ externalPackages: ["xtend"] });
    await t.cli("one external", deploy);
    await t.cli("run one external", ["run", "nodeTmp:go"]);
    for (const nodeVersion of ["22", "24", "26", "18", "20", "21", "x"]) {
      config({ nodeVersion });
      await t.cli(`version ${nodeVersion}`, deploy);
      await t.try(`hashes with version ${nodeVersion}`, hashes);
    }
    await t.try("version when one was chosen", version);
    for (const defaultMemoryMb of [512, 2048, 1024, 0]) {
      config({ defaultMemoryMb });
      await t.cli(`memory ${defaultMemoryMb}`, deploy);
      await t.try(`hashes with memory ${defaultMemoryMb}`, hashes);
    }
    fs.rmSync(t.tmp("convex.json"));
    for (const [label, body] of Object.entries({
      "throws when loaded": 'console.log("loading"); console.warn("twice", 1);\nthrow new TypeError("at the top");',
      "throws in a function when loaded": 'const f = () => { throw new Error("deep at the top"); };\nf();',
      "throws no error when loaded": 'throw "text";',
      "rejects when loaded": 'await Promise.reject(new RangeError("awaited"));',
      "waits when loaded": 'await new Promise((r) => setTimeout(r, 50));\nexport const go = action({ args: {}, handler: () => 1 });',
      "exits when loaded": 'process.exit(4);',
      "rejects later when loaded": 'void Promise.reject(new Error("unheard"));\nexport const go = action({ args: {}, handler: () => 1 });',
      "a query": 'import { query } from "./_generated/server";\nexport const q = query({ args: {}, handler: () => 1 });',
      "a mutation": 'import { internalMutation } from "./_generated/server";\nexport const m = internalMutation({ args: {}, handler: () => 1 });',
      "an HTTP action": 'import { httpAction } from "./_generated/server";\nexport const h = httpAction(async () => new Response("x"));',
      "calls when loaded": 'import { api } from "./_generated/api";\nimport { createFunctionHandle } from "convex/server";\nawait createFunctionHandle(api.nodeFar.peek);',
      "prints when loaded": 'console.log("hello");\nexport const go = action({ args: {}, handler: () => 1 });',
      "reads a variable when loaded": 'const need = process.env.NODE_NEEDED ?? (() => { throw new Error("NODE_NEEDED is missing"); })();\nexport const go = action({ args: {}, handler: () => need });',
      "no functions": "export const x = 1;",
      "odd validators": 'export const go = action({ args: { a: v.union(v.literal(1), v.object({ b: v.optional(v.int64()) })) }, returns: v.array(v.id("messages")), handler: () => [] });',
    })) {
      uses(body);
      await tidyCli(`${label}`, deploy);
    }
    await setEnv(t, { NODE_NEEDED: "there" });
    uses('const need = process.env.NODE_NEEDED ?? (() => { throw new Error("NODE_NEEDED is missing"); })();\nexport const go = action({ args: {}, handler: () => need });');
    await t.cli("the variable is there", deploy);
    await t.cli("and is used", ["run", "nodeTmp:go"]);
    await setEnv(t, { NODE_NEEDED: null });
    await t.cli("the variable is gone", ["run", "nodeTmp:go"]);
    await t.cli("dry run", [...deploy, "--dry-run"]);
    // Modules that cannot be in Node.js.
    fs.rmSync(convex("nodeTmp.ts"));
    for (const f of ["http.ts", "crons.ts"]) {
      const was = fs.readFileSync(convex(f), "utf8");
      t.write(convex(f), `"use node";\n${was}`);
      await tidyCli(`${f} in Node.js`, deploy);
      t.write(convex(f), was);
    }
    t.write(convex("nodeTmp.ts"), '"use node";\nimport "./nodeActs";\nexport { give } from "./nodeActs";\n');
    await t.cli("reexports", deploy);
    await t.cli("run a reexport", ["run", "nodeTmp:give", '{"v":1}']);
    fs.rmSync(convex("nodeTmp.ts"));
    await t.cli("restore the app", deploy);
    // Modules that are as they were at first came with the push that brought them back.
    const packageOf = async (path) => (await system(t, "_system/frontend/modules:list")).body.value.find(([p]) => p === path)?.[1].sourcePackageId;
    const lib = fs.readFileSync(convex("nodeLib/helper.ts"), "utf8");
    await t.try("package at first", () => packageOf("nodeLib/helper.js"));
    t.write(convex("nodeLib/helper.ts"), `${lib}\nexport const more = 1;\n`);
    await t.cli("a changed module", deploy);
    await t.try("package after a change", () => packageOf("nodeLib/helper.js"));
    t.write(convex("nodeLib/helper.ts"), lib);
    await t.cli("the module as it was", deploy);
    await t.try("package after the change is undone", () => packageOf("nodeLib/helper.js"));
    await t.cli("the same again", deploy);
    await t.try("package after nothing changed", () => packageOf("nodeLib/helper.js"));
  },
  async nodeLimits(t) {
    for (const n of [5 << 20, (5 << 20) + 3000000, 15 << 20]) await t.try(`arguments of ${n}`, () => run(t, "nodeActs:size", { v: "x".repeat(n) }));
    for (const back of [15 << 20, (16 << 20) + 1]) await t.try(`an answer of ${back}`, async () => { const r = await run(t, "nodeActs:size", { v: "", back }); if (typeof r.body.value === "string") r.body.value = r.body.value.length; return r; });
  },
  async nodePush(t) {
    const go = (url, body) => send(t, "POST", url, body, admin(t));
    const key = { adminKey: t.target.adminKey };
    const fn = (kind, body, more = "") => `Object.assign((x) => x, { is${kind}: true, isPublic: true, exportArgs: () => '{"type":"any"}', exportReturns: () => '{"type":"any"}', invoke${kind}: async (requestId, a) => JSON.stringify(await (${body})(requestId, a))${more} })`;
    const mod = (path, source, environment = "node") => ({ path, source, environment });
    const app = (changedModules, more = {}) => ({ definition: null, dependencies: [], schema: null, changedModules, unchangedModuleHashes: [], udfServerVersion: "1.52.0", ...more });
    const start = (modules, more = {}) => go("/api/deploy2/start_push", { ...key, dryRun: false, functions: "convex/", appDefinition: app(modules), componentDefinitions: [], nodeDependencies: [], ...more });
    const finish = (s, more = {}) => go("/api/deploy2/finish_push", { ...key, startPush: s.body, dryRun: false, ...more });
    const tidy = (v) => (Array.isArray(v) ? v.map(tidy) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => !["schemaChange", "indexDiff"].includes(k)).map(([k, x]) => [k, /^(environmentVariables|importPhaseRngSeed|importPhaseUnixTimestamp|sha256|storageKey|unzippedSizeBytes|zippedSizeBytes|hash|schemaIds|externalPackageId|externalDepsId)$/.test(k) && x !== null ? (typeof x === "object" ? Object.keys(x) : `<${k}>`) : tidy(x)])) : typeof v === "string" ? v.replace(/\/\S*\/modules\//g, "<modules>/") : v);
    const raw = `export const a = ${fn("Action", "() => 1")};`;
    await t.try("one module", async () => { const s = await start([mod("nodeRaw.js", raw)]); return [tidy(s), tidy(await finish(s)), await run(t, "nodeRaw:a")]; });
    await t.try("with a source map", async () => { const s = await start([{ ...mod("nodeRaw.js", raw), sourceMap: "not a map" }]); return tidy(s); });
    // Positions of functions, found in what esbuild makes of them.
    const built = async (contents, more) => { const { outputFiles } = await esbuild.build({ stdin: { contents, loader: "ts", sourcefile: "nodeRaw.ts" }, bundle: true, format: "esm", platform: "node", sourcemap: true, write: false, outfile: "nodeRaw.js", ...more }); const [map, js] = [".map", ".js"].map((x) => outputFiles.find((f) => f.path.endsWith(x)).text); return { ...mod("nodeRaw.js", js), sourceMap: map }; };
    const text = `const wrap = (f: any) => ${fn("Action", "f")};\n\nexport const first = wrap(() => 1);\nconst inner = wrap(() => {\n  return 2;\n});\nexport { inner as renamed };\nexport default wrap(() => 3);\nexport const { a, b } = { a: wrap(() => 4), b: wrap(() => 5) };\nlet $ = wrap(() => 7);\nexport { $ as dollar };\n`;
    for (const [label, more] of [["readable", {}], ["minified", { minify: true }], ["short names", { minifyIdentifiers: true }]]) await t.try(`positions, ${label}`, async () => { const m = await built(text, more); const s = await start([m]); return s.body.analysis?.[""].functions ?? tidy(s); });
    await t.try("positions without a map", async () => { const { sourceMap: _, ...m } = await built(text); return (await start([m])).body.analysis?.[""].functions; });
    const modules = {
      "missing package": 'import "no-such-package"; export const a = 1;',
      "missing module": 'import "./nope.js"; export const a = 1;',
      "syntax error": "export const = 5;",
      "no action": `export const q = ${fn("Query", "() => 1")};`,
      "bad arguments": `export const a = ${fn("Action", "() => 1", ", exportArgs: () => '{bad'")};`,
      "arguments of no type": `export const a = ${fn("Action", "() => 1", ', exportArgs: () => \'{"type":"nope"}\'')};`,
      "bad returns": `export const a = ${fn("Action", "() => 1", ", exportReturns: () => '{bad'")};`,
      "arguments that throw": `export const a = ${fn("Action", "() => 1", ', exportArgs: () => { throw new Error("no args"); }')};`,
      "no visibility": `export const a = Object.assign(() => 1, { isAction: true, invokeAction: async () => "1" });`,
      "both visibilities": `export const a = ${fn("Action", "() => 1", ", isInternal: true")};`,
      "exports null": "export const a = null, b = undefined;",
      "a getter that throws": 'export const a = new Proxy(() => {}, { get() { throw new Error("trap"); }, has() { return true; } });',
      "bad name": `const a = ${fn("Action", "() => 1")}; export { a as "with space" };`,
      "common JS": "module.exports = 5;",
    };
    for (const [label, source] of Object.entries(modules)) await t.try(label, async () => tidy(await start([mod("nodeRaw.js", source)])));
    for (const p of ["schema.js", "http.js", "crons.js", "auth.config.js", "convex.config.js", "no-dash.js", "deep/er.js"]) await t.try(`path ${p}`, async () => tidy(await start([mod(p, raw)])));
    await t.try("two at once", async () => tidy(await start([mod("nodeRaw.js", "throw new Error('node');"), mod("iso.js", "throw new Error('isolate');", "isolate")])));
    await t.try("the same path twice", async () => tidy(await start([mod("nodeRaw.js", raw), mod("nodeRaw.js", raw, "isolate")])));
    for (const more of [{ nodeVersion: "24" }, { nodeVersion: "18" }, { nodeVersion: "x" }, { nodeVersion: 22 }, { nodeVersion: null }, { nodeDefaultMemoryMb: 512 }, { nodeDefaultMemoryMb: 2048 }, { nodeDefaultMemoryMb: 100 }, { nodeDefaultMemoryMb: -1 }, { nodeDefaultMemoryMb: "x" }, { nodeDependencies: [{ name: "xtend", version: "4.0.2" }] }, { nodeDependencies: [{ name: "xtend" }] }, { nodeDependencies: [5] }]) await t.try(`push with ${JSON.stringify(more)}`, async () => { const r = await start([mod("nodeRaw.js", raw)], more); if (r.body.message) r.body.message = r.body.message.replace(/column \d+/, "column N"); return tidy(r); });
    await t.try("packages that do not exist", async () => { const r = await start([mod("nodeRaw.js", raw)], { nodeDependencies: [{ name: "xtend", version: "999.0.0" }] }); return { status: r.status, code: r.body.code, message: r.body.message?.split("\n").filter((l) => /^(Loading|Command|npm error (code|notarget No))/.test(l)) }; });
    await t.try("packages without modules", async () => tidy(await start([mod("iso.js", `export const a = ${fn("Action", "() => 1")};`, "isolate")], { nodeDependencies: [{ name: "xtend", version: "4.0.2" }], nodeVersion: "22" })));
    await t.try("in a component", async () => tidy(await start([mod("iso.js", "export const x = 1;", "isolate")], { appDefinition: app([], { definition: mod("convex.config.js", 'export default { export: () => \'{"name":"app","definitionType":{"type":"app"},"childComponents":[{"name":"c","path":"c","args":null}],"httpMounts":{},"exports":{"type":"branch","branch":[]}}\' };', "isolate"), dependencies: ["c"] }), componentDefinitions: [{ definitionPath: "c", definition: mod("convex.config.js", 'export default { export: () => \'{"name":"c","definitionType":{"type":"childComponent","name":"c","args":[]},"childComponents":[],"httpMounts":{},"exports":{"type":"branch","branch":[]}}\' };', "isolate"), dependencies: [], schema: null, functions: [mod("nodeRaw.js", raw)], udfServerVersion: "1.52.0" }] })));
    // What runs is checked, whatever the convex package would have done.
    const odd = { number: "5", undefined: "undefined", object: "({})", throws: '(() => { throw new Error("raw"); })()' };
    await t.try("odd answers", async () => { const s = await start([mod("nodeRaw.js", Object.entries(odd).map(([k, x]) => `export const ${k}_ = Object.assign((x) => x, { isAction: true, isPublic: true, invokeAction: async () => ${x} });`).join("\n") + '\nexport const bad = Object.assign((x) => x, { isAction: true, isPublic: true, invokeAction: async () => "{bad" });')]); return [tidy(s).body.code ?? s.status, (await finish(s)).status]; });
    for (const k of [...Object.keys(odd).map((k) => `${k}_`), "bad"]) await t.try(`odd ${k}`, () => run(t, `nodeRaw:${k}`));
    await t.try("the old way", async () => { const prepared = await go("/api/prepare_schema", { ...key, schemaPath: undefined, bundle: undefined }); const r = await go("/api/push_config", { ...key, config: { functions: "convex/" }, modules: [mod("nodeRaw.js", raw)], udfServerVersion: "1.52.0", nodeVersion: "24" }); return [prepared.status, tidy(r)]; });
    await t.try("the old way ran", () => run(t, "nodeRaw:a"));
    await t.cli("restore the app", ["deploy", "--typecheck", "disable", "--codegen", "disable", "-y"]);
  },
};

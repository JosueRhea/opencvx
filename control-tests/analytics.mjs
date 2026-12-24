// Analytics: SQL over a copy of a deployment's data. The answers must be what the app itself sees, whatever happens to the data,
// the schema and the process that holds the copy; and nobody gets at anything else.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { another, app, command, convex, direct, ok, on, pid, run, sql, until, work } from "./rig.mjs";

const schema = (more = "", tables = "") => `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({
  companies: defineTable({ name: v.string(), email: v.string(), size: v.union(v.literal("small"), v.literal("large"), v.null())${more} }),
  invoices: defineTable({ company: v.id("companies"), amount: v.number(), units: v.int64(), paid: v.boolean(), photo: v.optional(v.bytes()), lines: v.array(v.object({ n: v.int64(), text: v.string() })), note: v.optional(v.union(v.string(), v.number())) }).index("by_company", ["company"]),
  empty: defineTable({ never: v.optional(v.string()) }),${tables}
});
`;
const code = `import { action, mutation, query } from "./_generated/server";
import { components } from "./_generated/api";
import { v } from "convex/values";
declare const Convex: { asyncSyscall(op: string, args: string): Promise<string> };
export const all = query({ args: { table: v.string() }, handler: (ctx, { table }) => (ctx.db as any).query(table).collect() });
export const seed = mutation({ args: { from: v.number(), n: v.number() }, handler: async (ctx, { from, n }) => {
  for (let i = from; i < from + n; i++) {
    const company = await ctx.db.insert("companies", { name: \`Company \${i} "\\u{1F600}\\n\`, email: \`c\${i}@example.com\`, size: i % 3 ? "small" : i % 2 ? "large" : null });
    for (let j = 0; j < 5; j++) await ctx.db.insert("invoices", { company, amount: i + j / 4, units: BigInt(i) * 10000000000000000n + 1n, paid: j % 2 === 0, ...(j ? {} : { photo: new Uint8Array([i % 256, 0, 255]).buffer }), lines: [{ n: BigInt(j), text: "x".repeat(j) }], ...(j === 3 ? { note: "words" } : j === 4 ? { note: 5 } : {}) });
  }
} });
// Changes and deletes at random, but the same for the same seed.
export const stir = mutation({ args: { seed: v.number() }, handler: async (ctx, { seed }) => {
  let x = seed; const next = (n: number) => (x = (x * 1103515245 + 12345) % 2147483648) % n;
  const all = await ctx.db.query("invoices").take(400);
  for (let i = 0; i < 20; i++) {
    const d = all[next(all.length)], now = await ctx.db.get(d._id);
    if (!now) continue;
    if (next(3) === 0) await ctx.db.delete(d._id); else await ctx.db.patch(d._id, { amount: next(1000) / 8, paid: !now.paid, note: next(2) ? undefined : "again" });
    if (next(2)) await ctx.db.insert("invoices", { company: d.company, amount: next(100), units: -5n, paid: false, lines: [] });
  }
} });
export const wide = mutation({ args: { fields: v.any() }, handler: async (ctx, { fields }) => { await (ctx.db as any).insert("loose", fields); } });
export const inPart = mutation({ args: {}, handler: (ctx) => ctx.runMutation(components.part.lib.add, {}) });
export const report = action({ args: { sql: v.string(), parameters: v.any() }, handler: async (_ctx, args) => JSON.parse(await Convex.asyncSyscall("1.0/actions/analyticsQuery", JSON.stringify(args))) });
`;

await run(async () => {
  const dir = app("shop"), key = command("deployment", "create", "shop"), other = command("deployment", "create", "other");
  const api = on("shop", key), env = { CONVEX_SELF_HOSTED_URL: `http://shop.localhost:${new URL(direct).port}`, CONVEX_SELF_HOSTED_ADMIN_KEY: key };
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, "convex", name)), { recursive: true }); fs.writeFileSync(path.join(dir, "convex", name), text); };
  const push = async () => { const r = await convex(dir, ["deploy", "--typecheck", "disable"], { env }); ok("the app is pushed", r.code === 0, r.text); };
  fs.rmSync(path.join(dir, "convex/hello.ts"));
  write("schema.ts", schema()); write("shop.ts", code);
  write("convex.config.ts", `import { defineApp } from "convex/server"; import part from "./part/convex.config"; const app = defineApp(); app.use(part); export default app;\n`);
  write("part/convex.config.ts", `import { defineComponent } from "convex/server"; export default defineComponent("part");\n`);
  write("part/lib.ts", `import { mutation } from "./_generated/server"; export const add = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("things" as any, { size: 7 }); } });\n`);
  await push();
  const call = async (kind, fn, args = {}) => { const r = await api("POST", `/api/${kind}`, { path: `shop:${fn}`, args, format: "convex_encoded_json" }); if (r.json?.status !== "success") throw new Error(`${fn}: ${JSON.stringify(r)}`); return r.json.value; };
  const query = (text, parameters, more = {}, as = api) => as("POST", "/api/v1/analytics/query", { sql: text, parameters, ...more });
  const rows = async (text, parameters) => { const r = await query(text, parameters); return r.json?.rows ?? r; };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // ---- Off and on
  const off = await query("SELECT 1");
  ok("nobody has analytics unless somebody switches them on", off.status === 400 && off.json.code === "AnalyticsNotEnabled", off);
  const quiet = await api("POST", "/api/action", { path: "shop:report", args: { sql: "SELECT 1", parameters: {} }, format: "json" });
  ok("and ctx.analytics says what it always has", /S3 export/.test(JSON.stringify(quiet.json)), quiet);
  ok("without them there is no copy", !fs.existsSync(path.join(work, "analytics")));
  ok("strangers cannot switch them on", (await on("shop", other)("PUT", "/api/v1/analytics", { enabled: true })).status === 401);
  await call("mutation", "seed", { from: 0, n: 40 });
  const now = await api("PUT", "/api/v1/analytics", { enabled: true, hidden: ["companies.email"] });
  ok("they are switched on", now.json?.enabled === true && same(now.json.hidden, ["companies.email"]), now);

  // ---- The same data
  const jsonOf = (v) => v && typeof v === "object" ? "$integer" in v ? whole(Buffer.from(v.$integer, "base64").readBigInt64LE()) : "$bytes" in v ? v.$bytes : Array.isArray(v) ? v.map(jsonOf) : Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1).map(([k, x]) => [k, jsonOf(x)])) : v;
  const whole = (n) => n > 9007199254740991n || n < -9007199254740991n ? `${n}` : Number(n);
  const equal = async (what, table, without = []) => {
    const want = (await call("query", "all", { table })).map((d) => jsonOf(Object.fromEntries(Object.entries(d).filter(([k]) => !without.includes(k))))).sort((a, b) => a._id < b._id ? -1 : 1);
    let got;
    const yes = await until(async () => {
      const r = await query(`FROM ${table} ORDER BY _id`);
      got = r.json?.rows ? r.json.rows.map((x) => jsonOf(Object.fromEntries(x.map((v, i) => [r.json.columns[i].name, v]).filter(([, v]) => v !== null)))) : r;
      return same(got, want.map((d) => Object.fromEntries(Object.entries(d).filter(([, v]) => v !== null))));
    }, Boolean);
    ok(`${what}: ${want.length} documents of ${table}`, yes, { got: got.length ?? got, want: want.length, first: Array.isArray(got) ? [got, want].map((x) => x.find((d, i) => !same(d, [want, got][x === got ? 0 : 1][i]))) : got });
  };
  await equal("a new copy has the data as it is", "companies", ["email"]);
  await equal("a new copy has the data as it is", "invoices");
  const types = await rows("SELECT column_name || ' ' || data_type FROM information_schema.columns WHERE table_name = 'invoices' ORDER BY 1");
  ok("columns have the types of the schema", same(types.flat(), ["_creationTime DOUBLE", "_id VARCHAR", "amount DOUBLE", "company VARCHAR", "lines JSON", "note JSON", "paid BOOLEAN", "photo BLOB", "units BIGINT"]), types);
  ok("a table without documents is there", same(await rows("SELECT count(*), count(never) FROM empty"), [[0, 0]]));
  const report = await query("SELECT c.name, count(*) AS invoices, sum(i.amount) AS total, max(ms_to_timestamp(i._creationTime)) AS last FROM invoices i JOIN companies c ON c._id = i.company WHERE i.amount >= :least AND c.size = :size GROUP BY ALL ORDER BY total DESC, 1 LIMIT :most", { least: 2.5, size: "small", most: 3 });
  ok("a report joins, counts and sums", report.json?.rows?.length === 3 && report.json.rows[0][1] === 5 && report.json.rows[0][2] === 38 * 5 + 2.5 && /^\d{4}-.*Z$/.test(report.json.rows[0][3]) && report.json.columns[2].name === "total", report);
  ok("an answer says of when it is", Math.abs(Date.now() - report.json.asOf) < 70000 && report.json.stats.elapsedMs >= 0, report.json);
  ok("the JSON inside of columns can be used", same(await rows(`SELECT sum(len(l.text)) FROM (SELECT unnest(from_json(lines, '[{"n":"BIGINT","text":"VARCHAR"}]')) AS l FROM invoices)`), [[400]]));
  ok("a list can be a parameter", same(await rows(`SELECT count(*) FROM companies WHERE size IN (SELECT unnest(from_json(:sizes, '["VARCHAR"]')))`, { sizes: ["large"] }), [[7]]), await rows("SELECT count(*) FROM companies WHERE size = 'large'"));

  // ---- Changes
  for (let i = 1; i <= 15; i++) await call("mutation", "stir", { seed: i * 7919 });
  await equal("what has changed is there soon", "invoices");
  if (process.platform === "linux") {
    const status = fs.readFileSync(`/proc/${execFileSync("pgrep", ["-P", `${pid}`, "-f", "opencvx-analytics"]).toString().trim()}/status`, "utf8");
    ok("its process may do nothing but its work", /^Seccomp:\s+2$/m.test(status) && /^NoNewPrivs:\s+1$/m.test(status) && (process.getuid() !== 0 || /^Uid:\s+2300000\d+\s/m.test(status)), status);
  }
  const children = (of = pid) => { try { return execFileSync("pgrep", ["-P", `${of}`, "-f", "opencvx-analytics"]).toString().trim().split("\n").map(Number); } catch { return []; } };
  for (let i = 0; i < 3; i++) {
    await call("mutation", "stir", { seed: 104729 + i });
    for (const p of children()) process.kill(p, "SIGKILL");
    await call("mutation", "stir", { seed: 224737 + i });
  }
  await equal("also when its process is killed", "invoices");
  ok("no query changed the data", (await call("query", "all", { table: "companies" })).length === 40);

  // ---- In an action
  const done = await call("action", "report", { sql: "SELECT count(*) AS n FROM companies WHERE size = :size", parameters: { size: "small" } });
  ok("an action can ask", same(done.rows, [[26]]) && done.columns[0].name === "n" && done.stats.bytesScanned === null, done);
  const bad = await api("POST", "/api/action", { path: "shop:report", args: { sql: "SELECT nothing FROM companies", parameters: {} }, format: "json" });
  ok("and hears what is wrong", bad.json?.status === "error" && /nothing/.test(bad.json.errorMessage), bad);

  // ---- The schema changes
  write("schema.ts", schema(", plan: v.optional(v.string())", ` loose: defineTable(v.any()),`));
  await push();
  for (const fields of [{ a: 1, b: "x", A: true }, { a: "one", c: { d: [1, { $integer: "BQAAAAAAAAA=" }] } }, { a: null, b: "y" }]) await call("mutation", "wide", { fields });
  await equal("a new column", "companies", ["email"]);
  const early = await until(() => rows("SELECT count(plan) FROM companies"), (r) => r.length === 1);
  ok("is there before it is used", same(early, [[0]]), early);
  const loose = await until(() => rows("SELECT a, b, c, _convex_rescued->>'a', _convex_rescued->>'A' FROM loose ORDER BY _creationTime"), (r) => r.length === 3);
  // Of two names that differ only by case the one that came first has the column, and the other is still there.
  ok("documents without a schema have columns too", same(loose, [[true, "x", null, "1", null], [null, null, { d: [1, 5] }, "one", null], [null, "y", null, null, null]]) || same(loose, [[1, "x", null, null, "true"], ["one", null, { d: [1, 5] }, null, null], [null, "y", null, null, null]]), loose);
  await call("mutation", "inPart");
  const part = await until(() => rows(`SELECT size FROM part.things`), (r) => r.length === 1);
  ok("components have a schema of their own", same(part, [[7]]), part);
  write("schema.ts", schema("", " loose: defineTable({ a: v.optional(v.any()), b: v.optional(v.string()), c: v.optional(v.any()), A: v.optional(v.boolean()) }),"));
  await push();
  const plan = await until(() => query("SELECT plan FROM companies"), (r) => r.status === 400);
  ok("a column goes with its field", plan.json?.code === "InvalidAnalyticsQuery" && /plan/.test(plan.json.message), plan);
  fs.writeFileSync(path.join(dir, "new.jsonl"), Array.from({ length: 30 }, (_, i) => JSON.stringify({ name: `New ${i}`, email: "e", size: null })).join("\n"));
  const imported = await convex(dir, ["import", "--replace", "-y", "--table", "companies", "new.jsonl"], { env });
  ok("an import replaces a table", imported.code === 0, imported.text);
  await equal("the copy has the new one", "companies", ["email"]);

  // ---- What is hidden
  for (const text of ["SELECT email FROM companies", "SELECT * FROM companies WHERE email = 'e'"]) { const r = await query(text); ok(`hidden: ${text}`, r.status === 400 && /email/.test(r.json.message), r); }
  const files = (slot = "0") => fs.readdirSync(path.join(work, "analytics", slot)).filter((n) => n !== "lock");
  const before = files();
  ok("what is hidden can be more", same((await api("PUT", "/api/v1/analytics", { enabled: true, hidden: ["invoices", "companies.email"] })).json?.hidden, ["companies.email", "invoices"]));
  const gone = await query("SELECT count(*) FROM invoices");
  ok("a hidden table is not there from then on", gone.status === 400 && /invoices/.test(gone.json.message), gone);
  await api("PUT", "/api/v1/analytics", { enabled: true, hidden: ["companies.email"] });
  await equal("and is there again when it is not hidden", "invoices");
  ok("one deployment has one copy or two", before.length === 1 && files().length <= 2, [before, files()]);

  // ---- Keys
  const made = await api("POST", "/api/v1/analytics/keys", { name: "reports" });
  ok("a key for analytics", made.json?.key?.startsWith("shop|analytics.") && made.json.name === "reports", made);
  const reader = on("shop", made.json.key);
  ok("opens analytics", same((await query("SELECT 42 AS n", undefined, {}, reader)).json?.rows, [[42]]));
  for (const [method, where, body] of [["GET", "/api/v1/analytics"], ["PUT", "/api/v1/analytics", { enabled: false }], ["GET", "/api/v1/analytics/keys"], ["POST", "/api/v1/analytics/keys", { name: "x" }], ["GET", "/api/check_admin_key"], ["GET", "/api/export/zip/x"], ["POST", "/api/function", { path: "shop:all", args: { table: "companies" }, format: "json" }], ["GET", "/api/v1/backups"], ["POST", "/api/update_environment_variables", { changes: [] }]]) {
    const r = await reader(method, where, body);
    ok(`and not ${method} ${where}`, r.status === 401 || r.status === 403, r);
  }
  const theirs = await query("SELECT 1", undefined, {}, on("other", made.json.key.replace("shop|", "other|")));
  ok("nor another deployment", theirs.status === 401, theirs);
  const list = await api("GET", "/api/v1/analytics/keys");
  ok("the list does not say what the key is", list.json?.keys?.length === 1 && list.json.keys[0].lastUsedTime > 0 && !JSON.stringify(list.json).includes(made.json.key.slice(20)), list);
  ok("a key can be taken back", (await api("DELETE", `/api/v1/analytics/keys/${made.json.id}`)).status === 200 && (await query("SELECT 1", undefined, {}, reader)).status === 401);
  ok("and only once", (await api("DELETE", `/api/v1/analytics/keys/${made.json.id}`)).status === 404);

  // ---- Another deployment
  const them = on("other", other);
  await them("PUT", "/api/v1/analytics", { enabled: true });
  const seen = await query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema <> '_opencvx'", undefined, {}, them);
  ok("sees nothing of this one", seen.status === 200 && seen.json.rows.length === 0, seen);

  // ---- SQL from strangers
  const secret = path.join(work, "secret.csv");
  fs.writeFileSync(secret, "a,b\n1,geheim\n");
  const others = fs.readdirSync(path.join(work, "analytics/0")).filter((n) => n !== "lock").map((n) => path.join(work, "analytics/0", n, "data/copy.db"));
  await Promise.all(["INSERT INTO companies (_id) VALUES ('x')", "DELETE FROM companies", "DROP TABLE companies", "WITH x AS (DELETE FROM companies RETURNING *) FROM x", "UPDATE _opencvx.state SET through = 0", "SELECT 1; SELECT 2", "SELECT 1; DROP TABLE companies", "CREATE TABLE x (a INT)", "CREATE MACRO f() AS 1",
    `FROM read_csv('${secret}')`, `FROM '${secret}'`, `SELECT * FROM read_text('${secret}')`, `FROM read_blob('/etc/passwd')`, `FROM glob('/*')`, `COPY companies TO '${secret}.out'`, `COPY (SELECT 1) TO '/dev/fd/3'`, `EXPORT DATABASE '${work}/out'`, "INSTALL httpfs", "LOAD httpfs", `LOAD '${secret}'`, "SET enable_external_access = true", "SET memory_limit = '100GB'", "RESET lock_configuration", "PRAGMA enable_profiling", "CHECKPOINT", "FROM read_parquet('http://127.0.0.1:1/x')", "SELECT getenv('HOME')", "BEGIN", "", ...others.flatMap((f) => [`ATTACH '${f}' AS x`, `FROM read_duckdb('${f}')`])].map(async (text) => {
    const r = await query(text);
    ok(`refused: ${text.replaceAll(work, "")}`, r.status === 400 && r.json?.code === "InvalidAnalyticsQuery" && !JSON.stringify(r.json).includes("geheim"), r);
  }));
  ok("nothing was written", !fs.existsSync(`${secret}.out`) && !fs.existsSync(path.join(work, "out")) && same(await rows("SELECT count(*) FROM companies"), [[30]]));
  const long = "SELECT count(*) FROM range(10000000) a, range(10000000) b WHERE (a.range * b.range) % 7 = 1";
  const start = Date.now(), late = await query(long, undefined, { timeoutMs: 1000 });
  ok("a query ends when its time is over", late.status === 400 && late.json.code === "AnalyticsQueryTimedOut" && Date.now() - start < 3000, late);
  const large = await query("SELECT repeat('x', 1000) FROM range(100000)");
  ok("an answer has a limit", large.status === 400 && /8 MiB/.test(large.json.message), large);
  ok("a query that is too long is refused", (await query(`SELECT 1 -- ${"x".repeat(70000)}`)).status === 400);
  ok("parameters have to be an object", (await query("SELECT 1", [1])).status === 400);
  const crowd = await Promise.all(Array.from({ length: 300 }, (_, i) => query(`SELECT ${i} FROM range(1000000) a, range(200) b WHERE a.range * b.range = -1`, undefined, { timeoutMs: 3000 })));
  const count = (code) => crowd.filter((r) => r.json?.code === code || (!code && r.status === 200)).length;
  ok("a crowd gets answers or hears that it is one", crowd.every((r) => [200, 400, 429].includes(r.status)) && count("AnalyticsTooBusy") >= 50, { answered: count(), busy: count("AnalyticsTooBusy"), late: count("AnalyticsQueryTimedOut") });
  const beside = Date.now();
  await call("query", "all", { table: "companies" });
  ok("the app goes on beside it", Date.now() - beside < 1000);
  ok("and so does analytics", same(await rows("SELECT 1"), [[1]]));

  // ---- A large table, which is copied in the order of the disk
  const [{ dep, body }] = await sql("SELECT dep, body FROM docs WHERE tbl = 1 AND body LIKE '%invoices%' ORDER BY ts DESC LIMIT 1");
  const tablet = JSON.parse(body).components[""].tables.companies.tablet, N = 120000;
  // As if they had been there for long: under the floor, which is 0 in a new deployment, with their number where the store keeps it.
  await api("PUT", "/api/v1/analytics", { enabled: false });
  await sql(`INSERT INTO docs SELECT ${dep}, ${tablet}, decode(md5(i::text), 'hex'), 2, '{"_creationTime":' || i || ',"_id":"' || md5(i::text) || '","email":"e","name":"n' || i % 7 || '","size":"small"}' FROM generate_series(1, ${N}) i`);
  await sql(`UPDATE docs SET body = (split_part(body, ' ', 1)::bigint + ${N}) || ' ' || (split_part(body, ' ', 2)::bigint + ${N * 90}) WHERE dep = ${dep} AND tbl = 4 AND id = decode(lpad(to_hex(${tablet}), 8, '0') || repeat('0', 24), 'hex')`);
  await sql(`INSERT INTO docs VALUES (${dep}, 2, decode(repeat('0', 32), 'hex'), 0, '3') ON CONFLICT (dep, tbl, id, ts) DO UPDATE SET body = greatest(docs.body::bigint, 3)::text`);
  await sql("ANALYZE docs");
  await api("PUT", "/api/v1/analytics", { enabled: true });
  const many = await query("SELECT count(*), sum(_creationTime) FILTER (WHERE length(_id) = 32 AND _creationTime <= 120000), count(DISTINCT name) FILTER (WHERE name LIKE 'n_') FROM companies", undefined, { timeoutMs: 60000 });
  ok("a large table has all of its documents", same(many.json?.rows, [[N + 30, N * (N + 1) / 2, 7]]), many);
  await call("mutation", "seed", { from: 500, n: 3 });
  const later = await until(() => rows("SELECT count(*) FROM companies"), (x) => same(x, [[N + 33]]));
  ok("and those that come later", same(later, [[N + 33]]), later);

  // ---- Two nodes on one machine
  const second = await another(), there = on("shop", key, second.port);
  const two = await Promise.all([query("SELECT count(*) FROM companies"), query("SELECT count(*) FROM companies", undefined, { timeoutMs: 60000 }, there)]);
  ok("each node has a copy of its own", same(two.map((r) => r.json?.rows), [[[N + 33]], [[N + 33]]]) && files("1").length === 1, two);
  await call("mutation", "seed", { from: 600, n: 2 });
  const both = await until(async () => [await rows("SELECT count(*) FROM companies"), (await query("SELECT count(*) FROM companies", undefined, {}, there)).json?.rows], (x) => x.every((r) => same(r, [[N + 35]])));
  ok("and both follow", both.every((r) => same(r, [[N + 35]])), both);
  await them("PUT", "/api/v1/analytics", { enabled: false });
  await them("PUT", "/api/v1/analytics", { enabled: true });
  ok("a copy that only the second node has", (await query("SELECT 1", undefined, {}, on("other", other, second.port))).status === 200);
  const lone = files("1").find((n) => !n.startsWith(`${dep}-`));
  const engines = children(second.pid);
  await second.end("SIGKILL");
  const still = await until(() => engines.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } }), (x) => x.length === 0);
  ok("when a node is killed its processes end too", engines.length === 2 && still.length === 0, [engines, still]);
  await them("PUT", "/api/v1/analytics", { enabled: true });
  ok("not at once, because it may only be restarted", files("1").includes(lone));
  // Each node looks once a minute, and whenever settings change.
  fs.utimesSync(path.join(work, "analytics/1/lock"), 0, Date.now() / 1000 - 301);
  await them("PUT", "/api/v1/analytics", { enabled: true });
  const taken = await query("SELECT 1", undefined, {}, them);
  ok("and another node takes over the copy", taken.status === 200 && lone && files().includes(lone) && !files("1").includes(lone), [taken, lone, files(), files("1")]);

  // ---- The end
  ok("they are switched off", same((await api("PUT", "/api/v1/analytics", { enabled: false })).json, { enabled: false, hidden: [] }));
  ok("nobody can ask any more", (await query("SELECT 1")).json?.code === "AnalyticsNotEnabled");
  const left = await until(async () => { await them("PUT", "/api/v1/analytics", { enabled: true }); return files(); }, (f) => f.length === 1);
  ok("the copies are deleted", left.length === 1, left);
  command("deployment", "delete", "other");
  ok("a deleted deployment leaves nothing", same(await sql("SELECT (SELECT count(*)::int FROM analytics) + (SELECT count(*)::int FROM analytics_keys) AS n"), [{ n: 0 }]), await sql("TABLE analytics"));
});

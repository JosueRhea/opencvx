// node lib/schema-check.mjs POSTGRES_URL: applies sql/schema.sql to a throwaway database and
// checks the plans of the two hot queries.
import fs from "node:fs";
import pg from "pg";
const url = new URL(process.argv[2]);
const admin = new pg.Client({ connectionString: url.href });
await admin.connect();
const name = `opencvx_check_${process.pid}`;
await admin.query(`CREATE DATABASE ${name}`);
url.pathname = "/" + name;
const db = new pg.Client({ connectionString: url.href });
let bad = 0;
const scan = (dir, limit) => `SELECT s.key, d.body FROM (SELECT * FROM (SELECT DISTINCT ON (key) key, ts, tbl, id FROM idx WHERE dep=2 AND ix=16 AND key>='\\x00000010' AND key<'\\x00000800' AND ts<=3 ORDER BY key ${dir}, ts DESC) v WHERE id IS NOT NULL LIMIT ${limit}) s, LATERAL (SELECT body FROM docs WHERE dep=2 AND tbl=s.tbl AND id=s.id AND ts<=3 ORDER BY ts DESC LIMIT 1) d ORDER BY s.key ${dir}`;
try {
  await db.connect();
  await db.query(fs.readFileSync(new URL("../../sql/schema.sql", import.meta.url), "utf8"));
  await db.query(`INSERT INTO idx SELECT d, 16, int4send(k), t, 1, int4send(k) FROM generate_series(1,5) d, generate_series(1,4000) k, generate_series(1,5) t`);
  await db.query(`INSERT INTO docs SELECT d, 1, int4send(k), t, '{}' FROM generate_series(1,5) d, generate_series(1,4000) k, generate_series(1,5) t`);
  await db.query("INSERT INTO jobs SELECT 1, int4send(k), k FROM generate_series(1,20000) k");
  await db.query("ANALYZE");
  for (const [label, sql] of [
    // The limit sits inside, before the join, so a page costs its own size and not the range's.
    ["snapshot page", scan("ASC", 100)],
    ["snapshot page, descending", scan("DESC", 100)],
    ["due jobs", `SELECT dep, id FROM jobs WHERE greatest(due, lease_until) <= 50 ORDER BY greatest(due, lease_until) LIMIT 20 FOR UPDATE SKIP LOCKED`],
  ]) {
    const plan = (await db.query("EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) " + sql)).rows.map((r) => r["QUERY PLAN"]);
    // Three versions per key are visible here, so 100 rows need about 300 entries, never the range's 6096.
    const read = Math.max(...plan.map((l) => +(l.match(/ on (?:idx|jobs) \(actual rows=([\d.]+)/)?.[1] ?? 0)));
    const ok = !plan.some((l) => /Seq Scan/.test(l)) && read <= 400;
    bad += !ok;
    console.log(`${ok ? "ok" : "BAD"}  ${label}: ${read} index entries read, ${plan.at(-1)}` + (ok ? "" : "\n" + plan.join("\n")));
  }
} finally {
  await db.end();
  await admin.query(`DROP DATABASE ${name}`);
  await admin.end();
}
process.exit(bad ? 1 : 0);

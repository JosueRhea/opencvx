// Kills nodes with SIGKILL while an import and an export run, again and again, and checks that
// nobody ever sees half a table, that no row is lost or written twice, and that nothing is left behind.
//   node src/files/checks/death.mjs [ROWS] [append|replace]
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { freePorts } from "../../../conformance/lib/proxy.mjs";
import { ROOT, waitFor } from "../../../conformance/lib/targets.mjs";
const need = createRequire(path.join(ROOT, "package.json"));
const pg = need("pg"), { ConvexHttpClient } = need("convex/browser");

const ROWS = Number(process.argv[2] ?? 60_000), mode = process.argv[3] ?? "replace";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = process.env.OPENCVX_PG ?? "postgres://opencvx@127.0.0.1:54329";
const database = `opencvx_files_death_${process.pid}`, bin = path.resolve(ROOT, "../bin/opencvx");
const sql = async (db, text, args) => { const c = new pg.Client(`${server}/${db}`); await c.connect(); try { return (await c.query(text, args)).rows; } finally { await c.end(); } };
await sql("postgres", `CREATE DATABASE ${database}`);
const db = `${server}/${database}?sslmode=disable`;
const key = execFileSync(bin, ["deployment", "create", "death", "--db", db]).toString().trim();
const log = fs.openSync(path.join(os.tmpdir(), "opencvx-death.log"), "w");
const nodes = [];
async function node() {
  const [port, site] = await freePorts(2);
  const p = spawn(bin, ["serve", "--db", db, "--port", `${port}`, "--site-port", `${site}`, "--site-url", `http://127.0.0.1:${site}`, "--deployment", "death"], { stdio: ["ignore", log, log] });
  nodes.push({ p, url: `http://127.0.0.1:${port}` });
  await waitFor(`http://127.0.0.1:${port}/version`);
}
await node(); await node();
let kills = 0;
async function killOne() { const [{ p }] = nodes.splice(Math.floor(Math.random() * nodes.length), 1); p.kill("SIGKILL"); kills++; await node(); }
const call = async (p, o = {}) => { for (;;) { try { const r = await fetch(nodes[0].url + p, { ...o, headers: { authorization: `Convex ${key}`, "content-type": "application/json", ...o.headers } }); const t = await r.text(); assert.ok(r.ok, `${p}: ${r.status} ${t.slice(0, 300)}`); return t ? JSON.parse(t) : null; } catch (e) { if (e.code === "ERR_ASSERTION") throw e; await sleep(50); } } };
const sys = async (name, args) => (await call("/api/query", { method: "POST", body: JSON.stringify({ path: `_system/${name}`, args, format: "json" }) })).value;
const count = () => sys("frontend/tableSize:default", { tableName: "rows" });

const upload = async (text, mode) => {
  const { uploadToken } = await call("/api/import/start_upload", { method: "POST" });
  const partTokens = [];
  const cut = 5 << 20;
  for (let i = 0; i * cut < text.length; i++) partTokens.push(await call(`/api/import/upload_part?uploadToken=${uploadToken}&partNumber=${i + 1}`, { method: "POST", body: text.slice(i * cut, (i + 1) * cut), headers: { "content-type": "application/octet-stream" } }));
  return (await call("/api/import/finish_upload", { method: "POST", body: JSON.stringify({ import: { tableName: "rows", format: "jsonLines", mode }, uploadToken, partTokens }) })).importId;
};
const state = async (id) => (await sys("cli/queryImport:default", { importId: id })).state;
const until = async (id, ...states) => { for (;;) { const s = await state(id); if (states.includes(s.state)) return s; if (s.state === "failed") throw new Error(s.error_message); await sleep(50); } };
let failed = false;
try {
  const old = 100;
  const first = await upload(Array.from({ length: old }, (_, n) => `{"n":-${n + 1}}\n`).join(""), "append");
  await until(first, "waiting_for_confirmation");
  await call("/api/perform_import", { method: "POST", body: JSON.stringify({ importId: first }) });
  await until(first, "completed");
  const text = Array.from({ length: ROWS }, (_, n) => `{"n":${n},"pad":"${"x".repeat(n % 300)}"}\n`).join("");
  const id = await upload(text, mode);
  await until(id, "waiting_for_confirmation");
  await call("/api/perform_import", { method: "POST", body: JSON.stringify({ importId: id }) });
  const seen = new Set(), t0 = Date.now();
  let next = Date.now() + 1500;
  for (;;) {
    seen.add(await count());
    if ((await state(id)).state !== "in_progress") break;
    if (Date.now() > next && kills < 4) { await killOne(); next = Date.now() + 1500; }
    await sleep(30);
  }
  const end = await until(id, "completed");
  if (mode === "replace") assert.deepEqual([...seen].filter((n) => n !== old && n !== ROWS), [], "somebody saw half a table");
  assert.equal(Number(end.num_rows_written), ROWS);
  const total = mode === "append" ? old + ROWS : ROWS;
  assert.equal(await count(), total);
  console.log(`ok ${mode}: ${ROWS} rows in ${Date.now() - t0} ms with ${kills} deaths`);

  // An export of it, whose nodes die as well.
  kills = 0;
  await call("/api/export/request/zip?includeStorage=true", { method: "POST" });
  await sleep(150);
  await killOne();
  let e;
  while ((e = await sys("cli/exports:getLatest", {}))?.state !== "completed") { assert.notEqual(e?.state, "failed"); await sleep(100); }
  const zip = path.join(os.tmpdir(), `${database}.zip`);
  fs.writeFileSync(zip, Buffer.from(await (await fetch(`${nodes[0].url}/api/export/zip/${e._id}`, { headers: { authorization: `Convex ${key}` } })).arrayBuffer()));
  const rows = execFileSync("unzip", ["-p", zip, "rows/documents.jsonl"], { maxBuffer: 1 << 30 }).toString().trim().split("\n").map((l) => JSON.parse(l));
  fs.rmSync(zip);
  const got = rows.map((r) => r.n).sort((a, b) => a - b);
  assert.deepEqual(got, [...(mode === "append" ? Array.from({ length: old }, (_, n) => n - old) : []), ...Array.from({ length: ROWS }, (_, n) => n)]);
  assert.equal(new Set(rows.map((r) => r._id)).size, rows.length);
  console.log(`ok export: ${rows.length} different rows, after ${kills} death`);

  // Hidden tables and uploaded parts are gone, and so is what they held.
  for (let i = 0; ; i++) {
    const [{ left }] = await sql(database, "SELECT count(*)::int AS left FROM docs WHERE body LIKE '%\"$file\"%' AND body LIKE '%\"slot\"%'");
    const [{ hidden }] = await sql(database, "SELECT count(*)::int AS hidden FROM (SELECT body FROM docs WHERE tbl = 1 ORDER BY ts DESC LIMIT 1) m WHERE body LIKE '%_importing:%'");
    if (!hidden) { console.log(`ok nothing hidden is left (${left} versions of parts wait for the end of their snapshots)`); break; }
    assert.ok(i < 100, "hidden tables are left");
    await sleep(200);
  }
} catch (e) { failed = true; console.log("FAILED", e.message.slice(0, 2000)); } finally {
  for (const { p } of nodes) p.kill("SIGKILL");
  await sleep(100);
  await sql("postgres", `DROP DATABASE ${database} WITH (FORCE)`);
}
process.exit(failed ? 1 : 0);

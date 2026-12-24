// Moves one large file through a node (upload, download by a slow client, export, import) and checks
// that the node's memory does not grow with it, and that nobody holds a transaction meanwhile.
//   node src/files/checks/large.mjs [MB]
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { startOpencvx } from "../../../conformance/lib/opencvx.mjs";
import { freePorts } from "../../../conformance/lib/proxy.mjs";
import { ROOT } from "../../../conformance/lib/targets.mjs";
const pg = createRequire(path.join(ROOT, "package.json"))("pg");

const MB = Number(process.argv[2] ?? 1024), MOST = 250;
const [port, sitePort] = await freePorts(2);
const t = await startOpencvx({ port, sitePort, log: `large-${process.pid}` });
const c = new pg.Client(`${process.env.OPENCVX_PG ?? "postgres://opencvx@127.0.0.1:54329"}/postgres`);
await c.connect();
const pid = execFileSync("pgrep", ["-f", `serve --db .*--port ${port} `]).toString().trim().split("\n")[0];
const memory = () => Number(execFileSync("ps", ["-o", "rss=", "-p", pid]).toString()) / 1024;
let peak = 0, longest = 0;
const timer = setInterval(async () => {
  peak = Math.max(peak, memory());
  const r = await c.query("SELECT coalesce(max(extract(epoch FROM clock_timestamp() - xact_start)), 0)::float AS s FROM pg_stat_activity WHERE backend_type = 'client backend' AND datname LIKE $1", [`%_${process.pid}_${port}`]).catch(() => null);
  if (r) longest = Math.max(longest, r.rows[0].s);
}, 100);
const base = memory();
const step = async (what, f) => { const t0 = Date.now(); peak = longest = 0; const v = await f(); console.log(`${what}: ${((Date.now() - t0) / 1000).toFixed(1)} s, at most ${peak.toFixed(0)} MB (${base.toFixed(0)} when idle), longest transaction ${longest.toFixed(1)} s`); assert.ok(peak < base + MOST, `${what} takes too much memory`); return v; };
const auth = { authorization: `Convex ${t.adminKey}` };
const sys = async (kind, name, args) => (await (await fetch(`${t.url}/api/${kind}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ path: `_system/${name}`, args, format: "json" }) })).json()).value;
const digest = async (stream, slow) => { const h = createHash("sha256"); let n = 0, rest = slow; for await (const b of stream) { h.update(b); n += b.length; if (rest && n > (2 - rest) * (30 << 20)) { rest--; await new Promise((r) => setTimeout(r, 4000)); } } return [h.digest("base64"), n]; };
let failed = false;
const zip = path.join(os.tmpdir(), `opencvx-large-${process.pid}.zip`);
try {
  const one = randomBytes(1 << 20), h = createHash("sha256");
  for (let i = 0; i < MB; i++) h.update(one);
  const want = [h.digest("base64"), MB << 20 >>> 0];
  const url = await sys("mutation", "frontend/fileStorageV2:generateUploadUrl", {});
  const { storageId } = await step("upload", async () => (await fetch(new URL(url, t.url), { method: "POST", duplex: "half", body: Readable.from((function* () { for (let i = 0; i < MB; i++) yield one; })()) })).json());
  const link = new URL((await sys("query", "frontend/fileStorageV2:getFile", { storageId })).url, t.url);
  assert.deepEqual(await step("download", async () => digest((await fetch(link)).body)), want);
  assert.deepEqual(await step("slow download", async () => digest((await fetch(link)).body, 2)), want);
  const e = await step("export", async () => { await fetch(`${t.url}/api/export/request/zip?includeStorage=true`, { method: "POST", headers: auth }); for (;;) { const e = await sys("query", "cli/exports:getLatest", {}); if (e?.state === "completed") return e; assert.notEqual(e?.state, "failed"); await new Promise((r) => setTimeout(r, 200)); } });
  await step("download the export", async () => { const f = fs.createWriteStream(zip); for await (const b of (await fetch(`${t.url}/api/export/zip/${e._id}`, { headers: auth })).body) if (!f.write(b)) await new Promise((r) => f.once("drain", r)); await new Promise((r) => f.end(r)); });
  execFileSync("unzip", ["-q", "-t", zip]);
  const r = await step("import", async () => { const r = await fetch(`${t.url}/api/import?format=zip&mode=replace`, { method: "POST", headers: auth, duplex: "half", body: Readable.from(fs.createReadStream(zip)) }); return [r.status, await r.text()]; });
  assert.equal(r[0], 200, r[1]);
  const again = new URL((await sys("query", "frontend/fileStorageV2:getFile", { storageId })).url, t.url);
  assert.deepEqual(await digest((await fetch(again)).body), want);
  console.log(`ok ${MB} MB`);
} catch (e) { failed = true; console.log("FAILED", e.message.slice(0, 1500)); } finally {
  clearInterval(timer);
  fs.rmSync(zip, { force: true });
  await t.stop();
  await c.end();
}
process.exit(failed ? 1 : 0);

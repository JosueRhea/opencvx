// Moves a whole deployment between the reference and opencvx, both ways, with the official CLI, and
// checks that nothing changed on the way: documents, IDs, times, files, and what indexes find.
//   node src/files/checks/cross.mjs [--s3] [--flaky]      with --s3, opencvx keeps contents in a stand-in for S3
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startOpencvx } from "../../../conformance/lib/opencvx.mjs";
import { freePorts } from "../../../conformance/lib/proxy.mjs";
import { ROOT, startOracle } from "../../../conformance/lib/targets.mjs";
import { startS3 } from "./s3.mjs";
const { ConvexHttpClient } = createRequire(path.join(ROOT, "package.json"))("convex/browser");

const flag = (n) => process.argv.includes(`--${n}`);
const s3 = flag("s3") ? await startS3({ flaky: flag("flaky") ? 7 : 0 }) : null;
if (s3) Object.assign(process.env, s3.env);
const sha = (b) => createHash("sha256").update(b).digest("base64");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opencvx-cross-"));
const app = path.join(tmp, "app");
fs.cpSync(path.join(ROOT, "apps/main"), app, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.endsWith(".env.local") });
fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(app, "node_modules"));

fs.rmSync(path.join(app, "convex/crons.ts")); // they write into the tables that are compared

const same = (a, b, what) => { if (a === b) return; let i = 0; while (a?.[i] !== undefined && a[i] === b?.[i]) i++; throw new Error(`${what} at ${i}: ${b?.slice(Math.max(0, i - 60), i + 100)}\n   became ${a?.slice(Math.max(0, i - 60), i + 100)}`); };
const cli = (t, ...args) => new Promise((resolve, reject) => {
  const p = spawn(path.join(ROOT, "node_modules/.bin/convex"), args, { cwd: app, env: { ...process.env, CONVEX_SELF_HOSTED_URL: t.url, CONVEX_SELF_HOSTED_ADMIN_KEY: t.adminKey, NO_COLOR: "1", CI: "1", CONVEX_DEPLOYMENT: "" } });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  p.on("close", (code) => (code ? reject(new Error(`${t.name}: convex ${args[0]} failed: ${out.slice(-1500)}`)) : resolve(out)));
});
const TABLES = ["filesAny", "filesRows", "filesRefs", "counters", "anything"];
const exact = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x instanceof ArrayBuffer ? `bytes:${Buffer.from(x).toString("hex")}` : Object.is(x, -0) ? "-0" : typeof x === "number" && !Number.isFinite(x) ? `${x}` : x));

async function fill(t) {
  const c = new ConvexHttpClient(t.url, { logger: false });
  const upload = async (body, type) => { const url = (await c.mutation("files:m", { steps: [["generateUploadUrl"]] }))[0]; return (await (await fetch(url, { method: "POST", body, headers: type ? { "content-type": type } : {} })).json()).storageId; };
  const files = [await upload("hello", "text/plain; charset=utf-8"), await upload(""), await upload(randomBytes(12_345_678), "image/png")];
  await c.mutation("files:insert", { table: "filesAny", docs: [
    { k: 1n, min: -(2n ** 63n), max: 2n ** 63n - 1n }, { k: new Uint8Array([0, 255, 7]).buffer, empty: new ArrayBuffer(0) }, { k: NaN, a: Infinity, b: -Infinity, c: -0, d: 5e-324, e: 0.1, f: 1e21 },
    { k: null, deep: [[{ x: [1n, { y: null }] }], "\u0000\u001f\"\\/é漢🎉"], "with space": 1, "": 0 }, { k: "x".repeat(300_000) }, { k: true }, {},
  ] });
  const refs = await c.mutation("files:insert", { table: "filesRefs", docs: [{ label: "one" }, { label: "two" }] });
  await c.mutation("files:insert", { table: "filesRows", docs: [{ name: "a", ref: refs[1], file: files[0] }, { name: "b", value: 2, file: files[2] }] });
  for (let i = 0; i < 6; i++) await c.mutation("files:insert", { table: "counters", docs: Array.from({ length: 500 }, (_, n) => ({ name: `n${i * 500 + n}`, value: n })) });
}

async function look(t) {
  const c = new ConvexHttpClient(t.url, { logger: false });
  const out = {};
  for (const n of TABLES) out[n] = exact((await c.query("files:tables", { names: [n] }))[n]);
  const files = (await c.query("files:q", { steps: [["list"]] }))[0];
  out.files = exact(files);
  for (const f of files) {
    const [url] = await c.query("files:q", { steps: [["getUrl", f._id]] });
    const r = await fetch(url), body = Buffer.from(await r.arrayBuffer());
    assert.equal(sha(body), f.sha256, `${t.name}: a file is damaged`);
    out[`content ${f._id}`] = `${r.status} ${r.headers.get("content-type")} ${body.length}`;
  }
  out.indexed = exact([await c.query("files:byKey", { table: "counters", index: "by_name", field: "name", value: "n2718" }), await c.query("files:byKey", { table: "filesAny", index: "by_k", field: "k", value: null }), await c.query("files:byKey", { table: "filesRows", index: "by_name", field: "name", value: "b" })]);
  return out;
}

async function unpacked(zip) {
  const dir = fs.mkdtempSync(path.join(tmp, "zip-"));
  execFileSync("unzip", ["-q", "-t", zip]);
  execFileSync("unzip", ["-q", zip, "-d", dir]);
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const p = path.join(e.parentPath, e.name); return [path.relative(dir, p), fs.readFileSync(p)]; }));
}
const sorted = (b) => b.toString().split("\n").sort().join("\n");

const started = [];
const deploy = async (start) => { const [port, sitePort] = await freePorts(2); const t = await start({ port, sitePort, log: `cross-${process.pid}-${port}` }); started.push(t); await cli(t, "deploy", "--typecheck", "disable", "-y"); return t; };
let failed = false;
try {
  for (const [from, to] of [[startOracle, startOpencvx], [startOpencvx, startOracle], [startOpencvx, startOpencvx]]) {
    const [a, b] = await Promise.all([deploy(from), deploy(to)]);
    const label = `${a.name} -> ${b.name}`;
    await fill(a);
    fs.writeFileSync(path.join(tmp, "notes.jsonl"), '{"text":"in a component"}\n{"text":"and another"}\n');
    await cli(a, "import", "--table", "notes", "--component", "crossed", "-y", path.join(tmp, "notes.jsonl"));
    // What was there before must be gone.
    await new ConvexHttpClient(b.url, { logger: false }).mutation("files:insert", { table: "filesAny", docs: [{ k: "old" }] });
    const zips = ["1", "2"].map((n) => path.join(tmp, `${a.name}-${b.name}-${n}.zip`));
    await cli(a, "export", "--include-file-storage", "--path", zips[0]);
    await cli(b, "import", "--replace-all", "-y", zips[0]);
    const [x, y] = [await look(a), await look(b)];
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) same(y[k], x[k], `${label}: ${k}`);
    await cli(b, "export", "--include-file-storage", "--path", zips[1]);
    const [p, q] = [await unpacked(zips[0]), await unpacked(zips[1])];
    assert.deepEqual(Object.keys(q).sort(), Object.keys(p).sort(), `${label}: the names in the second export`);
    for (const k of Object.keys(p)) same(k.endsWith(".jsonl") ? sorted(q[k]) : sha(q[k]), k.endsWith(".jsonl") ? sorted(p[k]) : sha(p[k]), `${label}: ${k}`);
    assert.match(q["_components/crossed/notes/documents.jsonl"]?.toString() ?? "", /in a component/);
    // New documents get IDs of the same table, and the imported ones can be changed.
    const c = new ConvexHttpClient(b.url, { logger: false });
    await c.mutation("files:insert", { table: "filesRows", docs: [{ name: "new", ref: JSON.parse(y.filesRefs)[0]._id }] });
    await c.mutation("files:clear", { names: ["filesRows"] });
    assert.equal((await c.query("files:tables", { names: ["filesRows"] })).filesRows.length, 0);
    console.log(`ok ${label}: ${Object.keys(p).length} entries, ${JSON.parse(x.counters).length} counters, ${JSON.parse(x.files).length} files`);
  }
  if (s3) {
    // A file with a wrong digest is refused, and its bytes go at once.
    const { url } = started.at(-1), before = new Set(s3.objects.keys());
    const c = new ConvexHttpClient(url, { logger: false });
    for (const size of [10, 20 << 20]) {
      const [to] = await c.mutation("files:m", { steps: [["generateUploadUrl"]] });
      const r = await fetch(to, { method: "POST", body: Buffer.alloc(size, 1), headers: { digest: `sha-256=${sha("other")}` } });
      assert.equal((await r.json()).code, "Sha256Mismatch");
    }
    for (let i = 0; [...s3.objects.keys()].some((k) => !before.has(k)); i++) { assert.ok(i < 100, "refused files stay in the bucket"); await new Promise((r) => setTimeout(r, 200)); }
    assert.ok(s3.counts.DELETE >= 2);
    assert.equal(s3.uploads.size, 0);
    assert.ok(s3.objects.size > 0 && s3.counts["POST upload"] > 0, "nothing went to S3 in parts");
    assert.deepEqual(s3.refused.filter((r) => !/NoSuchUpload|NoSuchKey/.test(r)), []);
    console.log("ok s3:", s3.objects.size, "objects,", JSON.stringify(s3.counts), s3.refused.length, "refused");
  }
} catch (e) {
  failed = true;
  console.log("FAILED", e.message.slice(0, 3000));
} finally {
  for (const t of started) await t.stop();
  s3?.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

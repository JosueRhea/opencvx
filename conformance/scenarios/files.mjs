// Files: `ctx.storage`, upload and download URLs, imports, exports, and what is left of backups
// without a cloud. Everything a wire client or the CLI can observe.
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";
import { ConvexHttpClient } from "convex/browser";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = JSON.stringify;
const sha = (b, as = "base64") => createHash("sha256").update(b).digest(as);
const NONE_FILE = "kg27rxfv99gzp01wmph0gvt92d6hnvy6";
const UUID = "00000000-0000-4000-8000-000000000000";
const ID = /\b[0-9a-hjkmnp-tv-z]{31,37}\b/g;
const mask = (s) => s.replace(ID, "<id>").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "<uuid>").slice(0, 170);

// Requests as an administrator, answered as `{status, body}`.
const admin = (t) => async (method, url, body, { key = t.target.adminKey, headers = {} } = {}) => {
  const raw = typeof body === "string" || body instanceof Uint8Array || body instanceof FormData;
  const r = await t.fetch(url, { method, headers: { ...(key ? { authorization: `Convex ${key}` } : {}), ...(raw || body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined || raw ? body : J(body) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
};
const system = (t) => async (path, args = {}, kind = "query") => (await admin(t)("POST", `/api/${kind}`, { path, args, format: "json" })).body;
// Runs steps in one function and records each result under its own label.
const steps = async (t, label, kind, list) => {
  const out = await t.http[kind === "q" ? "query" : kind === "m" ? "mutation" : "action"](`files:${kind}`, { steps: list }).catch((e) => ({ failed: e.message.replace(/\[Request ID: \w+\] /, "") }));
  if (!Array.isArray(out)) return t.rec(label, out);
  list.forEach((s, i) => t.rec(`${label}: ${i} ${mask(t.show(s))}`, typeof out[i] === "string" ? out[i].replace(/token=.+/, "token=<token>") : out[i]));
  return out;
};
const shown = ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "digest", "content-disposition", "etag", "last-modified", "vary", "access-control-allow-origin", "transfer-encoding"];
const heads = (r) => Object.fromEntries(shown.map((k) => [k, r.headers.get(k)]).filter(([, v]) => v !== null));
// URLs name the server itself; the recording proxy has to see the request.
const via = (t, url) => url.replace(t.target.directUrl, t.target.url);
const upload = async (t, body, headers = {}) => (await (await fetch(via(t, await t.http.mutation("more:uploadUrl", {})), { method: "POST", body, headers })).json()).storageId;

// Requests fetch would not send: the headers are sent as they are.
const rawRequest = (url, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request(url, { method, headers }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d));
    res.on("end", () => resolve({ status: res.statusCode, headers: Object.fromEntries(shown.map((k) => [k, res.headers[k]]).filter(([, v]) => v !== undefined)), body: Buffer.concat(parts).toString("latin1") }));
  });
  req.on("error", reject);
  req.end(body);
});

// ---- ZIP files, written and read by hand so that broken ones can be made too -----------------
function zip(entries, { comment = "" } = {}) {
  const parts = [], central = [];
  let at = 0;
  for (const [name, content, o = {}] of entries) {
    const n = Buffer.from(name), data = Buffer.from(content);
    const packed = o.store ? data : zlib.deflateRawSync(data);
    const crc = o.crc ?? zlib.crc32(data);
    const fields = (local) => {
      const b = Buffer.alloc(local ? 26 : 42);
      let p = 0;
      const u16 = (v) => (p = b.writeUInt16LE(v & 0xffff, p)), u32 = (v) => (p = b.writeUInt32LE(v >>> 0, p));
      if (!local) u16(20);
      u16(20); u16(o.flags ?? 0x800); u16(o.method ?? (o.store ? 0 : 8)); u16(0); u16(0x21); u32(crc); u32(packed.length); u32(o.size ?? data.length); u16(n.length); u16(0);
      if (!local) { u16(0); u16(0); u16(0); u32(0); u32(o.offset ?? at); }
      return b;
    };
    central.push(Buffer.from("PK\x01\x02", "latin1"), fields(false), n);
    const local = [Buffer.from("PK\x03\x04", "latin1"), fields(true), n, packed];
    for (const x of local) { parts.push(x); at += x.length; }
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22 + comment.length);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16); end.writeUInt16LE(comment.length, 20);
  end.write(comment, 22);
  return Buffer.concat([...parts, dir, end]);
}
// Sizes and places that do not fit 32 bits, or that were unknown at first, are in an extra field.
export function unzip(b) {
  const out = {};
  const end = b.lastIndexOf("PK\x05\x06", undefined, "latin1");
  let p = b.readUInt32LE(end + 16), left = b.readUInt16LE(end + 10);
  const wide = b.lastIndexOf("PK\x06\x06", undefined, "latin1");
  if (wide >= 0 && (p === 0xffffffff || left === 0xffff)) (p = Number(b.readBigUInt64LE(wide + 48))), (left = Number(b.readBigUInt64LE(wide + 32)));
  for (; left > 0; left--) {
    const nameLen = b.readUInt16LE(p + 28), extra = b.readUInt16LE(p + 30), comment = b.readUInt16LE(p + 32);
    const sizes = [b.readUInt32LE(p + 24), b.readUInt32LE(p + 20), b.readUInt32LE(p + 42)];
    for (let x = p + 46 + nameLen; x < p + 46 + nameLen + extra; x += 4 + b.readUInt16LE(x + 2))
      if (b.readUInt16LE(x) === 1) for (let i = 0, y = x + 4; i < 3; i++) if (sizes[i] === 0xffffffff) (sizes[i] = Number(b.readBigUInt64LE(y))), (y += 8);
    const [size, packedSize, at] = sizes, method = b.readUInt16LE(p + 10), name = b.toString("utf8", p + 46, p + 46 + nameLen);
    const from = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28);
    const packed = b.subarray(from, from + packedSize), data = method === 0 ? packed : zlib.inflateRawSync(packed);
    if (data.length !== size || zlib.crc32(data) !== b.readUInt32LE(p + 16)) throw new Error(`${name}: wrong size or checksum`);
    out[name] = { method, mode: (b.readUInt32LE(p + 38) >>> 16).toString(8), data };
    p += 46 + nameLen + extra + comment;
  }
  return out;
}
const lines = (rows) => rows.map((r) => (typeof r === "string" ? r : J(r)) + "\n").join("");

// ---- Imports ---------------------------------------------------------------------------------
const quick = (t) => (query, body, o) => admin(t)("POST", `/api/import?${new URLSearchParams(query)}`, body, o);
async function chunked(t, args, chunks) {
  const go = admin(t);
  const { uploadToken } = (await go("POST", "/api/import/start_upload")).body;
  const partTokens = [];
  for (const [i, c] of chunks.entries()) partTokens.push((await go("POST", `/api/import/upload_part?uploadToken=${encodeURIComponent(uploadToken)}&partNumber=${i + 1}`, c)).body);
  return go("POST", "/api/import/finish_upload", { import: args, uploadToken, partTokens });
}
const importDoc = (t, importId) => system(t)("_system/cli/queryImport:default", { importId });
// Waits for a state in which nothing moves by itself.
async function settled(t, importId, states = ["waiting_for_confirmation", "completed", "failed"], patience = 15000) {
  for (const end = Date.now() + patience; Date.now() < end; await sleep(25)) {
    const d = (await importDoc(t, importId)).value;
    if (states.includes(d?.state?.state)) return d;
    if (patience < 15000 && Date.now() + 50 > end) return { ...d, stuck: true };
  }
  throw new Error(`import ${importId} did not settle`);
}
// Tokens, keys and tablets are private to a backend; their presence is not.
const tidyImport = (d) => d && { ...d, ...(d.fq_object_key ? { fq_object_key: "<key>" } : {}), state: { ...d.state, ...(d.state.timestamp ? { timestamp: "<ts>" } : {}), ...(d.state.upload_token ? { upload_token: "<token>" } : {}) }, checkpoints: d.checkpoints?.map((c) => ({ ...c, tablet_id: c.tablet_id ? "<tablet>" : c.tablet_id })) };
// The whole conversation, answered as the states at which it stopped.
// The reference tries for ever what its own code cannot read; `patience` is how long to watch that.
async function imported(t, args, body, confirm = true, patience) {
  const f = await chunked(t, args, [body]);
  if (f.status !== 200) return f;
  const waiting = await settled(t, f.body.importId, undefined, patience);
  if (waiting.stuck) return { stuck: tidyImport(waiting), canceled: await admin(t)("POST", "/api/cancel_import", { importId: f.body.importId }) };
  if (waiting.state.state !== "waiting_for_confirmation" || !confirm) return { waiting: tidyImport(waiting), id: f.body.importId };
  const performed = await admin(t)("POST", "/api/perform_import", { importId: f.body.importId });
  const done = await settled(t, f.body.importId, ["completed", "failed"], patience);
  if (done.stuck) return { waiting: tidyImport(waiting), stuck: tidyImport(done), canceled: await admin(t)("POST", "/api/cancel_import", { importId: f.body.importId }) };
  return { waiting: tidyImport(waiting), performed, done: tidyImport(done) };
}
const tables = (t, ...names) => t.http.query("files:tables", { names });

// ---- Exports ---------------------------------------------------------------------------------
const latestExport = async (t) => (await system(t)("_system/cli/exports:getLatest")).value;
async function exported(t, includeStorage = false) {
  let r;
  // One of an earlier scenario may still be at work.
  for (let i = 0; i < 100; i++) {
    r = await admin(t)("POST", `/api/export/request/zip?includeStorage=${includeStorage}`);
    if (r.body?.code !== "ExportInProgress") break;
    await new Promise((ok) => setTimeout(ok, 200));
  }
  if (r.status !== 200) throw new Error(`export: ${r.status} ${J(r.body)}`);
  for (let i = 0; i < 400; i++) {
    const e = await latestExport(t);
    if (["completed", "failed", "canceled"].includes(e?.state)) return e;
    await sleep(25);
  }
  throw new Error("export did not finish");
}
const download = async (t, id, key = t.target.adminKey) => Buffer.from(await (await t.fetch(`/api/export/zip/${id}`, { headers: { authorization: `Convex ${key}` } })).arrayBuffer());
const tidyExport = (e) => e && { ...e, ...Object.fromEntries(["start_ts", "complete_ts", "canceled_ts", "expiration_ts", "zip_object_key", "size", "failed_ts"].filter((k) => k in e).map((k) => [k, e[k] === null ? null : `<${k}>`])) };
const entryNames = (z) => Object.keys(z).map((n) => n.replace(ID, "<id>")).sort();
// Exports are in the order of random IDs.
const inOrder = (z, name) => docsOf(z, name)?.map((d, i) => [d._creationTime, z[name].data.toString().split("\n")[i]]).sort((a, b) => a[0] - b[0]).map(([, l]) => l.replaceAll(/("_creationTime"|"id"|"internalId"):[^,}]+/g, "$1:0"));
const docsOf = (z, name) => z[name]?.data.toString().split("\n").filter(Boolean).map((l) => JSON.parse(l));

export const scenarios = {
  async filesUpload(t) {
    const link = via(t, await t.http.mutation("more:uploadUrl", {}));
    const other = via(t, await t.http.action("files:a", { steps: [["generateUploadUrl"]] }).then((x) => x[0]));
    t.rec("two links differ", link !== other);
    const post = async (label, url, init = {}) => { const r = await rawRequest(url, { method: "POST", ...init }); let body = r.body; try { body = JSON.parse(body); } catch {} t.rec(label, { ...r, headers: undefined, body }); return body?.storageId; };
    const meta = (id) => id && t.try("stored as", () => t.http.query("files:q", { steps: [["getMetadata", id]] }).then((x) => ({ ...x[0], storageId: "<uuid>" })));
    for (const [label, init] of [
      ["plain", { body: "abc", headers: { "content-type": "text/plain" } }], ["no type", { body: "abc" }], ["empty", { body: "" }], ["empty with type", { body: "", headers: { "content-type": "image/png" } }],
      ["parameters", { body: "x", headers: { "content-type": 'text/plain; charset="UTF-8";  a=b' } }], ["odd case", { body: "x", headers: { "content-type": "TEXT/Plain" } }], ["bad type", { body: "x", headers: { "content-type": "nonsense" } }], ["empty type", { body: "x", headers: { "content-type": "" } }], ["star type", { body: "x", headers: { "content-type": "*/*" } }],
      ["right digest", { body: "abc", headers: { digest: `sha-256=${sha("abc")}` } }], ["wrong digest", { body: "abc", headers: { digest: `sha-256=${sha("abd")}` } }], ["hex digest", { body: "abc", headers: { digest: `sha-256=${sha("abc", "hex")}` } }], ["other digest", { body: "abc", headers: { digest: "md5=abc" } }], ["short digest", { body: "abc", headers: { digest: "sha-256=abcd" } }], ["empty digest", { body: "abc", headers: { digest: "" } }], ["upper digest", { body: "abc", headers: { digest: `SHA-256=${sha("abc")}` } }], ["two digests", { body: "abc", headers: { digest: `sha-256=${sha("abc")},md5=x` } }],
      ["chunked", { body: "abc".repeat(1000), headers: { "transfer-encoding": "chunked", "content-type": "a/b" } }],
    ]) await meta(await post(label, link, init));
    const base = link.replace(/\?.*/, "");
    for (const [label, q] of [["no query", ""], ["no token", "?x=1"], ["empty token", "?token="], ["garbage", "?token=zz"], ["cut short", `?${link.split("?")[1].slice(0, -4)}`], ["changed", `?${link.split("?")[1].slice(0, -4)}0000`], ["bad token and bad type", "?token=zz"]]) await post(label, base + q, { body: "abc", headers: label.endsWith("type") ? { "content-type": "nonsense" } : {} });
    for (const method of ["GET", "PUT", "DELETE", "HEAD"]) await t.try(`${method} upload`, async () => { const r = await fetch(link, { method }); return [r.status, await r.text(), r.headers.get("allow")]; });
    await t.try("preflight", async () => { const r = await rawRequest(link, { method: "OPTIONS", headers: { origin: "http://a.b", "access-control-request-method": "POST", "access-control-request-headers": "content-type,digest" } }); return { status: r.status, cors: r.headers }; });
    await t.try("from another origin", async () => { const r = await fetch(link, { method: "POST", body: "abc", headers: { origin: "http://a.b" } }); await r.text(); return { status: r.status, cors: r.headers.get("access-control-allow-origin"), expose: r.headers.get("access-control-expose-headers") }; });
    await t.try("two megabytes", async () => { const b = Buffer.alloc(2_500_000, "0123456789"); const id = await upload(t, b); const r = await fetch(via(t, await t.http.query("more:fileUrl", { id }))); const back = Buffer.from(await r.arrayBuffer()); return { size: back.length, same: back.equals(b), digest: r.headers.get("digest") === `sha-256=${sha(b)}` }; });
    await t.try("a used link works again", async () => typeof (await (await fetch(link, { method: "POST", body: "again" })).json()).storageId);
  },

  async filesServe(t) {
    const body = "0123456789abcdefghij";
    const id = await upload(t, body, { "content-type": "text/plain; charset=utf-8" });
    const link = via(t, await t.http.query("more:fileUrl", { id }));
    const get = (label, url, init) => t.try(label, () => rawRequest(url, init));
    await get("whole", link);
    await get("head", link, { method: "HEAD" });
    for (const range of ["bytes=0-0", "bytes=5-8", "bytes=5-", "bytes=-3", "bytes=-0", "bytes=-100", "bytes=0-19", "bytes=0-20", "bytes=0-1000", "bytes=19-", "bytes=20-", "bytes=20-30", "bytes=8-5", "bytes=0-1,3-4", "bytes=0-1, 30-40", "bytes=0-1,0-1", "bytes=", "bytes=-", "bytes=a-b", "bytes", "items=0-1", "bytes=0-1,x", "bytes 0-1", "bytes=99999999999999999999-", ""]) await get(`range "${range}"`, link, { headers: { range } });
    await get("head with range", link, { method: "HEAD", headers: { range: "bytes=1-2" } });
    await get("if-none-match", link, { headers: { "if-none-match": "*" } });
    await get("if-modified-since", link, { headers: { "if-modified-since": "Wed, 21 Oct 2099 07:28:00 GMT" } });
    await get("if-range", link, { headers: { "if-range": '"x"', range: "bytes=1-2" } });
    await get("from another origin", link, { headers: { origin: "http://a.b" } });
    await get("compressed", link, { headers: { "accept-encoding": "gzip, br" } });
    for (const method of ["POST", "PUT", "DELETE"]) await get(method, link, { method });
    const base = link.replace(/[^/]*$/, ""), uuid = link.slice(base.length);
    for (const x of ["nope", id, UUID, uuid.toUpperCase(), uuid.replaceAll("-", ""), `{${uuid}}`, "a%20b", "%ff", `${uuid}/`, `${uuid}/x`, ""]) await get(`path ${mask(x)}`, base + x);
    for (const q of ["?component=", "?component=nope", "?component=" + id, "?x=1", "?component=a&component=b"]) await get(`query ${mask(q)}`, link + q);
    const empty = await upload(t, "");
    const emptyLink = via(t, await t.http.query("more:fileUrl", { id: empty }));
    await get("empty", emptyLink);
    await get("empty head", emptyLink, { method: "HEAD" });
    for (const range of ["bytes=0-", "bytes=0-0", "bytes=-1"]) await get(`empty range ${range}`, emptyLink, { headers: { range } });
    await t.http.mutation("more:deleteFile", { id });
    await get("deleted", link);
    await get("deleted with range", link, { headers: { range: "bytes=1-2" } });
  },

  async filesFunctions(t) {
    const id = await upload(t, "in store", { "content-type": "text/plain" });
    const [{ storageId: uuid }] = await t.http.query("files:q", { steps: [["getMetadata", id]] });
    const row = (await t.http.mutation("files:insert", { table: "filesRefs", docs: [{ label: "x" }] }))[0];
    const ids = [id, uuid, UUID, NONE_FILE, row, "", "nope", 5, null];
    for (const kind of ["q", "m", "a"]) {
      await steps(t, `${kind} ids`, kind, ["getUrl", "getMetadata", "get"].flatMap((op) => ids.map((x) => [op, x])));
      await steps(t, `${kind} raw`, kind, ["1.0/storageGetUrl", "1.0/storageGetMetadata", "1.0/storageGet", "1.0/storageDelete", "1.0/storageStore", "1.0/storageGenerateUploadUrl"].flatMap((op) => (op.endsWith("UploadUrl") ? [{}] : [{}, { storageId: 5 }, { storageId: null }, ...(op.endsWith("Store") ? [{ blob: "YWJj" }, { blob: "!!" }, { blob: 5 }, { blob: "YWJj", contentType: "bad" }, { blob: "YWJj", contentType: "a/b", sha256: sha("abc") }, { blob: "YWJj", sha256: "zz" }, { blob: "YWJj", sha256: sha("x") }] : [])]).map((x) => ["sys", op, J(x)])));
    }
    for (const kind of ["m", "a"]) {
      await steps(t, `${kind} writes`, kind, [
        ["store", ["hé", "llo"], "text/x"], ["getText", 0], ["metaOf", 0], ["store", ["plain"], null], ["metaOf", 3], ["store", [], null], ["getText", 5], ["metaOf", 5], ["store", ["x"], "Bad Type"], ["store", ["x"], "TEXT/HTML; charset=utf-8"], ["metaOf", 9],
        ["store", ["abc"], "a/b", { sha256: sha("abc") }], ["store", ["abc"], "a/b", { sha256: sha("other") }], ["store", ["abc"], "a/b", { sha256: sha("abc", "hex") }], ["store", ["abc"], "a/b", { sha256: "" }],
        ["storeWrong", "text"], ["storeWrong", null], ["delOf", 0], ["getText", 0], ["metaOf", 0], ["delOf", 0], ["storeBig", 1_500_000], ["getText", 21], ["generateUploadUrl"],
        ...ids.slice(2).map((x) => ["delete", x]),
      ]);
    }
    await steps(t, "a failed mutation keeps nothing", "m", [["delete", id], ["store", ["lost"], null], ["throw"]]);
    await steps(t, "still there", "q", [["getMetadata", id]]);
    await steps(t, "by its other id", "m", [["delete", uuid], ["getMetadata", id]]);
    await t.try("documents", async () => (await t.http.query("files:q", { steps: [["list"]] }))[0].slice(-3));
    await steps(t, "reads are bounded", "m", [["storeBig", 9_000_000], ["storeBig", 9_000_000], ["storeBig", 9_000_000], ["storeBig", 9_000_000]]);
  },

  async filesHttp(t) {
    const site = t.target.siteUrl;
    const put = await fetch(site + "/files/store", { method: "POST", body: Buffer.from([0, 1, 2, 255, 254]), headers: { "content-type": "image/x" } });
    const r = await put.json();
    t.rec("store", { status: put.status, r });
    await t.try("serve", async () => { const x = await fetch(`${site}/files/serve?id=${r.id}`); return { status: x.status, headers: heads(x), body: Buffer.from(await x.arrayBuffer()).toString("hex") }; });
    await t.try("serve nothing", async () => { const x = await fetch(`${site}/files/serve?id=${NONE_FILE}`); return [x.status, await x.text()]; });
    await t.try("serve nonsense", async () => { const x = await fetch(`${site}/files/serve?id=zz`); return [x.status, await x.text()]; });
    await t.try("link", async () => { const link = await (await fetch(`${site}/files/link`, { method: "POST" })).text(); const x = await fetch(via(t, link), { method: "POST", body: "via link" }); return [link.replace(/=.*/, "=<token>"), x.status, Object.keys(await x.json())]; });
    await t.try("a large body", async () => { const b = Buffer.alloc(3_000_000, "0123456789"); const x = await (await fetch(site + "/files/store", { method: "POST", body: b })).json(); const back = Buffer.from(await (await fetch(`${site}/files/serve?id=${x.id}`)).arrayBuffer()); return [x.meta.size, x.meta.sha256 === sha(b, "hex"), back.equals(b)]; });
  },

  async filesDashboard(t) {
    const sys = system(t);
    const call = (label, name, args, kind = "query", clean = (x) => x) => t.try(label, async () => { const r = await sys(`_system/frontend/fileStorageV2:${name}`, args, kind); return "value" in r ? { ...r, value: clean(r.value) } : r; });
    for (;;) { // Other scenarios leave files behind.
      const { value } = await sys("_system/frontend/fileStorageV2:fileMetadata", { paginationOpts: { numItems: 50, cursor: null } });
      if (!value.page.length) break;
      await sys("_system/frontend/fileStorageV2:deleteFiles", { storageIds: value.page.map((f) => f._id) }, "mutation");
    }
    await call("none", "numFiles", {});
    await call("none listed", "fileMetadata", { paginationOpts: { numItems: 2, cursor: null } });
    const ids = [];
    for (const [i, type] of ["a/a", undefined, "c/c", "d/d"].entries()) { ids.push(await upload(t, "x".repeat(i), type ? { "content-type": type } : {})); await sleep(3); }
    await call("count", "numFiles", {});
    await call("count of a component", "numFiles", { componentId: null });
    await call("count of nonsense", "numFiles", { componentId: "nope" });
    for (const filters of [undefined, {}, { order: "asc" }, { order: "desc" }, { order: "up" }, { minCreationTime: 0 }, { maxCreationTime: 5 }, { minCreationTime: 0, maxCreationTime: 9e12, order: "asc" }]) await call(`list ${J(filters)}`, "fileMetadata", { paginationOpts: { numItems: 10, cursor: null }, ...(filters ? { filters } : {}) });
    const all = (await sys("_system/frontend/fileStorageV2:fileMetadata", { paginationOpts: { numItems: 10, cursor: null } })).value.page;
    await call("between", "fileMetadata", { paginationOpts: { numItems: 10, cursor: null }, filters: { minCreationTime: all[2]._creationTime, maxCreationTime: all[1]._creationTime } }, "query", (v) => v.page.map((f) => f.contentType));
    const one = (await sys("_system/frontend/fileStorageV2:fileMetadata", { paginationOpts: { numItems: 3, cursor: null } })).value;
    await call("next page", "fileMetadata", { paginationOpts: { numItems: 3, cursor: one.continueCursor } });
    await call("no page", "fileMetadata", {});
    for (const storageId of [ids[0], NONE_FILE, "nope", 5]) for (const [name, kind] of [["getFile", "query"], ["deleteFile", "mutation"]]) await call(`${name} ${mask(t.show(storageId))}`, name, { storageId }, kind);
    await call("get after delete", "getFile", { storageId: ids[0] });
    for (const [label, storageIds] of [["two", [ids[1], ids[2]]], ["none", []], ["gone", [ids[3], ids[1]]], ["wrong", ["nope"]]]) await call(`deleteFiles ${label}`, "deleteFiles", { storageIds }, "mutation");
    await call("a failed delete keeps all", "numFiles", {});
    await call("upload url", "generateUploadUrl", {}, "mutation", (u) => u.replace(/=.*/, "=<token>"));
    await call("can export", "canExportFileStorage", {});
    await t.try("canExportFileStorage", () => sys("_system/frontend/latestExport:canExportFileStorage"));
    await t.try("not without a key", async () => (await admin(t)("POST", "/api/query", { path: "_system/frontend/fileStorageV2:numFiles", args: {}, format: "json" }, { key: null })));
  },

  // Files, imports and exports of an app with components.
  async filesComponents(t) {
    const go = admin(t), sys = system(t);
    const deploy = ["deploy", "--typecheck", "disable", "-y"];
    fs.mkdirSync(t.tmp("convex/filesPart/deep"), { recursive: true });
    const files = {
      "convex.config.ts": 'import { defineApp } from "convex/server";\nimport part from "./filesPart/convex.config";\nconst app = defineApp();\napp.use(part, { name: "filesOne" });\napp.use(part, { name: "filesTwo" });\nexport default app;\n',
      "filesPart/convex.config.ts": 'import { defineComponent } from "convex/server";\nimport deep from "./deep/convex.config";\nconst c = defineComponent("filesPart");\nc.use(deep);\nexport default c;\n',
      "filesPart/deep/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("filesDeep");\n',
      "filesPart/schema.ts": 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ notes: defineTable({ text: v.string() }).index("by_text", ["text"]) });\n',
      "filesPart/lib.ts": `import { query, mutation, action } from "./_generated/server";
import { v } from "convex/values";
export const link = mutation({ args: {}, handler: (ctx) => ctx.storage.generateUploadUrl() });
export const store = action({ args: { text: v.string() }, handler: (ctx, { text }) => ctx.storage.store(new Blob([text], { type: "a/b" })) });
export const info = query({ args: { id: v.string() }, handler: async (ctx, { id }) => [await ctx.storage.getUrl(id as any), await ctx.storage.getMetadata(id as any), (await ctx.db.system.query("_storage").collect()).length] });
export const note = mutation({ args: { text: v.string() }, handler: (ctx, a) => ctx.db.insert("notes", a) });
export const notes = query({ args: {}, handler: (ctx) => ctx.db.query("notes").withIndex("by_text").collect() });
`,
      "filesPart/deep/lib.ts": 'import { query } from "./_generated/server";\nexport const all = query({ args: {}, handler: (ctx) => ctx.db.query("loose" as any).collect() });\n',
    };
    for (const [f, s] of Object.entries(files)) t.write(t.tmp(`convex/${f}`), s);
    await t.cli("mount", deploy);
    const call = async (path, args, componentPath) => (await go("POST", "/api/function", { path, args, format: "json", componentPath })).body.value;
    const link = await call("lib:link", {}, "filesOne");
    const { storageId } = await (await fetch(via(t, link), { method: "POST", body: "in one", headers: { "content-type": "t/t" } })).json();
    const plain = (x) => J(x).replace(/component=[^"]+/g, "component=<component>");
    const info = await call("lib:info", { id: storageId }, "filesOne");
    t.rec("in its component", JSON.parse(plain(info)));
    await t.try("elsewhere", async () => [await call("lib:info", { id: storageId }, "filesTwo"), (await t.http.query("files:q", { steps: [["getUrl", storageId], ["getMetadata", storageId]] }))]);
    await t.try("download", async () => { const r = await fetch(via(t, info[0])); return [r.status, await r.text()]; });
    await t.try("download from the app", async () => { const r = await fetch(via(t, info[0]).replace(/\?.*/, "")); return [r.status, await r.text()]; });
    await t.try("store in an action", async () => { const id = await call("lib:store", { text: "acted" }, "filesTwo"); return JSON.parse(plain(await call("lib:info", { id }, "filesTwo"))); });
    const ids = Object.fromEntries((await sys("_system/frontend/components:list")).value.map((c) => [c.path, c.id]));
    await t.try("dashboard counts", async () => [await sys("_system/frontend/fileStorageV2:numFiles", { componentId: ids.filesOne }), await sys("_system/frontend/fileStorageV2:numFiles", { componentId: ids["filesOne/filesDeep"] })]);
    await call("lib:note", { text: "first" }, "filesOne");
    const f = t.tmp("notes.jsonl");
    t.write(f, lines([{ text: "n1" }, { text: "n2" }]));
    await t.cli("cli import", ["import", "--table", "notes", "--append", "--component", "filesOne", f]);
    await t.cli("cli import into nothing", ["import", "--table", "notes", "--component", "filesNone", f]);
    await t.cli("cli import into a new table", ["import", "--table", "loose", "--component", "filesOne/filesDeep", f]);
    await t.cli("cli replace", ["import", "--table", "notes", "--replace", "--component", "filesTwo", "-y", f]);
    await t.try("notes", async () => [await call("lib:notes", {}, "filesOne"), await call("lib:notes", {}, "filesTwo"), await call("lib:all", {}, "filesOne/filesDeep")]);
    await t.try("schema holds", () => imported(t, { tableName: "notes", format: "jsonLines", mode: "append", componentPath: "filesOne" }, lines([{ text: 5 }])));
    const z = unzip(await download(t, (await exported(t, true))._id));
    const mine = Object.keys(z).filter((n) => n.startsWith("_components/"));
    t.rec("exported", mine.map((n) => n.replace(ID, "<id>")).sort());
    for (const n of mine.filter((n) => n.endsWith(".jsonl")).sort()) t.rec(n, n.endsWith("schema.jsonl") ? z[n].data.toString() : inOrder(z, n));
    await t.try("import the export", () => imported(t, { format: "zip", mode: "replace" }, zip(Object.entries(z).filter(([n]) => n.startsWith("_components/filesOne")).map(([n, e]) => [n, e.data]))));
    await t.try("after", async () => [await call("lib:notes", {}, "filesOne"), JSON.parse(plain(await call("lib:info", { id: storageId }, "filesOne"))), await call("lib:all", {}, "filesOne/filesDeep")]);
    await t.try("zip into a component", () => imported(t, { format: "zip", mode: "append", componentPath: "filesTwo" }, zip([["notes/documents.jsonl", lines([{ text: "zipped" }])]])));
    await t.try("zip with an unknown component", () => imported(t, { format: "zip", mode: "append" }, zip([["_components/filesNone/notes/documents.jsonl", lines([{ text: "zipped" }])]])));
    fs.rmSync(t.tmp("convex/convex.config.ts")); fs.rmSync(t.tmp("convex/filesPart"), { recursive: true });
    await t.cli("restore the app", ["deploy", "--typecheck", "disable", "-y"]);
    for (const p of ["filesOne/filesDeep", "filesTwo/filesDeep", "filesOne", "filesTwo"]) await go("POST", "/api/delete_component", { componentId: ids[p] });
  },

  // One request, one table: what every format accepts and how it complains.
  async filesImportFormats(t) {
    const put = quick(t);
    const into = async (label, query, body) => {
      await t.http.mutation("files:clear", { names: ["filesAny"] });
      await t.try(label, async () => ({ r: await put({ tableName: "filesAny", ...query }, body), rows: (await tables(t, "filesAny")).filesAny }));
    };
    const csv = { format: "csv" }, jl = { format: "jsonLines" }, ja = { format: "jsonArray" };
    for (const [label, body] of [
      ["simple", "a,b\n1,x\n2,y\n"], ["no last newline", "a,b\n1,x"], ["crlf", "a,b\r\n1,x\r\n"], ["numbers", "a\n1.5\n-3\n1e3\n007\nNaN\nInfinity\n-inf\n 5\n5 \n0x10\n1_000\n.5\n5.\n+7\n-0\n"], ["words", "a\ntrue\nnull\n\"\"\n\n\"x\"\n"], ["quotes", 'a,b\n"x,y","say ""hi"""\n"two\nlines",z\n'], ["spaces in header", " a , b \n1,2\n"], ["quoted header", '"a","b c"\n1,2\n'],
      ["empty", ""], ["only header", "a,b\n"], ["blank lines", "a,b\n\n1,2\n\n"], ["short row", "a,b\n1\n"], ["long row", "a,b\n1,2,3\n"], ["same header twice", "a,a\n1,2\n"], ["bad header", "$a,b\n1,2\n"], ["empty header", ",b\n1,2\n"], ["underscore header", "_a,b\n1,2\n"], ["bad id", "_id,b\nnope,2\n"], ["open quote", 'a\n"x\n'], ["not utf-8", Buffer.from([97, 10, 255, 254, 10])], ["bom", "\ufeffa\n1\n"], ["unicode", "a\nhé 漢字\n"], ["creation time", "_creationTime,b\n1700000000000,2\n"], ["bad creation time", "_creationTime,b\nx,2\n"],
    ]) await into(`csv ${label}`, csv, body);
    for (const [label, body] of [
      ["simple", '{"a":1}\n{"a":"x"}\n'], ["no last newline", '{"a":1}'], ["blank lines", '\n{"a":1}\n\n  \n{"a":2}\n'], ["crlf", '{"a":1}\r\n'], ["empty", ""], ["encoded", lines([{ i: { $integer: "BQAAAAAAAAA=" }, b: { $bytes: "AAE=" }, f: { $float: "AAAAAAAA+H8=" }, n: -0, deep: [{ x: null }] }])], ["bad encoding", '{"a":{"$integer":"zz"}}'], ["unknown encoding", '{"a":{"$nope":1}}'], ["not json", '{"a":1}\n{a:1}\n'], ["cut", '{"a":'], ["two on a line", '{"a":1}{"a":2}\n'], ["array line", "[1]\n"], ["number line", "5\n"], ["null line", "null\n"], ["bad field", '{"$a":1}\n'], ["underscore field", '{"_a":1}\n'], ["empty field", '{"":1}\n'], ["spaced field", '{"a b":1}\n'], ["same field twice", '{"a":1,"a":2}\n'],
      ["not utf-8", Buffer.from([123, 34, 255, 34, 58, 49, 125])], ["bom", '\ufeff{"a":1}\n'], ["large numbers", '{"a":1e400}\n'], ["big int", '{"a":123456789012345678901234567890}\n'], ["bad id", '{"_id":"nope","a":1}\n'], ["number id", '{"_id":5}\n'], ["id of another table", `{"_id":"${NONE_FILE}","a":1}\n`], ["creation time", '{"_creationTime":1700000000000.5,"a":1}\n'], ["bad creation time", '{"_creationTime":"x","a":1}\n'], ["too deep", "{\"a\":" + "[".repeat(70) + "]".repeat(70) + "}\n"], ["surrogate", '{"a":"\\ud800"}\n'], ["too large", J({ a: "x".repeat(1_100_000) })],
    ]) await into(`jsonl ${label}`, jl, body);
    for (const [label, body] of [["simple", '[{"a":1},{"a":2}]'], ["empty array", "[]"], ["empty", ""], ["object", '{"a":1}'], ["cut", '[{"a":1}'], ["numbers", "[1]"], ["spread", '[\n  {"a": 1},\n  {"a": 2}\n]\n'], ["bom", '\ufeff[{"a":1}]'], ["bad value", '[{"a":1},{"$a":1}]'], ["bad encoding", '[{"a":{"$bytes":5}}]'], ["trailing", "[] x"], ["not utf-8", Buffer.from([91, 255, 93])]]) await into(`json ${label}`, ja, body);
    for (const q of [{}, { format: "xml" }, { ...jl, mode: "nope" }, { ...jl, tableName: "" }, { ...jl, tableName: "bad name" }, { ...jl, tableName: "_storage" }, { ...jl, tableName: "_tables" }, { ...jl, tableName: "_nope" }, { ...jl, tableName: "x".repeat(65) }, { ...jl, componentPath: "nope" }, { ...jl, componentPath: "a//b" }, { ...jl, componentPath: "" }, { ...csv, tableName: undefined }, { format: "zip" }]) {
      const query = Object.fromEntries(Object.entries({ tableName: "filesAny", ...q }).filter(([, v]) => v !== undefined));
      await t.try(`options ${J(q)}`, () => put(query, '{"a":1}\n'));
    }
    for (const format of ["csv", "jsonLines", "jsonArray"]) await t.try(`no table for ${format}`, () => put({ format }, "[]"));
    await t.try("no key", () => put({ tableName: "filesAny", ...jl }, "{}", { key: null }));
    await t.try("bad key", () => put({ tableName: "filesAny", ...jl }, "{}", { key: "conformance|00" }));
    // Modes, one after the other on the same table.
    await t.http.mutation("files:clear", { names: ["filesAny"] });
    for (const [mode, body] of [["requireEmpty", '{"k":1}\n{"k":2}\n'], ["requireEmpty", '{"k":3}\n'], ["append", '{"k":3}\n'], ["replace", '{"k":4}\n'], ["replace", ""], ["requireEmpty", '{"k":5}\n']]) await t.try(`mode ${mode} ${J(body)}`, async () => [await put({ tableName: "filesAny", ...jl, mode }, body), (await tables(t, "filesAny")).filesAny]);
    await t.try("the index follows", () => t.http.query("files:byKey", { table: "filesAny", index: "by_k", field: "k", value: 5 }));
    const [{ _id, _creationTime }] = (await tables(t, "filesAny")).filesAny;
    for (const mode of ["append", "replace"]) for (const rows of [[{ _id, _creationTime, k: "again" }], [{ _id, k: "a" }, { _id, k: "b" }]]) await t.try(`same id ${mode} ${rows.length}`, async () => [await put({ tableName: "filesAny", ...jl, mode }, lines(rows)), (await tables(t, "filesAny")).filesAny.length]);
    // The schema.
    for (const [label, format, body] of [["fits", "jsonLines", '{"name":"a","value":1}\n'], ["wrong type", "jsonLines", '{"name":"a"}\n{"name":5}\n'], ["missing", "jsonLines", "{}\n"], ["extra", "jsonLines", '{"name":"a","more":1}\n'], ["reference", "jsonLines", `{"name":"a","file":"${NONE_FILE}"}\n`], ["wrong reference", "jsonLines", `{"name":"a","ref":"${NONE_FILE}"}\n`], ["csv empty optional", "csv", "name,value,note\na,,\nb,2,x\n"], ["csv empty required", "csv", "name,value\n,1\n"], ["csv number for text", "csv", "name\n5\n"]]) await t.try(`schema ${label}`, async () => { await t.http.mutation("files:clear", { names: ["filesRows"] }); return [await put({ tableName: "filesRows", format, mode: "replace" }, body), (await tables(t, "filesRows")).filesRows]; });
    await t.try("a new table", async () => [await put({ tableName: "filesFresh", ...jl }, '{"a":1}\n'), (await tables(t, "filesFresh"))]);
    await t.http.mutation("files:clear", { names: ["filesRows", "filesAny", "filesFresh"] });
  },

  // The conversation the CLI has: parts, confirmation, progress, cancelling.
  async filesImportJobs(t) {
    const go = admin(t), sys = system(t);
    const rows = lines([{ k: 1 }, { k: 2 }, { k: 3 }]);
    const args = { tableName: "filesAny", format: "jsonLines", mode: "requireEmpty" };
    await t.http.mutation("files:clear", { names: ["filesAny"] });
    await t.try("start", async () => { const r = await go("POST", "/api/import/start_upload"); return { ...r, body: Object.entries(r.body).map(([k, v]) => [k, typeof v]) }; });
    const token = (await go("POST", "/api/import/start_upload")).body.uploadToken;
    const part = (q, body, o) => go("POST", `/api/import/upload_part?${q}`, body, o);
    const q = `uploadToken=${encodeURIComponent(token)}`;
    await t.try("a part", async () => { const r = await part(`${q}&partNumber=1`, rows); return [r.status, typeof r.body]; });
    for (const [label, query] of [["no token", "partNumber=1"], ["no number", q], ["number 0", `${q}&partNumber=0`], ["number text", `${q}&partNumber=x`], ["number large", `${q}&partNumber=70000`]]) await t.try(`part ${label}`, async () => { const r = await part(query, "x"); return typeof r.body === "string" && r.status === 200 ? [r.status, "token"] : r; });
    await t.try("finish without parts", () => go("POST", "/api/import/finish_upload", { import: args, uploadToken: token, partTokens: [] }).then((r) => (r.status === 200 ? [200, Object.keys(r.body)] : r)));
    for (const [label, body] of [["nothing", {}], ["no import", { uploadToken: "x", partTokens: [] }], ["no format", { import: {}, uploadToken: "x", partTokens: [] }], ["bad format", { import: { format: "x" }, uploadToken: "x", partTokens: [] }], ["bad mode", { import: { ...args, mode: "x" }, uploadToken: "x", partTokens: [] }], ["bad name", { import: { ...args, tableName: "a b" }, uploadToken: "x", partTokens: [] }], ["zip with table", { import: { ...args, format: "zip" }, uploadToken: "x", partTokens: [] }], ["bad tokens", { import: args, uploadToken: "x", partTokens: 5 }], ["not json", "{"]]) await t.try(`finish ${label}`, () => go("POST", "/api/import/finish_upload", body, { headers: { "content-type": "application/json" } }));
    for (const [label, key] of [["no key", null], ["bad key", "conformance|00"]]) for (const [url, body] of [["start_upload"], [`upload_part?${q}&partNumber=1`, "x"], ["finish_upload", { import: args, uploadToken: token, partTokens: [] }]]) await t.try(`${label} ${url.split("?")[0]}`, () => go("POST", `/api/import/${url}`, body, { key }));

    // Three parts, cut in the middle of lines.
    const long = lines(Array.from({ length: 200 }, (_, k) => ({ k, pad: "x".repeat(60_000) })));
    const cut = 5 * 1024 * 1024 + 7;
    const big = await chunked(t, { ...args, mode: "replace" }, [long.slice(0, cut), long.slice(cut, 2 * cut), long.slice(2 * cut)]);
    t.rec("finished", big);
    t.rec("waiting", tidyImport(await settled(t, big.body.importId)));
    await t.try("nothing is written yet", async () => (await tables(t, "filesAny")).filesAny.length);
    const perform = (importId, o) => go("POST", "/api/perform_import", typeof importId === "object" ? importId : { importId }, o);
    const cancel = (importId, o) => go("POST", "/api/cancel_import", typeof importId === "object" ? importId : { importId }, o);
    t.rec("perform", await perform(big.body.importId));
    t.rec("perform twice", await perform(big.body.importId));
    const done = await settled(t, big.body.importId, ["completed", "failed"]);
    t.rec("done", tidyImport({ ...done, state: { ...done.state, checkpoint_messages: undefined } }));
    await t.try("written", async () => { const r = (await sys("_system/frontend/tableSize:default", { tableName: "filesAny" })); return r; });
    t.rec("perform after", await perform(big.body.importId));
    t.rec("cancel after", await cancel(big.body.importId));

    const second = await imported(t, args, rows, false);
    t.rec("the table is not empty", second);
    t.rec("perform a failed one", await perform(second.id));
    t.rec("cancel a failed one", await cancel(second.id));
    const third = await imported(t, { ...args, mode: "append" }, rows, false);
    t.rec("third waits", third);
    t.rec("cancel", await cancel(third.id));
    t.rec("canceled", tidyImport((await importDoc(t, third.id)).value));
    t.rec("cancel twice", await cancel(third.id));
    t.rec("perform a canceled one", await perform(third.id));
    await t.try("append", () => imported(t, { ...args, mode: "append" }, rows));
    await t.try("replace", () => imported(t, { ...args, mode: "replace" }, rows));
    await t.try("replace with nothing", () => imported(t, { ...args, mode: "replace" }, ""));
    await t.try("require empty", () => imported(t, args, rows));
    await t.try("replace all", () => imported(t, { ...args, tableName: "filesAny", mode: "replaceAll" }, rows, false).then(({ waiting, id }) => (cancel(id), { state: { ...waiting.state, info_message: undefined, message_to_confirm: waiting.state.message_to_confirm?.split("\n").filter((l) => /filesAny|^[A-Z]/.test(l)).map((l) => l.replace(/ +/g, " ")) } })));
    await t.try("fails while parsing", () => imported(t, { ...args, mode: "append" }, '{"k":1}\n{bad\n'));
    await t.try("fails while writing", () => imported(t, { tableName: "filesRows", format: "jsonLines", mode: "append" }, '{"name":"ok"}\n{"name":5}\n'));
    await t.try("nothing was written", async () => (await tables(t, "filesRows")).filesRows.length);
    await t.try("unknown component", () => imported(t, { ...args, componentPath: "nope" }, rows));
    await t.try("a new table", () => imported(t, { ...args, tableName: "filesNew" }, rows));
    const row = (await t.http.mutation("files:insert", { table: "filesRefs", docs: [{ label: "x" }] }))[0];
    for (const x of ["nope", "", row, NONE_FILE, 5, {}]) { const body = typeof x === "object" ? x : { importId: x }; await t.try(`perform ${mask(t.show(x))}`, () => perform(body)); await t.try(`cancel ${mask(t.show(x))}`, () => cancel(body)); await t.try(`query ${mask(t.show(x))}`, () => sys("_system/cli/queryImport:default", body)); }
    for (const key of [null, "conformance|00"]) await t.try(`perform and cancel with ${key}`, async () => [await perform(third.id, { key }), await cancel(third.id, { key })]);
    await t.try("list", async () => { const [a, b] = [await sys("_system/cli/queryImport:list"), await sys("_system/frontend/snapshotImport:list")]; return { same: J(a) === J(b), n: a.value.length, newest: a.value.slice(0, 3).map(tidyImport) }; });
    await t.http.mutation("files:clear", { names: ["filesRows", "filesAny", "filesNew", "filesRefs"] });
  },

  // The same jobs over the documented HTTP API.
  async filesImportApi(t) {
    const go = admin(t);
    const rows = lines([{ k: 1 }, { k: 2 }]);
    await t.http.mutation("files:clear", { names: ["filesAny"] });
    const create = (body, o) => go("POST", "/api/v1/imports", body, o);
    const job = (id) => go("GET", `/api/v1/imports/${id}`);
    const at = async (id, ...states) => { for (let i = 0; i < 400; i++) { const r = await job(id); if (r.status !== 200 || states.includes(r.body.state)) return { ...r, body: { ...r.body, createdAt: r.body.createdAt?.replace(/\d/g, "0").replace(/\.0+/, ".0") } }; await sleep(25); } throw new Error("the job did not get there"); };
    const args = { tableName: "filesAny", format: "jsonLines" };
    const one = await create(args);
    t.rec("create", one);
    const id = one.body.importId;
    t.rec("uploading", await at(id, "uploading"));
    const put = (n, body, o) => go("PUT", `/api/v1/imports/${id}/parts/${n}`, body, o);
    const complete = (body, i = id) => go("POST", `/api/v1/imports/${i}/complete_upload`, body);
    t.rec("confirm too early", await go("POST", `/api/v1/imports/${id}/confirm`));
    t.rec("complete without parts", await complete({ partCount: 1, totalBytes: 3 }));
    for (const n of ["0", "10001", "70000", "x", "-1"]) await t.try(`part ${n}`, () => put(n, "x"));
    t.rec("part 1", await put(1, "wrong"));
    t.rec("part 1 again", await put(1, rows));
    for (const [label, body] of [["count", { partCount: 2, totalBytes: rows.length }], ["size", { partCount: 1, totalBytes: 3 }], ["zero", { partCount: 0, totalBytes: 0 }], ["many", { partCount: 10001, totalBytes: 1 }], ["huge", { partCount: 70000, totalBytes: 1 }], ["nothing", {}], ["negative", { partCount: 1, totalBytes: -1 }]]) await t.try(`complete with wrong ${label}`, () => complete(body));
    t.rec("part 2", await put(2, "\n"));
    t.rec("the first part is small", await complete({ partCount: 2, totalBytes: rows.length + 1 }));
    t.rec("part missing in between", await put(4, "\n"));
    t.rec("complete with a gap", await complete({ partCount: 3, totalBytes: rows.length + 2 }));
    t.rec("cancel", await go("POST", `/api/v1/imports/${id}/cancel`));
    t.rec("canceled", await at(id, "failed"));
    t.rec("part after cancel", await put(1, rows));
    t.rec("complete after cancel", await complete({ partCount: 1, totalBytes: rows.length }));

    const two = (await create(args)).body.importId;
    await go("PUT", `/api/v1/imports/${two}/parts/1`, rows);
    t.rec("completed upload", await complete({ partCount: 1, totalBytes: rows.length }, two));
    t.rec("awaits", await at(two, "awaiting_confirmation", "failed"));
    t.rec("complete again", await complete({ partCount: 1, totalBytes: rows.length }, two));
    t.rec("confirm", await go("POST", `/api/v1/imports/${two}/confirm`));
    t.rec("done", await at(two, "completed", "failed"));
    t.rec("confirm again", await go("POST", `/api/v1/imports/${two}/confirm`));
    t.rec("cancel too late", await go("POST", `/api/v1/imports/${two}/cancel`));

    const form = (fields) => { const f = new FormData(); for (const [k, v] of fields) k === "file" ? f.append(k, new Blob([v]), "rows") : f.append(k, v); return f; };
    const file = ["file", rows];
    const base = [["format", "jsonLines"], ["tableName", "filesAny"], ["mode", "append"]];
    const three = await create(form([...base, file]));
    t.rec("form", three);
    t.rec("form awaits", await at(three.body.importId, "awaiting_confirmation", "failed"));
    await go("POST", `/api/v1/imports/${three.body.importId}/cancel`);
    for (const [label, fields] of [["no file", base], ["file first", [file, ...base]], ["file in the middle", [...base, file, ["x", "y"]]], ["no format", [["tableName", "filesAny"], file]], ["bad format", [["format", "x"], file]], ["bad mode", [["format", "zip"], ["mode", "x"], file]], ["zip with table", [["format", "zip"], ["tableName", "a"], file]], ["no table", [["format", "csv"], file]], ["unknown field", [["what", "x"], ...base, file]], ["format twice", [["format", "csv"], ...base, file]], ["nothing", []]]) await t.try(`form ${label}`, async () => { const r = await create(form(fields)); if (r.body?.importId) await go("POST", `/api/v1/imports/${r.body.importId}/cancel`); return r; });
    for (const [label, body, type] of [["text", "x", "text/plain"], ["no boundary", "x", "multipart/form-data"], ["broken form", "x", "multipart/form-data; boundary=b"], ["broken json", "{", "application/json"], ["empty json", "{}", "application/json"], ["json array", "[]", "application/json"], ["bad name", J({ ...args, tableName: "a b" }), "application/json"], ["bad mode", J({ ...args, mode: "x" }), "application/json"], ["bad component", J({ ...args, componentPath: "a b" }), "application/json"], ["unknown field", J({ ...args, more: 1 }), "application/json; charset=utf-8"]]) await t.try(`create ${label}`, () => create(body, { headers: { "content-type": type } }));
    for (const i of ["nope", NONE_FILE]) for (const [m, p, b] of [["GET", ""], ["POST", "/confirm"], ["POST", "/cancel"], ["POST", "/complete_upload", { partCount: 1, totalBytes: 1 }], ["PUT", "/parts/1", "x"]]) await t.try(`${m} ${p} of ${i.slice(0, 4)}`, () => go(m, `/api/v1/imports/${i}${p}`, b));
    for (const key of [null, "conformance|00"]) for (const [m, p, b] of [["POST", "", args], ["GET", `/${two}`], ["POST", `/${two}/confirm`], ["POST", `/${two}/cancel`], ["POST", `/${two}/complete_upload`, { partCount: 1, totalBytes: 1 }], ["PUT", `/${two}/parts/1`, "x"]]) await t.try(`${m} ${p.replace(two, "ID")} with ${key}`, () => go(m, `/api/v1/imports${p}`, b, { key }));
    await t.http.mutation("files:clear", { names: ["filesAny"] });
  },

  // Many tables in one file: numbers, IDs, references, files, and files that lie.
  async filesImportZip(t) {
    const run = (label, entries, more = {}, confirm = true) => t.try(label, () => imported(t, { format: "zip", mode: "replace", ...more }, Array.isArray(entries) ? zip(entries) : entries, confirm, 3000));
    const clear = () => t.http.mutation("files:clear", { names: ["filesRows", "filesAny", "filesRefs"] });
    await clear();
    await run("two tables", [["filesRows/documents.jsonl", lines([{ name: "a" }, { name: "b", value: 2 }])], ["filesAny/documents.jsonl", lines([{ k: 1 }])]]);
    await t.try("both", () => tables(t, "filesRows", "filesAny"));
    // IDs from the same deployment, with a reference and a file.
    const [ref] = await t.http.mutation("files:insert", { table: "filesRefs", docs: [{ label: "target" }] });
    const file = await upload(t, "kept bytes", { "content-type": "text/plain" });
    await t.http.mutation("files:insert", { table: "filesRows", docs: [{ name: "refers", ref, file }] });
    const before = await tables(t, "filesRows", "filesRefs");
    const [meta] = await t.http.query("files:q", { steps: [["getMetadata", file]] });
    const z = unzip(await download(t, (await exported(t, true))._id));
    const only = (...names) => Object.entries(z).filter(([n]) => names.some((x) => n.startsWith(x + "/"))).map(([n, e]) => [n, e.data]);
    await clear();
    await t.http.mutation("files:m", { steps: [["delete", file]] });
    await run("back again", only("filesRows", "filesRefs", "_storage"));
    await t.try("same documents", async () => J(before) === J(await tables(t, "filesRows", "filesRefs")));
    await t.try("same file", async () => { const [m, u] = await t.http.query("files:q", { steps: [["getMetadata", file], ["getUrl", file]] }); return [J(m) === J(meta), await (await fetch(via(t, u))).text()]; });
    const mine = docsOf(z, "_tables/documents.jsonl").filter((d) => d.name.startsWith("files"));
    await run("with table numbers", [["_tables/documents.jsonl", lines(mine)], ...only("filesRefs")]);
    await run("append the same", only("filesRefs"), { mode: "append" });
    await run("require empty", only("filesRefs"), { mode: "requireEmpty" });
    await run("files twice", only("_storage"), { mode: "append" });
    await run("files required empty", only("_storage"), { mode: "requireEmpty" });
    // Files without their list, and a list without its files.
    const [two, three] = [await upload(t, "x"), await upload(t, "x")];
    await t.http.mutation("files:m", { steps: [["delete", two], ["delete", three]] });
    await run("a bare file", [[`_storage/${NONE_FILE}`, "bare"], [`_storage/${two}.png`, "bare png"]], { mode: "append" });
    await t.try("bare files", async () => t.http.query("files:q", { steps: [["getMetadata", NONE_FILE], ["getMetadata", two]] }));
    await run("a list without files", [["_storage/documents.jsonl", lines([{ _id: NONE_FILE, size: 3 }])]], { mode: "append" });
    await run("a bad list", [["_storage/documents.jsonl", lines([{ size: 3 }])]], { mode: "append" });
    await run("a file with a wrong hash", [["_storage/documents.jsonl", lines([{ _id: three, sha256: sha("x") }])], [`_storage/${three}`, "y"]], { mode: "append" });
    await run("a file with a wrong id", [[`_storage/${ref}`, "y"]], { mode: "append" });
    await run("a file with a bad name", [["_storage/nope.txt", "y"]], { mode: "append" });
    // Table numbers.
    const row = (table, more = {}) => [`${table}/documents.jsonl`, lines([more])];
    await run("ids of another table", [row("filesAny", { _id: ref, k: 1 })]);
    await run("conflicting numbers", [["_tables/documents.jsonl", lines([{ name: "filesAny", id: 10999 }, { name: "filesRefs", id: 10999 }])], row("filesAny", { k: 1 }), row("filesRefs", { label: "l" })]);
    await run("a table twice in the list", [["_tables/documents.jsonl", lines([{ name: "filesAny", id: 10998 }, { name: "filesAny", id: 10999 }])], row("filesAny", { k: 1 })]);
    await run("a system number", [["_tables/documents.jsonl", lines([{ name: "filesAny", id: 1 }])], row("filesAny", { k: 1 })]);
    await run("a bad list of tables", [["_tables/documents.jsonl", lines([{ name: "filesAny" }])], row("filesAny", { k: 1 })]);
    await run("a chosen number", [["_tables/documents.jsonl", lines([{ name: "filesAny", id: 10997 }])], row("filesAny", { k: 1 })]);
    await run("mixed ids", [["filesRefs/documents.jsonl", lines([{ _id: ref, label: "a" }, { label: "b" }])]]);
    await run("two tables, one id", [row("filesRefs", { _id: ref, label: "a" }), row("filesNew2", { _id: ref })]);
    await run("same id twice", [["filesRefs/documents.jsonl", lines([{ _id: ref, label: "a" }, { _id: ref, label: "b" }])]]);
    await run("one bad table spoils all", [row("filesAny", { k: "never" }), row("filesRows", { name: 5 })]);
    await t.try("nothing changed", async () => (await tables(t, "filesAny")).filesAny.map((d) => d.k));
    await run("a schema table that is referenced", [row("filesRows", { name: "r", ref }), row("filesRefs", { label: "new" })]);
    // Names and shapes.
    for (const [label, entries] of [
      ["empty", []], ["only a readme", [["README.md", "x"]]], ["in a folder", [["snap/filesAny/documents.jsonl", lines([{ k: "folder" }])]]], ["in two folders", [["a/filesAny/documents.jsonl", lines([{ k: 1 }])], ["b/filesAny/documents.jsonl", lines([{ k: 2 }])]]], ["the same twice", [["filesAny/documents.jsonl", lines([{ k: 1 }])], ["filesAny/documents.jsonl", lines([{ k: 2 }])]]],
      ["upwards", [["../filesAny/documents.jsonl", lines([{ k: "up" }])]]], ["absolute", [["/filesAny/documents.jsonl", lines([{ k: "abs" }])]]], ["bad table name", [["a b/documents.jsonl", lines([{ k: 1 }])]]], ["a system table", [["_modules/documents.jsonl", lines([{ k: 1 }])]]], ["unknown files", [["filesAny/other.txt", "x"], ["filesAny/documents.jsonl", lines([{ k: "other" }])]]], ["bad json", [["filesAny/documents.jsonl", "{\n"]]],
      ["uniform schema", [["filesAny/generated_schema.jsonl", '"uniform"\n'], ["filesAny/documents.jsonl", lines([{ k: 1 }])]]], ["only a schema", [["filesAny/generated_schema.jsonl", '"uniform"\n']]], ["bad schema", [["filesAny/generated_schema.jsonl", "{{\n"], ["filesAny/documents.jsonl", lines([{ k: 1 }])]]], ["legacy schema", [["filesAny/generated_schema.jsonl", '{"k":"normalfloat64"}\n'], ["filesAny/documents.jsonl", lines([{ k: 1 }])]]],
      ["stored, not packed", [["filesAny/documents.jsonl", lines([{ k: "stored" }]), { store: true }]]], ["wrong checksum", [["filesAny/documents.jsonl", lines([{ k: 1 }]), { crc: 5 }]]], ["wrong size", [["filesAny/documents.jsonl", lines([{ k: 1 }]), { size: 5 }]]], ["unknown method", [["filesAny/documents.jsonl", lines([{ k: 1 }]), { method: 99 }]]],
    ]) await run(label, entries);
    await run("with a comment", zip([row("filesAny", { k: "comment" })], { comment: "hello" }));
    for (const [label, bytes] of [["not a zip", Buffer.from("nonsense".repeat(20))], ["no bytes", Buffer.alloc(0)], ["cut short", zip([row("filesAny", { k: 1 })]).subarray(0, 60)], ["no end", zip([row("filesAny", { k: 1 })]).subarray(0, -10)], ["garbage before", Buffer.concat([Buffer.from("garbage"), zip([row("filesAny", { k: "before" })])])]]) await run(label, bytes);
    await run("a megabyte of zeros packs well", [["filesAny/documents.jsonl", " ".repeat(20_000_000) + "\n"]]);
    await run("a long line of zeros", [["filesAny/documents.jsonl", "0".repeat(17_000_000)]]);
    await t.try("quick zip", async () => [await quick(t)({ format: "zip", mode: "replace" }, zip([row("filesAny", { k: "quick" })])), (await tables(t, "filesAny")).filesAny.map((d) => d.k)]);
    await t.try("quick bad zip", () => quick(t)({ format: "zip" }, "nonsense"));
    // What fails like the server's own faults is tried again and again, until someone cancels it.
    await run("beyond the end", [["filesAny/documents.jsonl", lines([{ k: 1 }]), { offset: 9_000_000 }]]);
    await clear();
  },

  async filesExport(t) {
    const go = admin(t), sys = system(t);
    await t.http.mutation("files:clear", { names: ["filesRows", "filesAny", "filesRefs"] });
    const [ref] = await t.http.mutation("files:insert", { table: "filesRefs", docs: [{ label: "l" }] });
    await t.http.mutation("files:insert", { table: "filesAny", docs: [{ k: 1n, b: new Uint8Array([1, 2, 255]).buffer, f: [1, 1.5, -0, NaN, Infinity, -Infinity, 1e21, 1e-7, 2 ** 53], n: null, t: true, s: 'q"\\\n\u2028é漢😀\u0001', o: { z: 1, a: { deep: [] } } }, { k: "second" }] });
    const file = await upload(t, "exported", { "content-type": "image/png" });
    const typeless = await upload(t, "no type");
    const more = []; for (const type of ["text/plain; charset=utf-8", "application/json", "text/html", "image/jpeg", "video/mp4", "application/x-unknown", "application/pdf", "image/svg+xml", "text/csv", "application/octet-stream", "audio/mpeg", "text/javascript"]) more.push(await upload(t, "x", { "content-type": type }));
    const request = (q = "", o) => go("POST", `/api/export/request/zip${q}`, undefined, o);
    for (const q of ["?includeStorage=maybe", "?includeStorage="]) await t.try(`request ${q}`, () => request(q));
    const e = await exported(t, true);
    t.rec("finished", tidyExport(e));
    t.rec("keeps two weeks", Math.round(Number(e.expiration_ts - e.start_ts) / 86_400_000_000_000 * 10) / 10 || String(typeof e.expiration_ts));
    const packed = await download(t, e._id);
    const z = unzip(packed);
    const ours = (n) => /^(README|_tables|_storage|files(Rows|Any|Refs))/.test(n);
    t.rec("entries", entryNames(z).filter(ours));
    t.rec("how they are stored", [...new Set(Object.values(z).map((x) => `${x.method} ${x.mode}`))]);
    t.rec("order", Object.keys(z).map((n) => n.split("/")[0]).filter((n, i, a) => a.indexOf(n) === i).map((n) => (["README.md", "_tables", "_storage"].includes(n) ? n : "table")).filter((n, i, a) => a[i - 1] !== n));
    t.rec("readme", z["README.md"].data.toString());
    for (const n of ["filesAny", "filesRefs", "filesRows"]) { t.rec(`${n} documents`, inOrder(z, `${n}/documents.jsonl`)); t.rec(`${n} schema`, z[`${n}/generated_schema.jsonl`]?.data.toString()); }
    t.rec("tables", docsOf(z, "_tables/documents.jsonl").filter((d) => d.name.startsWith("files")).map((d) => [d.name, typeof d.id]).sort());
    t.rec("tables are ordered", docsOf(z, "_tables/documents.jsonl").every((d, i, a) => i === 0 || a[i - 1].id < d.id));
    const listed = docsOf(z, "_storage/documents.jsonl");
    t.rec("files", listed.filter((d) => [file, typeless].includes(d._id)).sort((a, b) => a.size - b.size));
    t.rec("a file line", z["_storage/documents.jsonl"].data.toString().split("\n").find((l) => l.includes(file)).replace(/:[0-9.]+,/, ":0,").replace(ID, "<id>"));
    t.rec("file names", Object.fromEntries([file, typeless, ...more].map((id) => [listed.find((d) => d._id === id).contentType, Object.keys(z).filter((n) => n.includes(id)).map((n) => n.slice(n.indexOf(id) + id.length))])));
    t.rec("bytes", z[`_storage/${file}.png`]?.data.toString());
    const without = await exported(t, false);
    t.rec("without files", { e: tidyExport(without), names: entryNames(unzip(await download(t, without._id))).filter(ours) });

    // Fetching it.
    const get = (label, id, o = {}) => t.try(label, async () => { const r = await rawRequest(t.target.url + `/api/export/zip/${id}`, { headers: { ...(o.key === null ? {} : { authorization: `Convex ${o.key ?? t.target.adminKey}` }), ...o.headers }, method: o.method }); const body = r.body.startsWith("PK") ? "<zip>" : r.body; return { ...r, body, headers: { ...r.headers, "content-disposition": r.headers["content-disposition"]?.replace(/\d{10,}/, "<ts>"), "content-length": body === "<zip>" ? +r.headers["content-length"] === r.body.length : +r.headers["content-length"] > 1000 ? "<size>" : r.headers["content-length"] } }; });
    await get("by id", e._id);
    await get("by time", String(e.start_ts?.$integer ? Buffer.from(e.start_ts.$integer, "base64").readBigInt64LE() : e.start_ts));
    await get("head", e._id, { method: "HEAD" });
    await get("a range", e._id, { headers: { range: "bytes=0-3" } });
    for (const x of ["nope", "5", "0", "-1", "99999999999999999999", ref, NONE_FILE]) await get(`by ${mask(x)}`, x);
    await get("no key", e._id, { key: null });
    await get("bad key", e._id, { key: "conformance|00" });
    const token = await go("POST", `/api/export/zip/${e._id}/token`);
    t.rec("token", [token.status, Object.keys(token.body)]);
    await get("with a token", `${e._id}?token=${encodeURIComponent(token.body.token)}`, { key: null });
    await get("with another's token", `${without._id}?token=${encodeURIComponent(token.body.token)}`, { key: null });
    await get("with a bad token", `${e._id}?token=zz`, { key: null });
    await get("with a bad token and a key", `${e._id}?token=zz`);
    for (const x of ["nope", ref]) await t.try(`token of ${mask(x)}`, async () => { const r = await go("POST", `/api/export/zip/${x}/token`); return r.body?.token ? [r.status, "token"] : r; });
    await t.try("token without a key", () => go("POST", `/api/export/zip/${e._id}/token`, undefined, { key: null }));

    // Expiration, deletion, cancelling.
    const expire = (id, body, o) => go("POST", `/api/export/set_expiration/${id}`, body, o);
    const later = (Date.now() + 86_400_000) * 1e6;
    t.rec("expire later", await expire(e._id, { expirationTsNs: later }));
    for (const [label, id, body] of [["nothing", e._id, {}], ["text", e._id, { expirationTsNs: "x" }], ["negative", e._id, { expirationTsNs: -1 }], ["bad id", "nope", { expirationTsNs: later }], ["another table's id", ref, { expirationTsNs: later }]]) await t.try(`expire ${label}`, () => expire(id, body));
    t.rec("expire now", await expire(without._id, { expirationTsNs: 1 }));
    await get("an expired one", without._id);
    const remove = (id, o) => go("POST", `/api/export/delete/${id}`, undefined, o), cancel = (id, o) => go("POST", `/api/export/cancel/${id}`, undefined, o);
    for (const x of ["nope", ref]) await t.try(`delete and cancel ${mask(x)}`, async () => [await remove(x), await cancel(x)]);
    t.rec("cancel a finished one", await cancel(e._id));
    t.rec("delete", await remove(e._id));
    t.rec("delete twice", await remove(e._id));
    await get("a deleted one", e._id);
    for (const key of [null, "conformance|00"]) await t.try(`with ${key}`, async () => [await request("", { key }), await expire(e._id, { expirationTsNs: 1 }, { key }), await remove(e._id, { key }), await cancel(e._id, { key })]);
    await t.try("the dashboard's view", async () => { const [a, b] = [await sys("_system/frontend/latestExport:default"), await sys("_system/cli/exports:getLatest")]; return { same: J(a) === J(b), latest: tidyExport(a.value) }; });
    // A write during the export is not in it; two at once are refused.
    await t.http.mutation("files:insert", { table: "filesAny", docs: Array.from({ length: 1500 }, (_, i) => ({ k: i, pad: "y".repeat(1000) })) });
    const [x, y] = [await request("?includeStorage=true"), await request("?includeStorage=true")];
    t.rec("one at a time", [x, y.status === 200 ? "the first was done already" : y]);
    // Canceling races with the worker's own writes, and with its last one.
    let running;
    for (let i = 0; i < 20; i++) {
      running = await latestExport(t);
      if (!["requested", "in_progress"].includes(running.state)) { await request("?includeStorage=true"); continue; }
      if ((await cancel(running._id)).status === 200) break;
    }
    t.rec("canceled", { ...tidyExport(await latestExport(t)), start_ts: "<start_ts>" });
    await get("a canceled one", running._id);
    t.rec("cancel twice", await cancel(running._id));
    t.rec("delete a canceled one", await remove(running._id));
    await t.try("the next one works", async () => tidyExport(await exported(t, false)));
    await t.http.mutation("files:clear", { names: ["filesRows", "filesAny", "filesRefs"] });
  },

  // Without a cloud there is no backup to take, but every route has its answer.
  async filesBackups(t) {
    const go = admin(t), sys = system(t);
    const b = (m, p, body, o) => go(m, `/api/v1/backups${p}`, body, o);
    const [ref] = await t.http.mutation("files:insert", { table: "filesRefs", docs: [{ label: "l" }] });
    // Exports that are no backups must not show in the list of these, not even in where its pages could be split.
    let e;
    for (let i = 0; i < 3; i++) e = await exported(t, false);
    for (const q of ["", "?limit=1", "?limit=0", "?limit=101", "?limit=x", "?limit=-1", "?cursor=zz", "?cursor="]) await t.try(`list ${q}`, () => b("GET", q));
    for (const id of ["nope", ref, e._id, NONE_FILE]) {
      await t.try(`one ${mask(id === e._id ? "export" : id)}`, async () => [await b("GET", `/${id}`), await b("DELETE", `/${id}`), await b("POST", `/${id}/cancel`), await b("GET", `/${id}/download`)]);
      await t.try(`restore ${mask(id === e._id ? "export" : id)}`, async () => [await b("POST", "/restore", { backupId: id }), await b("POST", "/restore", { exportId: id, sourceDeploymentName: "conformance" }), await b("POST", "/restore", { backupId: id, sourceDeploymentName: "elsewhere" })]);
    }
    for (const body of [undefined, {}, { backupId: 5 }, { backupId: "x", more: 1 }, "{"]) await t.try(`restore ${t.show(body)}`, () => b("POST", "/restore", body, { headers: { "content-type": "application/json" } }));
    for (const body of [undefined, null, {}, { includeStorage: false }, { includeStorage: 5 }, [], "{"]) await t.try(`request ${t.show(body)}`, () => b("POST", "/request", body, body === undefined ? {} : { headers: { "content-type": "application/json" } }));
    await t.try("schedule", () => b("GET", "/schedule"));
    const day = { frequency: "daily", hourUtc: 3, minuteUtc: 5 };
    for (const body of [day, { ...day, frequency: "weekly" }, { ...day, frequency: "weekly", dayOfWeek: "monday" }, { ...day, dayOfWeek: "monday" }, { ...day, dayOfWeek: "x" }, { ...day, frequency: "hourly" }, { ...day, hourUtc: 24 }, { ...day, hourUtc: 300 }, { ...day, minuteUtc: 60 }, { ...day, expirationDeltaSecs: 5 }, { ...day, expirationDeltaSecs: 604800 }, { ...day, expirationDeltaSecs: 2592001 }, { ...day, includeStorage: "x" }, { cronspec: "0 0 * * *" }, { cronspec: "nonsense" }, { cronspec: "0 0 * * *", expirationDeltaSecs: 1 }, {}, null, "{", "5"]) await t.try(`set schedule ${t.show(body)}`, () => b("PUT", "/schedule", body, { headers: { "content-type": "application/json" } }));
    await t.try("remove schedule", () => b("DELETE", "/schedule"));
    for (const key of [null, "conformance|00"]) for (const [m, p, body] of [["GET", ""], ["GET", `/${ref}`], ["DELETE", `/${ref}`], ["POST", `/${ref}/cancel`], ["GET", `/${ref}/download`], ["POST", "/request", {}], ["POST", "/restore", { backupId: "x" }], ["GET", "/schedule"], ["PUT", "/schedule", day], ["DELETE", "/schedule"]]) await t.try(`${m} ${p.replace(ref, "ID")} with ${key}`, () => b(m, p, body, { key }));
    await t.try("the dashboard's view", async () => [await sys("_system/frontend/latestExport:latestCloudExport"), await sys("_system/frontend/latestExport:listCloudBackups", { paginationOpts: { numItems: 5, cursor: null } }), await sys("_system/frontend/latestExport:listCloudBackups")]);
    await t.http.mutation("files:clear", { names: ["filesRefs"] });
  },

  // What the CLI prints, and an export that is imported again.
  async filesCli(t) {
    const f = (n, s) => (t.write(t.tmp(n), s), t.tmp(n));
    await t.http.mutation("files:clear", { names: ["filesRows", "filesAny", "filesRefs"] });
    const csv = f("rows.csv", "name,value\na,1\nb,2\n"), json = f("rows.json", '[{"name":"c"}]'), jsonl = f("rows.jsonl", '{"name":"d"}\n'), bad = f("bad.jsonl", '{"name":"d"}\n{"nam\n'), odd = f("rows.txt", '{"name":"e"}\n');
    const imp = (label, ...args) => t.cli(label, ["import", ...args]);
    await imp("csv", "--table", "filesRows", csv);
    await imp("not empty", "--table", "filesRows", json);
    await imp("json append", "--table", "filesRows", "--append", json);
    await imp("jsonl replace", "--table", "filesRows", "--replace", "-y", jsonl);
    await imp("format given", "--table", "filesRows", "--append", "--format", "jsonLines", odd);
    await imp("format unknown", "--table", "filesRows", odd);
    await imp("broken", "--table", "filesRows", "--append", bad);
    await imp("against the schema", "--table", "filesRefs", jsonl);
    await imp("no table", csv);
    await imp("bad table", "--table", "a b", csv);
    await t.try("rows", () => tables(t, "filesRows"));
    const id = await upload(t, "travels", { "content-type": "text/plain" });
    await t.http.mutation("files:insert", { table: "filesRows", docs: [{ name: "with file", file: id }] });
    const before = await tables(t, "filesRows");
    await t.cli("export", ["export", "--include-file-storage", "--path", t.tmp("all.zip")]);
    await t.cli("export onto a file", ["export", "--path", t.tmp("all.zip")]);
    await t.http.mutation("files:insert", { table: "filesRows", docs: [{ name: "extra" }] });
    await t.http.mutation("files:insert", { table: "filesNotThere", docs: [{ name: "extra" }] });
    await t.http.mutation("files:m", { steps: [["delete", id]] });
    const { rec } = t; // What else is in the deployment depends on the scenarios before.
    t.rec = (label, v) => rec(label, { code: v.code, err: v.err.filter((l) => !l.includes("|")).map((l) => l.replace(/Added \d+/, "Added N").replace(/\([\d.]+ [KM]iB\)/, "(size)")) });
    await imp("everything back", "--replace-all", "-y", t.tmp("all.zip"));
    t.rec = rec;
    await t.try("as before", async () => [J(before) === J(await tables(t, "filesRows")), (await tables(t, "filesNotThere"))]);
    await t.try("the file is back", async () => (await fetch(via(t, await t.http.query("more:fileUrl", { id })))).text());
    await t.http.mutation("files:clear", { names: ["filesRows"] });
  },
};

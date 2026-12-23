"use node";
// Actions that run in Node.js: what they get, what they can do and what they give back.
import { action, internalAction } from "./_generated/server";
import { internal, api } from "./_generated/api";
import { v } from "convex/values";
import { createFunctionHandle, getFunctionName } from "convex/server";
import { helper } from "./nodeLib/helper";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import zlib from "node:zlib";
import { EventEmitter } from "events";
import { execFileSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { Worker } from "node:worker_threads";

declare const Convex: any;
const seen = async (p: Promise<any> | (() => any)) => { try { return { ok: await (typeof p === "function" ? p() : p) }; } catch (e: any) { return { name: e?.name, message: e?.message, data: e?.data ?? null, isError: e instanceof Error }; } };
const N = internal.nodeFar;

export const give = action({ args: { v: v.any() }, handler: (_, a) => a.v });
export const hidden = internalAction({ args: { v: v.any() }, returns: v.any(), handler: (_, a) => { console.log("hidden", a.v); return a.v; } });
export const bump = internalAction({ args: { name: v.string(), by: v.number() }, handler: async (ctx, a): Promise<number> => ctx.runMutation(N.add, a) });
export const typed = action({ args: { n: v.number(), s: v.optional(v.string()) }, returns: v.object({ n: v.number() }), handler: (_, a) => (a.s ? ({ n: a.s } as any) : { n: a.n }) });
export const plain = action(async () => { console.log("no validators"); });
export const helped = action({ args: {}, handler: () => helper(20) });
export default action({ args: {}, handler: () => "the default export" });
export const notAFunction = 5;
export const notWrapped = () => 1;

export const size = action({ args: { v: v.any(), back: v.optional(v.number()) }, handler: (_, a) => (a.back ? "y".repeat(a.back) : a.v.length) });

let calls = 0;
const store = new AsyncLocalStorage<number>();
const env: Record<string, (ctx: any) => any> = {
  versions: () => [process.version, process.platform, process.arch, process.versions.v8],
  globals: () => Object.fromEntries(["require", "module", "exports", "__dirname", "__filename", "Buffer", "process", "global", "setImmediate", "structuredClone", "fetch", "WebSocket", "Convex", "crypto", "performance", "navigator", "localStorage"].map((k) => { try { return [k, typeof (0, eval)(k)]; } catch (e: any) { return [k, e.message]; } })),
  names: () => { try { return [path.basename(__filename), fs.existsSync(__dirname)]; } catch (e: any) { return e.message; } },
  required: () => { try { return [typeof require("node:fs").readFileSync, typeof require("crypto").createHash]; } catch (e: any) { return e.message; } },
  requiredMissing: () => { try { return require("no-such-package"); } catch (e: any) { return [e.name, e.code, e.message.split("\n")[0]]; } },
  importedMissing: async () => { try { return await import("no-such-package" + ""); } catch (e: any) { return [e.name, e.code]; } },
  variables: () => Object.keys(process.env).filter((k) => !["PATH", "PWD", "LANG", "NODE_PATH", "TZ", "UTC"].includes(k) && !/^(AWS|LAMBDA|_)/.test(k)).sort(),
  urls: () => [process.env.CONVEX_CLOUD_URL, process.env.CONVEX_SITE_URL, process.env.NODE_ENV ?? null, process.env.HOME ?? null, process.env.USER ?? null],
  own: () => [process.env.NODE_VAR ?? null, process.env["with space"] ?? null],
  setOwn: () => { process.env.NODE_LEFT = "x"; return process.env.NODE_LEFT; },
  leftOwn: () => process.env.NODE_LEFT ?? null,
  argv: () => process.argv.length > 1,
  files: () => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t-")), "a.txt"); fs.writeFileSync(f, "héllo"); return [fs.readFileSync(f, "utf8"), fs.statSync(f).size]; },
  crypto: () => [crypto.createHash("sha256").update("a").digest("hex"), crypto.randomBytes(8).length, crypto.createHmac("sha1", "k").update("d").digest("base64"), typeof crypto.randomUUID()],
  zlib: () => zlib.gunzipSync(zlib.gzipSync("again ".repeat(100))).length,
  buffer: () => [Buffer.from("aé").toString("hex"), Buffer.from([1, 2]).buffer instanceof ArrayBuffer],
  child: () => execFileSync(process.execPath, ["-e", "console.log(1+1)"], { encoding: "utf8" }),
  worker: () => new Promise((ok, no) => { const w = new Worker("require('worker_threads').parentPort.postMessage(6*7)", { eval: true }); w.once("message", ok); w.once("error", no); }),
  server: async () => { const s = http.createServer((q, r) => r.end("served " + q.url)); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); const { port } = s.address() as any; const t = await (await fetch(`http://127.0.0.1:${port}/x`)).text(); s.close(); s.closeAllConnections(); return t; },
  events: () => { const e = new EventEmitter(); const out: any[] = []; e.on("x", (y) => out.push(y)); e.emit("x", 1); return out; },
  local: () => store.run(5, async () => { await new Promise((r) => setTimeout(r, 1)); return store.getStore(); }),
  timers: async () => { const out: string[] = []; await Promise.all([new Promise<void>((r) => setTimeout(() => (out.push("timeout"), r()), 20)), new Promise<void>((r) => setImmediate(() => (out.push("immediate"), r()))), new Promise<void>((r) => process.nextTick(() => (out.push("tick"), r())))]); return out; },
  imported: async () => Object.keys(await import("./nodeLib/helper")).sort(),
  importedAct: async () => typeof (await import("./nodeErrors")).inner,
  state: () => { calls++; return calls > 0; },
  evaluated: () => (0, eval)("1+1") + new Function("return 2")(),
  wasm: async () => { const { instance } = await WebAssembly.instantiate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 6, 1, 4, 0, 65, 42, 11])) as any; return instance.exports.f(); },
};
export const probe = action({ args: { kind: v.string() }, handler: (ctx, a) => env[a.kind](ctx) });
export const probes = action({ args: {}, handler: () => Object.keys(env) });

const calling: Record<string, (ctx: any) => any> = {
  members: (ctx) => Object.keys(ctx).sort().map((k) => [k, typeof ctx[k], ctx[k] && typeof ctx[k] === "object" ? Object.keys(ctx[k]).sort() : null]),
  query: (ctx) => ctx.runQuery(N.read, { name: "nodeCalls" }),
  mutation: async (ctx) => [await ctx.runMutation(N.add, { name: "nodeCalls", by: 1 }), await ctx.runMutation(N.add, { name: "nodeCalls", by: 10 }), await ctx.runQuery(N.read, { name: "nodeCalls" })],
  parallel: async (ctx) => { const r = await Promise.all(Array.from({ length: 20 }, () => ctx.runMutation(N.add, { name: "nodeParallel", by: 1 }))); return r.sort((a: number, b: number) => a - b); },
  action: (ctx) => ctx.runAction(N.slow, { ms: 5 }),
  nodeAction: (ctx) => ctx.runAction(internal.nodeActs.hidden, { v: [1n, "x"] }),
  nodeActionOther: (ctx) => ctx.runAction(internal.nodeErrors.inner, { kind: "none" }),
  values: async (ctx) => { const given = { big: 5n, bytes: new Uint8Array([1, 2, 255]).buffer, nan: NaN, inf: -Infinity, zero: -0, s: "é😀", nested: [{ a: null }] }; const got = await ctx.runQuery(N.give, { v: given }); return [got, Object.is(got.zero, -0)]; },
  strings: async (ctx) => [await ctx.runQuery("nodeFar:peek" as any, { name: "nodeCalls" }), await seen(ctx.runQuery("nodeFar:nope" as any, {})), await seen(ctx.runQuery("nope:nope" as any, {})), await seen(ctx.runQuery("" as any, {}))],
  publics: (ctx) => ctx.runQuery(api.nodeFar.peek, { name: "nodeCalls" }),
  wrongKind: async (ctx) => [await seen(ctx.runQuery(N.add as any, { name: "x", by: 1 })), await seen(ctx.runMutation(N.read as any, { name: "x" })), await seen(ctx.runAction(N.read as any, { name: "x" })), await seen(ctx.runQuery(internal.nodeActs.hidden as any, { v: 1 }))],
  wrongArgs: async (ctx) => [await seen(ctx.runQuery(N.read, { nome: 1 } as any)), await seen(ctx.runMutation(N.add, {} as any)), await seen(ctx.runAction(N.slow, { ms: "x" } as any)), await seen(() => ctx.runQuery(N.read, { name: () => 1 } as any)), await seen(ctx.runQuery(N.badReturn, {}))],
  failing: async (ctx) => { const out: any[] = []; for (const kind of ["plain", "convex"]) out.push(await seen(ctx.runQuery(N.failQ, { kind })), await seen(ctx.runMutation(N.failM, { kind })), await seen(ctx.runAction(N.failA, { kind }))); return [...out, await ctx.runQuery(N.read, { name: "nodeFail" })]; },
  uncaughtQuery: (ctx) => ctx.runQuery(N.failQ, { kind: "uncaught" }),
  uncaughtConvex: (ctx) => ctx.runMutation(N.failM, { kind: "convex" }),
  uncaughtNode: (ctx) => ctx.runAction(internal.nodeErrors.inner, { kind: "method" }),
  handle: async (ctx) => { const h = await createFunctionHandle(N.read); return [h, await ctx.runQuery(h, { name: "nodeCalls" }), await seen(createFunctionHandle("nodeFar:nope" as any))]; },
  handleOfNode: async (ctx) => { const h = await createFunctionHandle(internal.nodeActs.hidden); return [h, await ctx.runAction(h, { v: 2 })]; },
  schedule: async (ctx) => { const id = await ctx.scheduler.runAfter(3600000, N.add, { name: "nodeLater", by: 1 }); const at = await ctx.scheduler.runAt(new Date(Date.now() + 3600000), internal.nodeActs.hidden, { v: 1 }); const before = await ctx.runQuery(api.nodeFar.job, { id }); return [id, at, before, await seen(ctx.scheduler.cancel(id)), await ctx.runQuery(api.nodeFar.job, { id }), await ctx.runQuery(api.nodeFar.job, { id: at })]; },
  scheduleBad: async (ctx) => [await seen(() => ctx.scheduler.runAfter(-1, N.add, { name: "x", by: 1 })), await seen(() => ctx.scheduler.runAfter(NaN, N.add, {})), (await seen(() => ctx.scheduler.runAfter(1e15, N.add, { name: "x", by: 1 }))).message?.replace(/[\d.]+s\)/, "Ns)"), await seen(ctx.scheduler.runAfter(0, "nodeFar:nope" as any, {})), await seen(ctx.scheduler.runAfter(1000, N.add, { nome: 1 })), await seen(() => ctx.scheduler.cancel("nope")), await seen(() => ctx.scheduler.cancel(undefined))],
  auth: async (ctx) => [await ctx.auth.getUserIdentity(), await ctx.runQuery(N.who, {}), await ctx.runAction(N.whoA, {})],
  storage: async (ctx) => {
    const id = await ctx.storage.store(new Blob(["some text"], { type: "text/plain" }));
    const sha = crypto.createHash("sha256").update("again").digest("base64");
    const second = await ctx.storage.store(new Blob(["again"], { type: "x/y" }), { sha256: sha });
    const got = await ctx.storage.get(id);
    const url = await ctx.storage.getUrl(id);
    const out = [id, second, await got.text(), got.type, got.size, url, await (await fetch(url)).text(), await ctx.storage.getMetadata(id), await ctx.storage.getMetadata(second), typeof (await ctx.storage.generateUploadUrl())];
    await ctx.storage.delete(id); await ctx.storage.delete(second);
    return [...out, await ctx.storage.get(id), await ctx.storage.getUrl(id), await ctx.storage.getMetadata(id), await seen(ctx.storage.delete(id))];
  },
  storageBad: async (ctx) => [await seen(ctx.storage.getUrl("nope")), await seen(ctx.storage.get("nope")), await seen(ctx.storage.getMetadata("nope")), await seen(ctx.storage.delete("nope")), await seen(() => ctx.storage.store("text")), await seen(() => ctx.storage.store(new Blob(["x"]))), await seen(() => ctx.storage.store(new Blob(["x"], { type: "x/y" }), { sha256: "00" })), await seen(() => ctx.storage.store(new Blob(["x"], { type: "x/y" }), { sha256: crypto.createHash("sha256").update("y").digest("base64") })), await seen(() => ctx.storage.getUrl(undefined))],
  vector: async (ctx) => { await ctx.runMutation(N.vector, { tag: "node" }); const rs = await ctx.vectorSearch("vectors", "by_e", { vector: [1, 0, 0], limit: 2, filter: (q: any) => q.eq("tag", "node") }); return rs.map((r: any) => [r._id, Math.round(r._score * 1000)]); },
  vectorBad: async (ctx) => [await seen(() => ctx.vectorSearch("vectors", "nope", { vector: [1, 0, 0] })), await seen(() => ctx.vectorSearch("nope", "by_e", { vector: [1, 0, 0] })), await seen(() => ctx.vectorSearch("vectors", "by_e", { vector: [1] })), await seen(() => ctx.vectorSearch("vectors", "by_e", { vector: [1, 0, 0], limit: 1000 })), await seen(() => ctx.vectorSearch("vectors", "by_e", {}))],
  name: () => [getFunctionName(N.read), getFunctionName(api.nodeActs.give)],
  meta: async (ctx) => [await seen(() => ctx.meta?.getFunctionMetadata?.()), await seen(() => ctx.meta?.getDeploymentMetadata?.()), await seen(async () => { const m = await ctx.meta?.getRequestMetadata?.(); return m && { ...m, requestId: typeof m.requestId, ip: typeof m.ip, userAgent: m.userAgent, authToken: typeof m.authToken }; })],
  fetches: async () => { const r = await fetch(process.env.NODE_ECHO + "/echo", { method: "POST", body: "hi", headers: { "x-test": "1" } }); return [r.status, await r.json(), (await fetch(process.env.NODE_ECHO + "/redirect")).url.endsWith("/json"), (await fetch(process.env.NODE_ECHO + "/none")).status, await seen(fetch("http://127.0.0.1:1/")), await seen(fetch("nope:"))]; },
  aborted: () => seen(fetch(process.env.NODE_ECHO + "/slow", { signal: AbortSignal.timeout(50) })),
  syscalls: async () => { const raw = (op: string, a: any) => seen(async () => JSON.parse(await Convex.asyncSyscall(op, JSON.stringify(a)))); const out: any[] = []; for (const [op, a] of [["1.0/nope", {}], ["1.0/get", { id: "x" }], ["1.0/queryStream", {}], ["1.0/insert", {}], ["1.0/schedule", {}], ["1.0/actions/query", {}], ["1.0/actions/schedule", {}], ["1.0/actions/cancel_job", {}], ["1.0/actions/vectorSearch", {}], ["1.0/storageGetUrl", {}], ["1.0/createFunctionHandle", {}], ["1.0/actions/nope", {}]] as const) out.push([op, await raw(op, a)]); return [...out, await seen(() => Convex.syscall("1.0/queryCleanup", "{}")), await seen(() => Convex.jsSyscall("storage/nope", {})), Object.keys(Convex).sort()]; },
  many: async (ctx) => { const rs = await Promise.all(Array.from({ length: 1005 }, () => seen(ctx.runQuery(api.nodeFar.peek, { name: "none" })))); return [rs.filter((r) => "ok" in r).length, rs.find((r) => !("ok" in r))]; },
  signs: async (ctx) => [await seen(() => ctx.auth.signJwt?.({ claims: { a: 1 }, expiresInSeconds: 60 }).then((t: any) => typeof t)), await seen(() => Convex.asyncSyscall("1.0/createServiceToken", "{}")), await seen(() => Convex.asyncSyscall("1.0/getServiceUrl", "{}"))],
};
export const call = action({ args: { kind: v.string() }, handler: (ctx, a): Promise<any> => calling[a.kind](ctx) });
export const callKinds = action({ args: {}, handler: () => Object.keys(calling) });

// The headers of a call back into the deployment, for a scenario to make such calls by itself.
export const borrow = action({
  args: { ms: v.optional(v.number()) },
  handler: async (ctx, { ms }): Promise<any> => {
    const real = globalThis.fetch;
    let headers: any = null;
    globalThis.fetch = ((url: any, init: any) => { headers ??= Object.fromEntries(new Headers(init?.headers).entries()); return real(url, init); }) as any;
    try { await ctx.runQuery(N.read, { name: "x" }); } finally { globalThis.fetch = real; }
    if (ms) await new Promise((r) => setTimeout(r, ms));
    return headers;
  },
});

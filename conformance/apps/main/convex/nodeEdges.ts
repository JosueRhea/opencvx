"use node";
// Rare things that actions in Node.js do: files without a type, sockets, streams, what is left when they end.
import { action } from "./_generated/server";
import { v } from "convex/values";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import http2 from "node:http2";
import { fork, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const seen = async (f: () => any) => { try { return { ok: await f() }; } catch (e: any) { return { name: e?.name, message: e?.message, code: e?.code ?? null, cause: e?.cause?.code ?? null }; } };
const file = async (ctx: any, blob: Blob, options?: any) => {
  const id = await ctx.storage.store(blob, options), got = await ctx.storage.get(id), about = await ctx.storage.getMetadata(id);
  await ctx.storage.delete(id);
  return [got.type, got.size, await got.text(), about.contentType, about.size];
};
const edges: Record<string, (ctx: any) => any> = {
  untyped: (ctx) => seen(() => file(ctx, new Blob(["x"]))),
  empty: (ctx) => seen(() => file(ctx, new Blob([], { type: "text/plain" }))),
  oddType: (ctx) => seen(() => file(ctx, new Blob(["x"], { type: "no type at all" }))),
  charset: (ctx) => seen(() => file(ctx, new Blob(["é"], { type: "text/html; charset=UTF-8" }))),
  large: async (ctx) => { const [, size, text] = await file(ctx, new Blob(["0123456789".repeat(300000)], { type: "a/b" })); return [size, text.length, text.slice(-3)]; },
  slice: (ctx) => seen(() => file(ctx, new Blob(["abcdef"], { type: "a/b" }).slice(1, 3, "c/d"))),
  parallel: async (ctx) => (await Promise.all(Array.from({ length: 8 }, (_, i) => file(ctx, new Blob([`f${i}`], { type: "a/b" }))))).map((x) => x[2]),
  wrongDigest: (ctx) => seen(() => file(ctx, new Blob(["x"], { type: "a/b" }), { sha256: "AAAA" })),
  otherDigest: (ctx) => seen(() => file(ctx, new Blob(["x"], { type: "a/b" }), { sha256: "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=" })),
  tcp: async () => { const s = net.createServer((c) => c.end("hello")); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); const text = await new Promise((r) => { let t = ""; net.connect((s.address() as any).port, "127.0.0.1").on("data", (b) => (t += b)).on("close", () => r(t)); }); s.close(); return text; },
  udp: async () => { const s = dgram.createSocket("udp4"); await new Promise<void>((r) => s.bind(0, "127.0.0.1", r)); const got = new Promise((r) => s.once("message", (m) => r(m.toString()))); s.send("ping", s.address().port, "127.0.0.1"); const text = await got; s.close(); return text; },
  unix: async () => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "u")), "s"), s = net.createServer((c) => c.end("here")); await new Promise<void>((r) => s.listen(f, r)); const text = await new Promise((r) => { let t = ""; net.connect(f).on("data", (b) => (t += b)).on("close", () => r(t)); }); s.close(); return text; },
  http2: async () => { const s = http2.createServer((_, r) => r.end("two")); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); const c = http2.connect(`http://127.0.0.1:${(s.address() as any).port}`); const text = await new Promise((r) => { let t = ""; c.request({ ":path": "/" }).on("data", (b) => (t += b)).on("end", () => r(t)); }); c.close(); s.close(); return text; },
  localhost: async () => (await promisify(dns.lookup)("localhost", { family: 4 })).address,
  refused: () => seen(() => fetch("http://127.0.0.1:1/")),
  unknownHost: () => seen(() => fetch("http://no-such-host.invalid/")),
  badUrl: () => seen(() => fetch("nonsense")),
  stdout: () => { process.stdout.write("straight out\n"); process.stderr.write("straight err\n"); return [typeof process.stdout.write, process.stdout.isTTY ?? null]; },
  options: () => [process.env.NODE_OPTIONS ?? null, process.execArgv.includes("--require")],
  shell: () => spawnSync("/bin/sh", ["-c", "echo $((40 + 2)); echo wrong >&2; exit 3"], { encoding: "utf8" }).status,
  forked: async () => { const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "f")), "a.cjs"); fs.writeFileSync(f, "process.on('message', (m) => { process.send(m * 2); process.disconnect(); });"); const p = fork(f); p.send(21); return await new Promise((r) => p.once("message", r)); },
  binding: () => typeof (process as any).binding,
  symbol: () => Symbol("x") as any,
  bigReturn: () => 2n ** 70n as any,
  cyclic: () => { const a: any = {}; a.a = a; return a; },
  classy: () => new (class Point { x = 1; })() as any,
  map: () => new Map([["a", 1]]) as any,
  proto: () => JSON.parse('{"__proto__": 1, "$a": 2}'),
  dollar: () => ({ $a: 2 }),
  undefinedField: () => ({ a: undefined, b: 1 }),
  frozen: () => Object.freeze({ a: Object.freeze([1]) }),
  getter: () => ({ get a() { return 5; } }),
};
export const edge = action({ args: { kind: v.string() }, handler: (ctx, a): Promise<any> => edges[a.kind](ctx) });
export const kinds = action({ args: {}, handler: () => Object.keys(edges) });

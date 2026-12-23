// Talks to the server below `ctx`: what the official library sends, with parts of it replaced.
import { query, mutation, action } from "./_generated/server";
import { api } from "./_generated/api";
import { v } from "convex/values";

const G = globalThis as any;
const args = { seed: v.number(), rounds: v.number(), forge: v.boolean() };
const JUNK: any[] = [null, true, 0, -1, 1.5, 1e308, 2 ** 53, -(2 ** 63), 18446744073709551616, "", "a", "\u0000", "é\ud800", "_id", "__proto__", "x".repeat(5000), [], {}, [[]], [null], { $integer: "AAAAAAAAAIA=" }, { $integer: "A" }, { $float: "AAAAAAAA+H8=" }, { $float: 1 }, { $bytes: "=" }, { $bytes: "AA==" }, { $undefined: null }, { $x: 1 }, { $eq: [{ $field: "box" }, { $literal: 1 }] }, { $and: [] }, { $and: {} }, { $not: null }, { $neg: { $literal: "a" } }, { $div: [{ $literal: 1 }, { $literal: { $integer: "AAAAAAAAAAA=" } }] }, { type: "Range", indexName: "notes.by_box", range: [], order: "asc" }, { type: "FullTableScan", tableName: "notes", order: null }, { type: "Gt", fieldPath: "box", value: 1 }, { limit: -1 }, { limit: 1e30 }, { filter: {} }];

const maker = (seed: number) => {
  let s = seed >>> 0;
  const next = (n: number) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 8) % n; };
  const twist = (x: any, depth = 0): any => {
    if (next(6) === 0) return JUNK[next(JUNK.length)];
    if (typeof x === "string") {
      if (next(3)) return x;
      const at = next(x.length + 1);
      return x.slice(0, at) + ["", "\u0000", "z", "0", "é", ".", "/", ":", x][next(9)] + x.slice(at + next(3));
    }
    if (typeof x === "number") return next(3) ? x : [x + 1, -x, x * 1e9, x + 0.5][next(4)];
    if (Array.isArray(x)) { const y = x.map((i) => twist(i, depth + 1)); if (next(8) === 0) y.push(JUNK[next(JUNK.length)]); return y; }
    if (x && typeof x === "object") {
      const y: any = {};
      for (const k of Object.keys(x)) if (next(12)) y[next(30) ? k : "" + JUNK[next(JUNK.length)]] = next(2) ? twist(x[k], depth + 1) : x[k];
      return y;
    }
    return x;
  };
  return { next, twist };
};

const run = async (ops: [string, string][], seed: number, rounds: number, forge: boolean) => {
  const { next, twist } = maker(seed);
  for (let i = 0; i < rounds; i++) {
    const [op, text] = ops[next(ops.length)];
    let sent = JSON.stringify(twist(JSON.parse(text)));
    if (next(40) === 0) sent = "[".repeat(3000);
    try {
      if (forge && next(2)) {
        // A message of the runtime itself, as wrong as a function can make it.
        const m = twist({ t: ["sys", "stream", "cleanup", "log", "head", "part", "end", "more", "identity", "full"][next(10)], id: next(9), op, args: sent, blob: 0, vars: ["A"], level: "LOG", text: "x", status: 200, headers: [["a", "b"]], size: 1 });
        if (m?.t === "done") continue;
        (Object.prototype as any).toJSON = function () { return this && this.t ? m : this; };
        try { console.log("x"); } finally { delete (Object.prototype as any).toJSON; }
        continue;
      }
      if (op === "1.0/queryStream" || op === "1.0/queryCleanup") G.Convex.syscall(op, sent);
      else await Promise.race([G.Convex.asyncSyscall(op, sent), new Promise((r) => (i % 8 === 0 || forge) && r(0))]);
    } catch {}
  }
  return "through";
};

const record = async (work: () => Promise<void>) => {
  const { syscall, asyncSyscall } = G.Convex, ops: [string, string][] = [];
  G.Convex.syscall = (op: string, a: string) => (ops.push([op, a]), syscall(op, a));
  G.Convex.asyncSyscall = (op: string, a: string) => (ops.push([op, a]), asyncSyscall(op, a));
  try { await work(); } finally { Object.assign(G.Convex, { syscall, asyncSyscall }); }
  return ops;
};
const reads = async (ctx: any) => {
  const q = () => ctx.db.query("notes").withIndex("by_box", (q: any) => q.gte("box", "a").lt("box", "z"));
  const d = await ctx.db.query("notes").first();
  await ctx.db.get(d._id);
  await q().filter((q: any) => q.and(q.eq(q.field("body"), 1), q.gt(q.add(q.field("_creationTime"), 1), 5))).order("desc").take(2);
  const page = await q().paginate({ numItems: 2, cursor: null });
  await q().paginate({ numItems: 2, cursor: page.continueCursor, endCursor: null, maximumRowsRead: 5 }).catch(() => null);
  await ctx.db.system.query("_scheduled_functions").take(1);
  await ctx.auth.getUserIdentity();
  await ctx.runQuery(api.work.list, { box: "nobody" });
  await ctx.storage.getUrl("kg2a").catch(() => null);
  return d;
};

export const q = query({ args, handler: async (ctx, a) => run(await record(async () => { await reads(ctx); }), a.seed, a.rounds, a.forge) });
export const m = mutation({ args, handler: async (ctx, a) => {
  const ops = await record(async () => {
    const d = await reads(ctx);
    const id = await ctx.db.insert("notes", { box: "h", body: { a: [1, 2n, new ArrayBuffer(3)] } });
    await ctx.db.patch(id, { body: 1 });
    await ctx.db.replace(id, { box: "h", body: d.body });
    await ctx.db.delete(id);
    const job = await ctx.scheduler.runAfter(1e8, api.work.put, { box: "h", body: 1 });
    await ctx.scheduler.cancel(job);
    await ctx.runMutation(api.work.poke, { box: "h", body: 2 });
    await ctx.storage.generateUploadUrl();
  });
  await run(ops, a.seed, a.rounds, a.forge);
  throw new Error("through");
} });
export const a = action({ args, handler: async (ctx, a) => run(await record(async () => {
  await ctx.runQuery(api.work.list, { box: "nobody" });
  await ctx.runMutation(api.work.poke, { box: "h", body: 2 });
  await ctx.runAction(api.work.wait, { ms: 0 });
  const job = await ctx.scheduler.runAfter(1e8, api.work.put, { box: "h", body: 1 });
  await ctx.scheduler.cancel(job);
  await ctx.storage.getUrl("kg2a").catch(() => null);
  await ctx.auth.getUserIdentity();
}), a.seed, a.rounds, a.forge) });
// Imports a private key and signs with it.
export const rsa = query({ args: { format: v.string(), key: v.any() }, handler: async (_, { format, key }) => {
  const name = "RSASSA-PKCS1-v1_5";
  const k = await crypto.subtle.importKey(format as any, key, { name, hash: "SHA-256" }, true, ["sign"]);
  return (await crypto.subtle.sign(name, k, new Uint8Array(3))).byteLength;
} });
const kinds = Array.from({ length: 200 }, (_, i) => v.object({ kind: v.literal(`k${i}`), a: v.any() }));
export const member = query({ args: { x: v.union(...kinds) }, handler: () => 1 });
export const anything = query({ args: { x: v.any() }, handler: () => 1 });

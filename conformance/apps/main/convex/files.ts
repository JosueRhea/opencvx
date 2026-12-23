import "./trace";
import { query, mutation, action } from "./_generated/server";
import { v } from "convex/values";

declare const Convex: any;
const said = (e: any) => ({ name: e.name, message: e.message.replace(/\[Request ID: \w+\] /, ""), data: e.data });

// Runs steps against `ctx.storage`, one after the other. A step's failure is its result.
async function run(ctx: any, steps: any[]) {
  const out: any[] = [];
  for (const [op, ...a] of steps) {
    try {
      if (op === "getUrl" || op === "getMetadata" || op === "delete") out.push((await ctx.storage[op](a[0])) ?? null);
      else if (op === "generateUploadUrl") out.push(await ctx.storage.generateUploadUrl());
      else if (op === "store") out.push(await ctx.storage.store(new Blob(a[0], a[1] === null ? undefined : { type: a[1] }), a[2]));
      else if (op === "storeWrong") out.push(await ctx.storage.store(a[0]));
      else if (op === "storeBig") out.push(await ctx.storage.store(new Blob([new Uint8Array(a[0]).fill(65)])));
      else if (op === "get" || op === "getText") {
        const b = await ctx.storage.get(op === "getText" ? out[a[0]] : a[0]);
        out.push(b && { isBlob: b instanceof Blob, size: b.size, type: b.type, text: b.size < 2000 ? await b.text() : (await b.arrayBuffer()).byteLength });
      } else if (op === "delOf") out.push((await ctx.storage.delete(out[a[0]])) ?? null);
      else if (op === "metaOf") out.push([await ctx.storage.getMetadata(out[a[0]]), ctx.db ? await ctx.db.system.get(out[a[0]]) : null]);
      else if (op === "sys") out.push(JSON.parse(await Convex.asyncSyscall(a[0], a[1])));
      else if (op === "list") out.push(await ctx.db.system.query("_storage").collect());
      else if (op === "throw") throw Object.assign(new Error("stop here"), { stop: true });
      else throw new Error(`no such step ${op}`);
    } catch (e: any) {
      if (e.stop) throw e;
      out.push(said(e));
    }
  }
  return out;
}
const args = { steps: v.array(v.any()) };
export const q = query({ args, handler: (ctx, { steps }) => run(ctx, steps) });
export const m = mutation({ args, handler: (ctx, { steps }) => run(ctx, steps) });
export const a = action({ args, handler: (ctx, { steps }) => run(ctx, steps) });

export const tables = query({
  args: { names: v.array(v.string()) },
  handler: async (ctx, { names }) => Object.fromEntries(await Promise.all(names.map(async (n) => [n, await ctx.db.query(n as any).collect()]))),
});
export const insert = mutation({ args: { table: v.string(), docs: v.array(v.any()) }, handler: async (ctx, { table, docs }) => { const ids = []; for (const d of docs) ids.push(await ctx.db.insert(table as any, d)); return ids; } });
export const clear = mutation({ args: { names: v.array(v.string()) }, handler: async (ctx, { names }) => { for (const n of names) for (const d of await ctx.db.query(n as any).collect()) await ctx.db.delete(d._id); } });
export const byKey = query({ args: { table: v.string(), index: v.string(), field: v.string(), value: v.any() }, handler: (ctx, a) => ctx.db.query(a.table as any).withIndex(a.index as any, (x: any) => x.eq(a.field, a.value)).collect() });

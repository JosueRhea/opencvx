// Light work and noise.
import { query, mutation, action, internalMutation } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { v } from "convex/values";

export const one = query({ args: { x: v.optional(v.any()) }, handler: () => 1 });
export const put = mutation({ args: { box: v.string(), body: v.any() }, handler: (ctx, a) => ctx.db.insert("notes", a) });
// One document per box, changed in place.
export const poke = mutation({
  args: { box: v.string(), body: v.any() },
  handler: async (ctx, a) => {
    const d = await ctx.db.query("notes").withIndex("by_box", (q) => q.eq("box", a.box)).first();
    if (d) await ctx.db.patch(d._id, a);
    else await ctx.db.insert("notes", a);
  },
});
export const list = query({ args: { box: v.string() }, handler: async (ctx, { box }) => (await ctx.db.query("notes").withIndex("by_box", (q) => q.eq("box", box)).collect()).map((d) => d.body) });
export const get = query({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.db.get(id as any) });
export const page = query({ args: { box: v.string(), paginationOpts: v.any() }, handler: (ctx, { box, paginationOpts }) => ctx.db.query("notes").withIndex("by_box", (q) => q.eq("box", box)).paginate(paginationOpts) });
export const all = query({ args: {}, handler: async (ctx) => (await ctx.db.query("notes").collect()).map((d) => [d._id, d.box, d.body]) });

const spin = (ms: number) => { let x = 0; for (let i = 0; i < ms * 3e5; i++) x = (x * 31 + i) | 0; return x; };
export const burn = query({ args: { ms: v.number(), salt: v.any() }, handler: (_, { ms }) => spin(ms) });
export const burnThenPut = mutation({ args: { ms: v.number(), box: v.string() }, handler: async (ctx, { ms, box }) => { spin(ms); await ctx.db.insert("notes", { box, body: "burnt" }); } });
export const flood = mutation({ args: { box: v.string(), rows: v.number(), size: v.number() }, handler: async (ctx, { box, rows, size }) => { const body = "x".repeat(size); for (let i = 0; i < rows; i++) await ctx.db.insert("notes", { box, body }); } });
export const wait = action({ args: { ms: v.number() }, handler: async (_, { ms }) => { await new Promise((r) => setTimeout(r, ms)); return 1; } });
export const burnAction = action({ args: { ms: v.number() }, handler: (_, { ms }) => spin(ms) });
export const hidden = internalMutation({ args: { box: v.string() }, handler: async (ctx, { box }) => { await ctx.db.insert("notes", { box, body: "hidden" }); } });
export const waitThenPut = action({ args: { ms: v.number(), box: v.string() }, handler: async (ctx, { ms, box }) => { await new Promise((r) => setTimeout(r, ms)); await ctx.runMutation(internal.work.hidden, { box }); return await ctx.runQuery(api.work.list, { box }); } });
export const fetchIt = action({ args: { url: v.string() }, handler: async (_, { url }) => { const r = await fetch(url); return [r.status, await r.text()]; } });
// Holds on to answers without reading them.
export const hoard = action({ args: { url: v.string(), times: v.number(), mb: v.number() }, handler: async (_, { url, times, mb }) => {
  const kept = [];
  for (let i = 0; i < times; i++) kept.push(await fetch(url, { method: "POST", body: new Uint8Array(mb << 20).fill(i + 1) }));
  await new Promise((r) => setTimeout(r, 3000));
  return kept.length;
} });
export const later = mutation({ args: { ms: v.number(), box: v.string(), after: v.number() }, handler: async (ctx, { ms, box, after }) => { await ctx.scheduler.runAfter(after, api.work.waitThenPut, { ms, box }); } });
export const jobs = query({ args: {}, handler: (ctx) => ctx.db.system.query("_scheduled_functions").collect() });
export const remove = mutation({ args: { id: v.id("notes") }, handler: (ctx, { id }) => ctx.db.delete(id) });

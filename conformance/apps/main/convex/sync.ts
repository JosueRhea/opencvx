import "./trace";
import { query, mutation, action, internalQuery, internalMutation } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";

// Every call that takes effect leaves one row, so running a request twice shows.
export const add = mutation({
  args: { box: v.string(), item: v.any(), spin: v.optional(v.number()), fail: v.optional(v.boolean()) },
  handler: async (ctx, { box, item, spin, fail }) => {
    console.log("adding", item);
    let x = 0;
    for (let i = 0; i < (spin ?? 0) * 1e6; i++) x = (x * 31 + i) | 0;
    await ctx.db.insert("syncItems", { box, item });
    if (fail) throw new Error("add failed");
    return (await ctx.db.query("syncItems").withIndex("by_box", (q) => q.eq("box", box)).collect()).length;
  },
});
export const list = query({
  args: { box: v.string() },
  handler: async (ctx, { box }) => (await ctx.db.query("syncItems").withIndex("by_box", (q) => q.eq("box", box)).collect()).map((d) => d.item),
});
// Reruns whenever the box changes, but nearly always answers the same.
export const isEmpty = query({
  args: { box: v.string() },
  handler: async (ctx, { box }) => (await ctx.db.query("syncItems").withIndex("by_box", (q) => q.eq("box", box)).collect()).length === 0,
});
export const page = query({
  args: { box: v.string(), paginationOpts: v.any() },
  handler: async (ctx, { box, paginationOpts }) => {
    const r = await ctx.db.query("syncItems").withIndex("by_box", (q) => q.eq("box", box)).paginate(paginationOpts);
    return { items: r.page.map((d) => d.item), done: r.isDone };
  },
});
export const drop = mutation({
  args: { box: v.string(), item: v.any() },
  handler: async (ctx, { box, item }) => {
    for (const d of await ctx.db.query("syncItems").withIndex("by_box", (q) => q.eq("box", box)).collect()) if (d.item === item) await ctx.db.delete(d._id);
  },
});
export const peek = mutation({
  args: { box: v.string() },
  handler: async (ctx, { box }) => (await ctx.db.query("syncItems").withIndex("by_box", (q) => q.eq("box", box)).collect()).length,
});
export const big = query({ args: { size: v.number(), fill: v.string() }, handler: (_, { size, fill }) => fill.repeat(size) });
export const who = query({ args: {}, handler: async (ctx) => await ctx.auth.getUserIdentity() });
export const whoM = mutation({ args: {}, handler: async (ctx) => (await ctx.auth.getUserIdentity())?.subject ?? null });
export const hidden = internalQuery({ args: {}, handler: () => "internal" });
export const hiddenAdd = internalMutation({ args: { box: v.string() }, handler: async (ctx, { box }) => { await ctx.db.insert("syncItems", { box, item: "hidden" }); } });
export const waitThenAdd = action({
  args: { box: v.string(), item: v.any(), ms: v.number() },
  handler: async (ctx, { box, item, ms }) => {
    await new Promise((r) => setTimeout(r, ms));
    await ctx.runMutation(internal.sync.hiddenAdd, { box });
    return item;
  },
});
// One document per box, changed in place: what conformance/lib/sync-load.mjs measures with.
export const poke = mutation({
  args: { box: v.string(), item: v.any() },
  handler: async (ctx, { box, item }) => {
    const d = await ctx.db.query("syncItems").withIndex("by_box", (q) => q.eq("box", box)).first();
    if (d) await ctx.db.patch(d._id, { item });
    else await ctx.db.insert("syncItems", { box, item });
  },
});

// For lib/sched-nodes.mjs: many jobs, each of which leaves one document every time it runs.
import { query, mutation, internalMutation, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";

export const once = internalMutation({ args: { key: v.string(), i: v.number() }, handler: async (ctx, { key, i }) => { await ctx.db.insert("anything", { k: key, v: [i, Date.now()] }); } });
export const act = internalAction({ args: { key: v.string(), i: v.number() }, handler: async (ctx, a) => { await ctx.runMutation(internal.schedNodes.once, a); await new Promise((r) => setTimeout(r, 100)); await ctx.runMutation(internal.schedNodes.once, { key: a.key + " end", i: a.i }); } });
export const nothing = internalMutation({ args: { pad: v.string() }, handler: () => null });
export const many = mutation({
  args: { key: v.string(), from: v.number(), n: v.number(), kind: v.string(), ms: v.number(), spread: v.number() },
  handler: async (ctx, { key, from, n, kind, ms: least, spread }) => {
    for (let i = from; i < from + n; i++) {
      const ms = least + ((i * 7919) % 1000) * spread;
      if (kind === "nothing") await ctx.scheduler.runAfter(ms, internal.schedNodes.nothing, { pad: "" });
      else await ctx.scheduler.runAfter(ms, kind === "act" ? internal.schedNodes.act : internal.schedNodes.once, { key, i });
    }
    return Date.now() + least;
  },
});
export const seen = query({ args: { key: v.string(), after: v.number() }, handler: async (ctx, { key, after }) => (await ctx.db.query("anything").withIndex("by_k_v", (q) => q.eq("k", key)).order("asc").take(8000)).filter((d) => d._creationTime > after).map((d) => d.v) });
export const states = query({ args: { cursor: v.union(v.string(), v.null()) }, handler: async (ctx, { cursor }) => { const p = await ctx.db.system.query("_scheduled_functions").paginate({ cursor, numItems: 1000 }); return { cursor: p.continueCursor, done: p.isDone, page: p.page.map((d) => [d.name, d.state.kind, d.state.kind === "failed" ? d.state.error : "", (d.args[0] as any)?.key ?? null, (d.args[0] as any)?.i ?? null]) }; } });

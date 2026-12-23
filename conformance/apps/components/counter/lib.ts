import { query, mutation, action, internalMutation } from "./_generated/server";
import { components, api } from "./_generated/api";
import { ConvexError, v } from "convex/values";

const { inner } = components as any;
export const add = mutation({ args: { n: v.number() }, returns: v.number(), handler: async (ctx, { n }) => { await ctx.db.insert("counts", { n }); return (await ctx.db.query("counts").collect()).length; } });
export const list = query({ args: {}, handler: async (ctx) => (await ctx.db.query("counts").withIndex("by_n").collect()).map((d) => d.n) });
export const page = query({ args: { paginationOpts: v.any() }, handler: (ctx, a) => ctx.db.query("counts").paginate(a.paginationOpts) });
export const addThenThrow = mutation({ args: { n: v.number() }, handler: async (ctx, { n }) => { await ctx.db.insert("counts", { n }); throw new ConvexError({ code: "INSIDE" }); } });
export const hidden = internalMutation({ args: {}, handler: () => "hidden" });
export const returnsBad = mutation({ args: {}, returns: v.string(), handler: () => 5 as any });
export const env = query({ args: {}, handler: () => ({ mode: process.env.MODE ?? null, fromApp: process.env.FROM_APP ?? null, extra: process.env.EXTRA ?? null, shared: process.env.SHARED ?? null, cloud: typeof process.env.CONVEX_CLOUD_URL }) });
export const viaInner = query({ args: {}, handler: async (ctx) => [await ctx.runQuery(inner.lib.list, {}), await ctx.runQuery(inner.lib.outer, {})] });
export const act = action({ args: { x: v.number() }, handler: async (ctx, { x }) => [x, await ctx.runMutation(api.lib.add, { n: x }), await ctx.runMutation(inner.lib.add, {})] });
export const callBack = action({ args: { handle: v.string() }, handler: async (ctx, a) => await ctx.runMutation(a.handle as any, { from: "component" }) });

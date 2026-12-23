import { action, mutation, query } from "./_generated/server";
import { api } from "./_generated/api";
import { v } from "convex/values";
// Functions that come close to a limit.
const deep = (n: number): any => (n ? { a: deep(n - 1) } : 1);
export const clear = mutation({ args: {}, handler: async (ctx) => { for (const d of await ctx.db.query("realLimits").take(8)) await ctx.db.delete(d._id); return (await ctx.db.query("realLimits").first()) === null; } });
export const big = mutation({ args: { size: v.number(), n: v.number(), fail: v.boolean() }, handler: async (ctx, { size, n, fail }) => {
  for (let i = 0; i < n; i++) await ctx.db.insert("realLimits", { k: i, x: "x".repeat(size) });
  if (fail) throw new Error("no");
} });
export const nested = mutation({ args: { n: v.number() }, handler: async (ctx, { n }) => { await ctx.db.insert("realLimits", { k: 0, x: deep(n) }); } });
export const patched = mutation({ args: {}, handler: async (ctx) => { const id = await ctx.db.insert("realLimits", { k: 0, x: "" }); await ctx.db.patch(id, { x: "x".repeat(900_000) }); await ctx.db.patch(id, { x: "" }); } });
export const all = query({ args: {}, handler: async (ctx) => (await ctx.db.query("realLimits").collect()).length });
export const looks = query({ args: { n: v.number() }, handler: async (ctx, { n }) => { const all = []; for (let i = 0; i < n; i++) all.push(ctx.db.query("realLimits").withIndex("by_k", (q) => q.eq("k", -1 - i)).first()); await Promise.all(all); } });
export const large = query({ args: { n: v.number() }, handler: async (_, { n }) => "x".repeat(n) });
export const given = query({ args: { x: v.string() }, handler: async (_, { x }) => x.length });
export const around = mutation({ args: {}, handler: async (ctx) => {
  console.log("before");
  await ctx.runMutation(api.realLimits.big, { size: 900_000, n: 1, fail: false });
  try { await ctx.runMutation(api.realLimits.big, { size: 900_000, n: 1, fail: true }); } catch {}
  console.log("after");
  return (await ctx.runQuery(api.realLimits.large, { n: 14_000_000 })).length;
} });
export const acts = action({ args: { x: v.string(), n: v.number() }, handler: async (_, { x, n }) => { console.log("in", x.length); return "x".repeat(n); } });

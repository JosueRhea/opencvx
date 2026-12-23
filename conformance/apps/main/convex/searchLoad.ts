// What conformance/search-perf.mjs measures with. The documents are made here so that nobody has to send them.
import { mutation, action } from "./_generated/server";
import { v } from "convex/values";

// Words like those of a language: a few are everywhere and most are rare.
const word = () => "w" + Math.floor(50000 * Math.random() ** 4).toString(36);
const vector = () => Array.from({ length: 1536 }, () => Math.random() - 0.5);

export const texts = mutation({ args: { from: v.number(), count: v.number(), words: v.number() }, handler: async (ctx, a) => {
  for (let i = 0; i < a.count; i++) await ctx.db.insert("searchDocs", { n: a.from + i, text: Array.from({ length: a.words }, word).join(" "), lang: i % 10 ? "en" : "de" });
} });
export const vectors = mutation({ args: { from: v.number(), count: v.number() }, handler: async (ctx, a) => {
  for (let i = 0; i < a.count; i++) await ctx.db.insert("searchVecs", { n: a.from + i, large: vector(), tag: i % 10 ? "a" : "b" });
} });
export const near = action({ args: { tag: v.optional(v.string()) }, handler: async (ctx, a) => {
  const from = Date.now();
  const r = await ctx.vectorSearch("searchVecs", "by_large", { vector: vector(), limit: 10, ...(a.tag ? { filter: (q: any) => q.eq("tag", a.tag) } : {}) });
  return [r.length, Date.now() - from];
} });
export const nothing = action({ args: {}, handler: async () => vector().length });

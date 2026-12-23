// System calls as they are, and a look at what a transaction has used.
import { v } from "convex/values";
import { action, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { constant } from "./finishFar";

const raw = async (op: string, args: any) => {
  try {
    return JSON.parse(await (globalThis as any).Convex.asyncSyscall(op, JSON.stringify(args)));
  } catch (e: any) {
    return `${e.name}: ${e.message}`;
  }
};
const asked = { op: v.string(), args: v.any() };
export const askQ = query({ args: asked, handler: (_, a) => raw(a.op, a.args) });
export const askM = mutation({ args: asked, handler: (_, a) => raw(a.op, a.args) });
// For values that JavaScript would not write back the way they came.
export const insertText = mutation({ args: { text: v.string() }, handler: (_, a) => (globalThis as any).Convex.asyncSyscall("1.0/insert", a.text) });
export const askA = action({ args: asked, handler: (_, a) => raw(a.op, a.args) });

const used = async (ctx: any) => (await ctx.meta.getTransactionMetrics()).databaseQueries.used;
export const near = internalQuery({ args: {}, handler: async () => constant });
export const counts = query({
  args: {},
  handler: async (ctx: any): Promise<any> => {
    const out: any = { start: await used(ctx) };
    void process.env.FINISH_NOT_SET;
    out.variable = await used(ctx);
    void process.env.FINISH_NOT_SET;
    out.again = await used(ctx);
    void process.env.CONVEX_CLOUD_URL;
    out.builtin = await used(ctx);
    await ctx.runQuery(internal.finish.near, {});
    out.nested = await used(ctx);
    await ctx.runQuery(internal.finishFar.far, {});
    out.other = await used(ctx);
    await ctx.runQuery(internal.finishFar.far, {});
    out.otherAgain = await used(ctx);
    return out;
  },
});

// Everything that a remembered answer must notice, and what it must repeat.
export const again = query({
  args: { v: v.any(), fail: v.optional(v.boolean()), who: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    console.log("asked", a.v);
    if (a.fail) throw new Error("no luck");
    const c = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", "again")).unique();
    return { v: a.v, big: 5n, zero: -0, infinite: Infinity, bytes: new Uint8Array([1, 2]).buffer, count: c?.value ?? null, variable: process.env.FINISH_AGAIN ?? null, who: a.who ? ((await ctx.auth.getUserIdentity())?.name ?? null) : undefined };
  },
});

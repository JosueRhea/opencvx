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

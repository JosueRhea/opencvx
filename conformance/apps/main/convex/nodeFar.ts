// What the actions in Node.js call: functions of the default runtime.
import { query, mutation, action, internalQuery, internalMutation, internalAction, httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { v, ConvexError } from "convex/values";

export const add = internalMutation({
  args: { name: v.string(), by: v.number() },
  returns: v.number(),
  handler: async (ctx, { name, by }) => {
    const row = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).unique();
    const value = (row?.value ?? 0) + by;
    if (row) await ctx.db.patch(row._id, { value });
    else await ctx.db.insert("counters", { name, value });
    console.log("add", name, value);
    return value;
  },
});
export const read = internalQuery({ args: { name: v.string() }, handler: async (ctx, { name }) => { console.info("reading"); return (await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).unique())?.value ?? null; } });
export const peek = query({ args: { name: v.string() }, handler: async (ctx, { name }) => (await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).unique())?.value ?? null });
export const clear = mutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { for (const r of await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).collect()) await ctx.db.delete(r._id); } });
export const who = internalQuery({ args: {}, handler: async (ctx) => await ctx.auth.getUserIdentity() });
export const whoA = internalAction({ args: {}, handler: async (ctx) => (await ctx.auth.getUserIdentity())?.subject ?? null });
export const give = internalQuery({ args: { v: v.any() }, handler: (_, a) => a.v });
export const badReturn = internalQuery({ args: {}, returns: v.string(), handler: () => 5 as any });
const bad = (kind: string): never => { if (kind === "convex") throw new ConvexError({ code: 5n, list: ["a", null] }); throw new RangeError("far " + kind); };
export const failQ = internalQuery({ args: { kind: v.string() }, handler: (_, a): null => bad(a.kind) });
export const failM = internalMutation({ args: { kind: v.string() }, handler: async (ctx, a): Promise<null> => { await ctx.db.insert("counters", { name: "nodeFail", value: 1 }); return bad(a.kind); } });
export const failA = internalAction({ args: { kind: v.string() }, handler: async (_, a): Promise<null> => bad(a.kind) });
export const slow = internalAction({ args: { ms: v.number() }, handler: async (_, { ms }) => { await new Promise((r) => setTimeout(r, ms)); return ms; } });
// An action in Node.js called from the default runtime, and scheduled from a mutation.
export const callNode = action({ args: { v: v.any() }, handler: async (ctx, a): Promise<any> => ctx.runAction(internal.nodeActs.hidden, a) });
export const callNodeKind = action({ args: { kind: v.string() }, handler: async (ctx, a): Promise<any> => { try { return await ctx.runAction(internal.nodeErrors.inner, a); } catch (e: any) { return { name: e.name, message: e.message, data: e.data ?? null, convex: e instanceof ConvexError }; } } });
export const later = mutation({ args: { name: v.string(), by: v.number() }, handler: async (ctx, a) => await ctx.scheduler.runAfter(0, internal.nodeActs.bump, a) });
export const laterFails = mutation({ args: { kind: v.string() }, handler: async (ctx, a) => await ctx.scheduler.runAfter(0, internal.nodeErrors.inner, a) });
export const laterFar = mutation({ args: {}, handler: async (ctx) => await ctx.scheduler.runAfter(3600000, internal.nodeActs.hidden, { v: 1 }) });
export const job = query({ args: { id: v.id("_scheduled_functions") }, handler: async (ctx, { id }) => { const j = await ctx.db.system.get(id); return j && { name: j.name, args: j.args, state: j.state }; } });
export const jobs = query({ args: { name: v.string() }, handler: async (ctx, { name }) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j) => j.name.startsWith(name)).map((j) => ({ name: j.name, args: j.args, state: j.state.kind })) });
export const cancel = mutation({ args: { id: v.id("_scheduled_functions") }, handler: (ctx, { id }) => ctx.scheduler.cancel(id) });
export const vector = internalMutation({ args: { tag: v.string() }, handler: async (ctx, { tag }) => { for (const e of [[1, 0, 0], [0.6, 0.8, 0], [0, 0, 1]]) await ctx.db.insert("vectors", { tag, e }); } });
export const http = httpAction(async (ctx, r) => Response.json(await ctx.runAction(internal.nodeActs.hidden, { v: await r.text() })));

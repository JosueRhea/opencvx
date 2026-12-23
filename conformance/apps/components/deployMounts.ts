// Added to the main app by the deployComponents scenario, together with the components it uses.
import { query, mutation, action, internalMutation } from "./_generated/server";
import { components, internal, api } from "./_generated/api";
import { createFunctionHandle } from "convex/server";
import { v } from "convex/values";

const { first, second } = components as any;
const said = (e: any) => ({ name: e.name, message: e.message.replace(/\[Request ID: \w+\] /, ""), data: e.data });

export const bumpBoth = mutation({ args: {}, handler: async (ctx) => [await ctx.runMutation(first.lib.add, { n: 1 }), await ctx.runMutation(first.lib.add, { n: 2 }), await ctx.runMutation(second.lib.add, { n: 10 })] });
export const readBoth = query({ args: {}, handler: async (ctx) => [await ctx.runQuery(first.lib.list, {}), await ctx.runQuery(second.lib.list, {})] });
export const bumpThenFail = mutation({ args: {}, handler: async (ctx) => { await ctx.runMutation(first.lib.add, { n: 100 }); throw new Error("after the component"); } });
export const caught = mutation({ args: {}, handler: async (ctx) => { const e = await ctx.runMutation(first.lib.addThenThrow, { n: 1000 }).catch(said); return { e, list: await ctx.runQuery(first.lib.list, {}) }; } });
export const throwInside = mutation({ args: {}, handler: async (ctx) => { await ctx.runMutation(first.lib.addThenThrow, { n: 1000 }); } });
export const internalOfComponent = mutation({ args: {}, handler: async (ctx) => await ctx.runMutation(first.lib.hidden, {}) });
export const wrongArgs = mutation({ args: {}, handler: async (ctx) => await ctx.runMutation(first.lib.add, { n: "1" }) });
export const returnsBad = mutation({ args: {}, handler: async (ctx) => await ctx.runMutation(first.lib.returnsBad, {}) });
export const envs = query({ args: {}, handler: async (ctx) => [await ctx.runQuery(first.lib.env, {}), await ctx.runQuery(second.lib.env, {}), process.env.SHARED ?? null] });
export const paginated = query({ args: {}, handler: async (ctx) => { const r = await ctx.runQuery(first.lib.page, { paginationOpts: { numItems: 1, cursor: null } }); return [r.page.length, r.isDone]; } });
export const nested = query({ args: {}, handler: async (ctx) => await ctx.runQuery(first.lib.viaInner, {}) });
export const handles = query({ args: {}, handler: async (ctx) => { const h = await createFunctionHandle(first.lib.list); return [h.replace(/[0-9a-z]{31,37}/, "ID"), await ctx.runQuery(h as any, {})]; } });
export const act = action({ args: {}, handler: async (ctx) => [await ctx.runAction(first.lib.act, { x: 1 }), await ctx.runMutation(second.lib.add, { n: 7 }), await ctx.runQuery(second.lib.list, {})] });
export const note = internalMutation({ args: { from: v.string() }, handler: async (ctx, a) => { await ctx.db.insert("counters", { name: "note " + a.from, value: 1 }); return "noted"; } });
export const handleAcross = action({ args: {}, handler: async (ctx) => { const h = await createFunctionHandle(internal.deployMounts.note); return await ctx.runAction(first.lib.callBack, { handle: h }); } });
export const scheduled = action({ args: {}, handler: async (ctx) => { await ctx.scheduler.runAfter(0, second.lib.add, { n: 500 }); for (let i = 0; i < 50; i++) { const l = await ctx.runQuery(second.lib.list, {}); if (l.includes(500)) return l; await new Promise((r) => setTimeout(r, 50)); } return "never ran"; } });

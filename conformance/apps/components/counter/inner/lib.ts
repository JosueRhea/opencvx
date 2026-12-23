import { query, mutation } from "./_generated/server";
export const list = query({ args: {}, handler: async (ctx) => (await ctx.db.query("inside").collect()).length });
export const add = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("inside", { a: 1 }); return "added"; } });
export const outer = query({ args: {}, handler: () => process.env.OUTER ?? null });

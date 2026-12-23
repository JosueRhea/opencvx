// Things that name something in one deployment, for whoever tries them in another.
import { query, action, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { createFunctionHandle } from "convex/server";
import { v } from "convex/values";

export const secret = internalQuery({ args: { box: v.optional(v.string()) }, handler: async (ctx) => (await ctx.db.query("notes").collect()).map((d) => d.body) });
export const scrawl = internalMutation({ args: { box: v.string() }, handler: async (ctx, { box }) => { await ctx.db.insert("notes", { box, body: "graffiti" }); } });
export const make = query({ args: {}, handler: async () => [await createFunctionHandle(internal.handles.secret), await createFunctionHandle(internal.handles.scrawl)] });
export const use = action({
  args: { h: v.string(), box: v.string() },
  handler: async (ctx, { h, box }): Promise<any> => {
    const out: any[] = [];
    for (const f of [() => ctx.runQuery(h as any, { box }), () => ctx.runMutation(h as any, { box })]) out.push(await f().catch((e: any) => `! ${e.message}`));
    return out;
  },
});
export const store = action({ args: { text: v.string() }, handler: async (ctx, { text }) => { const id = await ctx.storage.store(new Blob([text])); return { id, url: await ctx.storage.getUrl(id) }; } });
export const file = action({
  args: { id: v.string(), kind: v.string() },
  handler: async (ctx, { id, kind }): Promise<any> => {
    if (kind === "url") return ctx.storage.getUrl(id as any);
    if (kind === "text") return (await ctx.storage.get(id as any))?.text() ?? null;
    return ctx.storage.delete(id as any);
  },
});
export const where = query({ args: {}, handler: async (ctx: any) => ({ url: process.env.CONVEX_CLOUD_URL, site: process.env.CONVEX_SITE_URL, name: (await ctx.meta?.getDeploymentMetadata?.())?.name }) });

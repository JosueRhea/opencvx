// What the `deploy` package's scenarios call: handles, metadata, environment.
import "./trace";
import { query, mutation, action } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { createFunctionHandle } from "convex/server";
import { v } from "convex/values";

export const handle = query({ args: {}, handler: async () => { const h = await createFunctionHandle(api.fns.echo); return { shape: h.replace(/[0-9a-z]{31,37}/, "ID"), same: h === (await createFunctionHandle(api.fns.echo)) }; } });
export const handleInternal = query({ args: {}, handler: async () => (await createFunctionHandle(internal.fns.secret)).startsWith("function://;") });
export const badHandle = query({ args: {}, handler: async () => await createFunctionHandle((api as any).fns.missing) });
export const viaHandle = mutation({ args: { name: v.string() }, handler: async (ctx, a) => { const h = await createFunctionHandle(api.db.bump); return [await ctx.runMutation(h, a), await ctx.runMutation(h, a)]; } });
export const actionHandle = action({ args: {}, handler: async (ctx) => { const h = await createFunctionHandle(api.fns.echo); return await ctx.runQuery(h, { v: "through a handle" }); } });
export const metaQuery = query({ args: {}, handler: async (ctx) => [await (ctx as any).meta.getFunctionMetadata(), await (ctx as any).meta.getDeploymentMetadata()] });
export const metaAction = action({ args: {}, handler: async (ctx) => [await (ctx as any).meta.getFunctionMetadata(), await (ctx as any).meta.getDeploymentMetadata()] });
export const urls = query({ args: {}, handler: () => [process.env.CONVEX_CLOUD_URL, process.env.CONVEX_SITE_URL] });

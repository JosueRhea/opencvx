import "./trace";
import { query, mutation, action, internalMutation, internalAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { v } from "convex/values";

export const mark = internalMutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => { await ctx.db.insert("counters", { name, value: 7 }); },
});
export const failJob = internalMutation({ args: {}, handler: () => { throw new Error("job failed"); } });
export const actJob = internalAction({ args: { name: v.string() }, handler: async (ctx, a) => { await ctx.runMutation(internal.more.mark, a); } });
export const schedule = mutation({
  args: { name: v.string(), delay: v.number(), kind: v.optional(v.string()) },
  handler: async (ctx, { name, delay, kind }) =>
    kind === "fail" ? await ctx.scheduler.runAfter(delay, internal.more.failJob, {})
    : kind === "action" ? await ctx.scheduler.runAfter(delay, internal.more.actJob, { name })
    : kind === "at" ? await ctx.scheduler.runAt(Date.now() + delay, internal.more.mark, { name })
    : await ctx.scheduler.runAfter(delay, internal.more.mark, { name }),
});
export const cancel = mutation({ args: { id: v.id("_scheduled_functions") }, handler: async (ctx, { id }) => { await ctx.scheduler.cancel(id); } });
export const job = query({ args: { id: v.id("_scheduled_functions") }, handler: async (ctx, { id }) => await ctx.db.system.get(id) });

export const orchestrate = action({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const a = await ctx.runMutation(api.db.bump, { name });
    const [b, c]: any[] = await Promise.all([ctx.runQuery(api.db.counter, { name }), ctx.runAction(api.more.leaf, { x: 2 })]);
    const err = await ctx.runQuery(api.fns.throwQ, { kind: "convex" }).catch((e: any) => ({ data: e.data, name: e.name }));
    const id = await ctx.scheduler.runAfter(0, internal.more.mark, { name: name + "-sched" });
    return { a, b, c, err, idType: typeof id };
  },
});
export const leaf = action({ args: { x: v.number() }, handler: (_, { x }) => x * 21 });
export const fetchIt = action({
  args: { url: v.string(), init: v.optional(v.any()) },
  handler: async (_, { url, init }) => {
    const r = await fetch(url, init);
    return { status: r.status, ok: r.ok, type: r.headers.get("content-type"), body: await r.text(), redirected: r.redirected };
  },
});
export const parallelFetch = action({
  args: { url: v.string() },
  handler: async (_, { url }) => (await Promise.all([1, 2, 3].map((i) => fetch(`${url}?i=${i}`).then((r) => r.text())))).length,
});

export const uploadUrl = mutation({ args: {}, handler: (ctx) => ctx.storage.generateUploadUrl() });
export const fileUrl = query({ args: { id: v.id("_storage") }, handler: (ctx, { id }) => ctx.storage.getUrl(id) });
export const fileMeta = query({ args: { id: v.id("_storage") }, handler: (ctx, { id }) => ctx.db.system.get(id) });
export const deleteFile = mutation({ args: { id: v.id("_storage") }, handler: (ctx, { id }) => ctx.storage.delete(id) });
export const storeFile = action({
  args: { text: v.string(), type: v.string() },
  handler: async (ctx, { text, type }) => {
    const id = await ctx.storage.store(new Blob([text], { type }));
    const back = await ctx.storage.get(id);
    return { id, size: back!.size, type: back!.type, text: await back!.text() };
  },
});
export const vectorSearch = action({
  args: { v: v.array(v.number()), tag: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const r = await ctx.vectorSearch("vectors", "by_e", { vector: a.v, limit: a.limit ?? 10, filter: a.tag ? (q) => q.eq("tag", a.tag!) : undefined });
    return r.map((x) => Math.round(x._score * 1e4) / 1e4);
  },
});
export const env = query({ args: { name: v.string() }, handler: (_, { name }) => process.env[name] ?? null });
export const identity = query({ args: {}, handler: (ctx) => ctx.auth.getUserIdentity() });

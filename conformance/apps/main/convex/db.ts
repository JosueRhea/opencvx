import "./trace";
import { query, mutation, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";

export const insert = mutation({
  args: { table: v.string(), doc: v.any() },
  handler: async (ctx, { table, doc }) => await ctx.db.insert(table as any, doc),
});
export const insertMany = mutation({
  args: { table: v.string(), docs: v.array(v.any()) },
  handler: async (ctx, { table, docs }) => {
    const ids = [];
    for (const d of docs) ids.push(await ctx.db.insert(table as any, d));
    return ids;
  },
});
export const get = query({ args: { id: v.any() }, handler: async (ctx, { id }) => await ctx.db.get(id) });
export const getFrom = query({
  args: { table: v.string(), id: v.any() },
  handler: async (ctx, { table, id }) => await (ctx.db as any).get(table, id),
});
export const patch = mutation({
  args: { id: v.any(), value: v.any(), unset: v.optional(v.array(v.string())) },
  handler: async (ctx, { id, value, unset }) => {
    for (const k of unset ?? []) value[k] = undefined;
    await ctx.db.patch(id, value);
    return await ctx.db.get(id);
  },
});
export const replace = mutation({
  args: { id: v.any(), value: v.any() },
  handler: async (ctx, { id, value }) => {
    await ctx.db.replace(id, value);
    return await ctx.db.get(id);
  },
});
export const remove = mutation({
  args: { id: v.any() },
  handler: async (ctx, { id }) => {
    await ctx.db.delete(id);
    return await ctx.db.get(id);
  },
});
export const clear = mutation({
  args: { table: v.string() },
  handler: async (ctx, { table }) => {
    const docs = await ctx.db.query(table as any).collect();
    for (const d of docs) await ctx.db.delete(d._id);
    return docs.length;
  },
});

// `range` is a list of [op, field, value]; `filter` is a small expression tree.
const build = (q: any, e: any): any =>
  !Array.isArray(e) ? e : e[0] === "field" ? q.field(e[1]) : e[0] === "lit" ? e[1] : q[e[0]](...e.slice(1).map((x: any) => build(q, x)));
const spec = {
  table: v.string(),
  index: v.optional(v.string()),
  range: v.optional(v.array(v.any())),
  order: v.optional(v.string()),
  filter: v.optional(v.any()),
};
const make = (ctx: any, a: any) => {
  let q = (a.table.startsWith("_") ? ctx.db.system : ctx.db).query(a.table);
  if (a.index)
    q = q.withIndex(a.index, (b: any) => (a.range ?? []).reduce((b: any, [op, f, x]: any) => b[op](f, x === "@undef" ? undefined : x), b));
  if (a.order) q = q.order(a.order);
  if (a.filter) q = q.filter((b: any) => build(b, a.filter));
  return q;
};
export const collect = query({ args: spec, handler: async (ctx, a) => await make(ctx, a).collect() });
export const take = query({ args: { ...spec, n: v.any() }, handler: async (ctx, a) => await make(ctx, a).take(a.n) });
export const first = query({ args: spec, handler: async (ctx, a) => await make(ctx, a).first() });
export const unique = query({ args: spec, handler: async (ctx, a) => await make(ctx, a).unique() });
export const paginate = query({
  args: { ...spec, paginationOpts: v.any() },
  handler: async (ctx, a) => await make(ctx, a).paginate(a.paginationOpts),
});
export const iterate = query({
  args: { ...spec, stop: v.number() },
  handler: async (ctx, a) => {
    const out = [];
    for await (const d of make(ctx, a)) {
      out.push(d);
      if (out.length >= a.stop) break;
    }
    return out;
  },
});
export const search = query({
  args: { text: v.string(), channel: v.optional(v.string()) },
  handler: async (ctx, a) =>
    (
      await ctx.db
        .query("messages")
        .withSearchIndex("search_body", (q) => {
          const s = q.search("body", a.text);
          return a.channel ? s.eq("channel", a.channel) : s;
        })
        .collect()
    ).map((d) => d.body),
});
export const normalizeId = query({
  args: { table: v.string(), id: v.string() },
  handler: async (ctx, { table, id }) =>
    table.startsWith("_") ? ctx.db.system.normalizeId(table as any, id) : ctx.db.normalizeId(table as any, id),
});

// Reads inside a mutation see its own earlier writes, in index order.
export const readYourWrites = mutation({
  args: { channel: v.string() },
  handler: async (ctx, { channel }) => {
    const see = async () =>
      (
        await ctx.db
          .query("messages")
          .withIndex("by_channel_n", (q) => q.eq("channel", channel))
          .collect()
      ).map((d) => [d.n, d.body]);
    const log = [await see()];
    const a = await ctx.db.insert("messages", { channel, body: "a", n: 2 });
    const b = await ctx.db.insert("messages", { channel, body: "b", n: 1 });
    log.push(await see());
    await ctx.db.patch(a, { n: 0 });
    log.push(await see());
    await ctx.db.delete(b);
    log.push(await see());
    await ctx.db.replace(a, { channel: channel + "x", body: "moved", n: 5 });
    log.push(await see());
    return log;
  },
});

export const bump = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const c = await ctx.db
      .query("counters")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique();
    if (!c) await ctx.db.insert("counters", { name, value: 1 });
    else await ctx.db.patch(c._id, { value: c.value + 1 });
    return (c?.value ?? 0) + 1;
  },
});
export const counter = query({
  args: { name: v.string() },
  handler: async (ctx, { name }) =>
    (
      await ctx.db
        .query("counters")
        .withIndex("by_name", (q) => q.eq("name", name))
        .unique()
    )?.value ?? null,
});

// Nested calls share the caller's transaction; a failed nested mutation rolls back alone.
export const innerWrite = internalMutation({
  args: { name: v.string(), fail: v.boolean() },
  handler: async (ctx, { name, fail }) => {
    await ctx.db.insert("counters", { name, value: 100 });
    if (fail) throw new Error("inner failed");
    return "wrote";
  },
});
export const innerRead = internalQuery({
  args: { name: v.string() },
  handler: async (ctx, { name }) =>
    (
      await ctx.db
        .query("counters")
        .withIndex("by_name", (q) => q.eq("name", name))
        .collect()
    ).map((c) => c.value),
});
export const nested = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const out: any[] = [];
    await ctx.db.insert("counters", { name, value: 1 });
    out.push(await ctx.runQuery(internal.db.innerRead, { name }));
    try {
      await ctx.runMutation(internal.db.innerWrite, { name, fail: true });
    } catch (e: any) {
      out.push(String(e.message).split("\n")[0]);
    }
    out.push(await ctx.runQuery(internal.db.innerRead, { name }));
    out.push(await ctx.runMutation(internal.db.innerWrite, { name, fail: false }));
    out.push(await ctx.runQuery(internal.db.innerRead, { name }));
    return out;
  },
});

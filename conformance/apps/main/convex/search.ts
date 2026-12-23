// Text and vector search over tables of any shape. Documents carry a number `n`, which is what results show.
import { query, mutation, action } from "./_generated/server";
import { api } from "./_generated/api";
import { v } from "convex/values";

// `filters` is a list of [field, value]; one without a value filters for a missing field.
const spec = { table: v.optional(v.string()), index: v.optional(v.string()), field: v.optional(v.string()), text: v.optional(v.any()), again: v.optional(v.any()), filters: v.optional(v.array(v.array(v.any()))), above: v.optional(v.number()), order: v.optional(v.any()) };
const find = (ctx: any, a: any) => {
  let q = ctx.db.query(a.table ?? "searchDocs").withSearchIndex(a.index ?? "by_text", (b: any) => {
    if (a.text !== undefined) b = b.search(a.field ?? "text", a.text);
    if (a.again !== undefined) b = b.search(a.field ?? "text", a.again);
    for (const f of a.filters ?? []) b = b.eq(f[0], f[1]);
    return b;
  });
  if (a.order) q = q.order(a.order);
  if (a.above !== undefined) q = q.filter((f: any) => f.gt(f.field("n"), a.above));
  return q;
};
const ns = (ds: any[]) => ds.map((d) => d.n);

export const all = query({ args: spec, handler: async (ctx, a) => ns(await find(ctx, a).collect()) });
export const many = query({ args: { ...spec, texts: v.array(v.string()) }, handler: async (ctx, a) => { const out: any = []; for (const text of a.texts) out.push([text, ns(await find(ctx, { ...a, text }).collect())]); return out; } });
export const docs = query({ args: spec, handler: (ctx, a) => find(ctx, a).collect() });
export const take = query({ args: { ...spec, count: v.number() }, handler: async (ctx, a) => ns(await find(ctx, a).take(a.count)) });
export const first = query({ args: spec, handler: async (ctx, a) => (await find(ctx, a).first())?.n ?? null });
export const unique = query({ args: spec, handler: async (ctx, a) => (await find(ctx, a).unique())?.n ?? null });
export const page = query({ args: { ...spec, opts: v.any() }, handler: async (ctx, a) => { const r = await find(ctx, a).paginate(a.opts); return { ...r, page: ns(r.page) }; } });
export const count = query({ args: spec, handler: async (ctx, a) => (await find(ctx, a).collect()).length });
export const metrics = query({ args: spec, handler: async (ctx, a) => { const n = (await find(ctx, a).collect()).length; const m: any = await (ctx as any).meta.getTransactionMetrics(); return { n, m }; } });

export const put = mutation({ args: { table: v.optional(v.string()), docs: v.array(v.any()) }, handler: async (ctx, a) => { for (const d of a.docs) await ctx.db.insert((a.table ?? "searchDocs") as any, d); } });
// Documents too long to send: `words` words made from numbers, after `text`.
export const putLong = mutation({ args: { n: v.number(), text: v.string(), words: v.number(), base: v.optional(v.number()) }, handler: async (ctx, a) => { await ctx.db.insert("searchDocs", { n: a.n, text: a.text + " " + Array.from({ length: a.words }, (_, i) => "w" + ((a.base ?? 0) + i).toString(36)).join(" ") }); } });
export const clear = mutation({ args: { table: v.optional(v.string()) }, handler: async (ctx, a) => { const ds = await ctx.db.query((a.table ?? "searchDocs") as any).take(2000); for (const d of ds) await ctx.db.delete(d._id); return ds.length; } });
const change = async (ctx: any, o: any) => {
  const table = o.table ?? "searchDocs";
  const at = async (n: number) => (await ctx.db.query(table).withIndex("by_n", (q: any) => q.eq("n", n)).first())._id;
  if (o.op === "insert") await ctx.db.insert(table, o.doc);
  if (o.op === "patch") await ctx.db.patch(await at(o.n), o.with);
  if (o.op === "replace") await ctx.db.replace(await at(o.n), o.doc);
  if (o.op === "delete") await ctx.db.delete(await at(o.n));
  if (o.op === "search") return ns(await find(ctx, o).collect());
  if (o.op === "nested") return await ctx.runMutation(api.search.steps, { steps: o.steps, fail: o.fail }).catch((e: any) => "failed");
  return o.op;
};
export const steps = mutation({ args: { steps: v.array(v.any()), fail: v.optional(v.boolean()) }, handler: async (ctx, a): Promise<any> => { const out: any = []; for (const o of a.steps) out.push(await change(ctx, o)); if (a.fail) throw new Error("undone"); return out; } });
// Reads what matches and writes one more that matches: two at once must not both see the same.
export const addOne = mutation({ args: { word: v.string() }, handler: async (ctx, { word }) => { const seen = (await find(ctx, { text: word }).collect()).length; await ctx.db.insert("searchDocs", { n: seen, text: word }); return seen; } });

// `filter` is a tree: ["eq", field, value], ["or", ...] or anything else to hand over as it is.
const vq = { table: v.optional(v.string()), index: v.optional(v.string()), v: v.any(), limit: v.optional(v.any()), filter: v.optional(v.any()) };
const build = (q: any, f: any): any => f[0] === "eq" ? q.eq(f[1], f[2]) : f[0] === "or" ? q.or(...f.slice(1).map((x: any) => build(q, x))) : f[0] === "literal" ? f[1] : f[0] === "raw" ? Object.assign(Object.create(Object.getPrototypeOf(q.or())), { inner: JSON.parse(f[1]) }) : f;
const near = (ctx: any, a: any) => ctx.vectorSearch((a.table ?? "searchVecs") as any, a.index ?? "by_v", { vector: a.v, limit: a.limit, filter: a.filter ? (q: any) => build(q, a.filter) : undefined });
export const byIds = query({ args: { ids: v.array(v.any()) }, handler: async (ctx, a) => ns(await Promise.all(a.ids.map((i: any) => ctx.db.get(i)))) });
export const nearest = action({ args: vq, handler: async (ctx, a): Promise<any> => { const r = await near(ctx, a); const n: any = await ctx.runQuery(api.search.byIds, { ids: r.map((x: any) => x._id) }); return r.map((x: any, i: number) => [n[i], x._score]); } });
export const nearestRaw = action({ args: vq, handler: (ctx, a) => near(ctx, a) });
export const inQuery = query({ args: {}, handler: (ctx) => typeof (ctx as any).vectorSearch });

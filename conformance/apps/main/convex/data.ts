// Runs a list of `ctx.db` steps in one transaction and reports what each one did, so that a
// scenario can spell out a whole transaction. "@3" is the result of step 3, "@3.page.0._id" a part
// of it, "@undef" is undefined and "@commitTs" the commit timestamp placeholder.
import "./trace";
import { query, mutation, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";

declare const Convex: any;

const fix = (x: any, out: any[], ctx: any): any => {
  if (typeof x === "string" && x === "@undef") return undefined;
  if (typeof x === "string" && x === "@commitTs") return ctx.db.vars.commitTs;
  if (typeof x === "string" && /^@\d+/.test(x)) return x.slice(1).split(".").reduce((v: any, k) => v?.[k], out);
  if (Array.isArray(x)) return x.map((y) => fix(y, out, ctx));
  if (x && typeof x === "object" && !(x instanceof ArrayBuffer)) return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, fix(y, out, ctx)]));
  return x;
};
const build = (q: any, e: any): any =>
  !Array.isArray(e) ? e : e[0] === "field" ? q.field(e[1]) : e[0] === "lit" ? e[1] : q[e[0]](...e.slice(1).map((x: any) => build(q, x)));
const make = (db: any, a: any) => {
  let q = (a.table.startsWith("_") ? db.system : db).query(a.table);
  if (a.index) q = q.withIndex(a.index, (b: any) => (a.range ?? []).reduce((b: any, [op, f, x]: any) => b[op](f, x), b));
  if (a.order) q = q.order(a.order);
  for (const f of a.filters ?? []) q = q.filter((b: any) => build(b, f));
  for (const n of a.limits ?? []) q = q.limit(n);
  return q;
};
const run = async (ctx: any, steps: any[]) => {
  const out: any[] = [];
  const ops: Record<string, (...a: any[]) => any> = {
    get: (...a) => ctx.db.get(...a),
    sget: (...a) => ctx.db.system.get(...a),
    insert: (t, d) => ctx.db.insert(t, d),
    patch: (...a) => ctx.db.patch(...a),
    replace: (...a) => ctx.db.replace(...a),
    delete: (...a) => ctx.db.delete(...a),
    norm: (t, id) => (t.startsWith("_") ? ctx.db.system : ctx.db).normalizeId(t, id),
    count: (t) => (t.startsWith("_") ? ctx.db.system : ctx.db).query(t).count(),
    collect: (a) => make(ctx.db, a).collect(),
    // Only the named field, for tables whose documents would be too much to print.
    pluck: async (f, a) => (await make(ctx.db, a).collect()).map((d: any) => d[f]),
    size: async (a) => (await make(ctx.db, a).collect()).length,
    take: (n, a) => make(ctx.db, a).take(n),
    page: (p, a) => make(ctx.db, a).paginate({ cursor: null, ...p }),
    many: async (t, from, to, d) => { for (let i = from; i < to; i++) await ctx.db.insert(t, { ...d, i }); },
    each: async (f, a) => { for (const d of await make(ctx.db, a).collect()) await ctx.db[f](d._id, ...(f === "delete" ? [] : [{ touched: true }])); },
    metrics: () => ctx.meta.getTransactionMetrics(),
    sys: (op, args) => Convex.asyncSyscall(op, args).then((r: string) => JSON.parse(r)),
    syncsys: (op, args) => JSON.parse(Convex.syscall(op, args)),
    // Reads one row of a raw query. Whether a bad query is refused when it is made or when it is
    // first read is not something the convex package lets anyone see: it does both at once.
    stream: async (args) => JSON.parse(await Convex.asyncSyscall("1.0/queryStreamNext", Convex.syscall("1.0/queryStream", args))),
    nestedM: (steps) => ctx.runMutation(internal.data.inner, { steps }),
    nestedQ: (steps) => ctx.runQuery(internal.data.innerQ, { steps }),
    now: () => Date.now(),
    // Creation times differ between runs; whether they rise and by how much does not.
    times: async (a) => { const ts = (await make(ctx.db, a).collect()).map((d: any) => d._creationTime); return ts.map((x: number, i: number) => i === 0 ? x >= Date.now() : x > ts[i - 1] && x - ts[i - 1] < 0.001); },
    lengthOf: (x) => (Array.isArray(x) || typeof x === "string" ? x.length : Object.keys(x).length),
    is: (x, y) => x === y,
    typeof: (x) => typeof x,
    fail: () => { throw new Error("deliberate"); },
  };
  for (const [op, ...args] of steps) {
    try {
      out.push((await ops[op](...fix(args, out, ctx))) ?? null);
    } catch (e: any) {
      if (op === "fail") throw e;
      out.push({ error: String(e.message), ...(e.data === undefined ? {} : { data: e.data }) });
    }
  }
  return out;
};
const args = { steps: v.array(v.any()) };
export const mut = mutation({ args, handler: (ctx, { steps }) => run(ctx, steps) });
export const qry = query({ args, handler: (ctx, { steps }) => run(ctx, steps) });
export const inner = internalMutation({ args, handler: (ctx, { steps }) => run(ctx, steps) });
export const innerQ = internalQuery({ args, handler: (ctx, { steps }) => run(ctx, steps) });
// The first error is the function's own.
export const strictQ = query({
  args,
  handler: async (ctx, { steps }) => {
    const out = await run(ctx, steps);
    const bad = out.find((x) => x?.error);
    if (bad) throw new Error(bad.error);
    return out;
  },
});
// Changes with every run, so a subscriber can count the runs.
export const watched = query({ args, handler: async (ctx, { steps }) => ({ out: await run(ctx, steps), run: Math.random() }) });

export const big = mutation({
  args: { table: v.string(), n: v.number(), bytes: v.number() },
  handler: async (ctx, { table, n, bytes }) => {
    for (let i = 0; i < n; i++) await ctx.db.insert(table as any, { k: "big", i, pad: "x".repeat(bytes) });
  },
});
export const clearSome = mutation({
  args: { table: v.string(), n: v.number() },
  handler: async (ctx, { table, n }) => { for (const d of await ctx.db.query(table as any).take(n)) await ctx.db.delete(d._id); },
});
// Shapes that only code can build, because HTTP arguments are checked on their way in.
export const shape = mutation({
  args: { kind: v.string(), n: v.number() },
  handler: async (ctx, { kind, n }) => {
    const nest = (n: number): any => (n === 0 ? 1 : { a: nest(n - 1) });
    const value: any =
      kind === "nestObject" ? nest(n)
      : kind === "nestArray" ? { a: Array.from({ length: n }).reduce((x) => [x], 1) }
      : kind === "array" ? { a: Array(n).fill(0) }
      : kind === "fields" ? Object.fromEntries(Array.from({ length: n }, (_, i) => ["f" + i, 0]))
      : kind === "string" ? { a: "x".repeat(n) }
      : kind === "bytes" ? { a: new ArrayBuffer(n) }
      : kind === "name" ? { ["n".repeat(n)]: 1 }
      : {};
    const id = await ctx.db.insert("dataDocs", value);
    await ctx.db.delete(id);
    return "stored";
  },
});

export const deepArgs = query({
  args: {
    o: v.optional(v.object({ inner: v.object({ list: v.array(v.object({ x: v.number(), y: v.optional(v.string()) })) }) })),
    r: v.optional(v.record(v.id("messages"), v.number())),
    r2: v.optional(v.record(v.string(), v.object({ z: v.boolean() }))),
    u: v.optional(v.union(v.object({ t: v.literal("a"), x: v.number() }), v.object({ t: v.literal("b") }), v.null(), v.array(v.int64()))),
    one: v.optional(v.union(v.string())),
    lits: v.optional(v.union(v.literal(1n), v.literal(true), v.literal(2.5))),
    lit: v.optional(v.literal("only")),
    id: v.optional(v.id("messages")),
    sid: v.optional(v.id("_storage")),
    any: v.optional(v.any()),
    by: v.optional(v.bytes()),
    oddKey: v.optional(v.float64()),
  },
  handler: () => "accepted",
});
const ret = (returns: any) => query({ args: { v: v.optional(v.any()) }, returns, handler: (_, a) => a.v as any });
export const retObject = ret(v.object({ a: v.number(), b: v.optional(v.string()) }));
export const retNull = ret(v.null());
export const retId = ret(v.id("messages"));
export const retArray = ret(v.array(v.union(v.string(), v.number())));

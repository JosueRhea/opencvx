import "./trace";
import { query, mutation, action, internalQuery, internalMutation, internalAction } from "./_generated/server";
import { internal, api } from "./_generated/api";
import { v } from "convex/values";
import { makeFunctionReference, createFunctionHandle } from "convex/server";

declare const Convex: any;
const said = (e: any) => `${e?.name}: ${e?.message}`.replace(/\[Request ID: \w+\] /, "");
const raw = async (op: string, args: any) => {
  try {
    return JSON.parse(await Convex.asyncSyscall(op, JSON.stringify(args)));
  } catch (e: any) {
    return said(e);
  }
};
const meta = async () => (await raw("1.0/getRequestMetadata", {}))?.scheduledFunctionId ?? null;
const jobs = internal.sched;
const id = v.id("_scheduled_functions");

// ---- What gets scheduled ----------------------------------------------------------------------
export const note = internalMutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { await ctx.db.insert("counters", { name, value: 1 }); return "noted"; } });
export const add = internalMutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const row = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).unique();
    if (row) await ctx.db.patch(row._id, { value: row.value + 1 });
    else await ctx.db.insert("counters", { name, value: 1 });
  },
});
export const actNote = internalAction({ args: { name: v.string() }, handler: async (ctx, a): Promise<any> => await ctx.runMutation(jobs.note, a) });
export const fails = internalMutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { await ctx.db.insert("counters", { name, value: 1 }); throw new Error("no " + name); } });
export const failsA = internalAction({ args: {}, handler: async () => { throw new Error("no action"); } });
export const read = internalQuery({ args: {}, handler: () => 1 });
export const sleeps = internalAction({ args: { ms: v.number(), name: v.string() }, handler: async (ctx, { ms, name }) => { await ctx.runMutation(jobs.note, { name: name + " started" }); await new Promise((r) => setTimeout(r, ms)); await ctx.runMutation(jobs.note, { name }); } });

// Jobs that look at themselves.
export const mirror = internalMutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const me = await meta();
    const doc: any = me && (await ctx.db.system.get(me));
    const child = await ctx.scheduler.runAfter(0, jobs.whoAmI, { name });
    const inner: any = await ctx.runQuery(jobs.metaQ, {}), innerM: any = await ctx.runMutation(jobs.metaM, {});
    await ctx.db.insert("anything", { k: name, v: { kind: doc?.state, completed: doc?.completedTime ?? null, name: doc?.name, inner: inner === me ? "same" : inner, innerM: innerM === me ? "same" : innerM, child: (await ctx.db.system.get(child))?.state } });
  },
});
export const metaQ = internalQuery({ args: {}, handler: () => meta() });
export const metaM = internalMutation({ args: {}, handler: () => meta() });
export const metaA = internalAction({ args: {}, handler: () => meta() });
export const whoAmI = internalMutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { const me = await meta(); await ctx.db.insert("anything", { k: name + " child", v: { mine: me !== null && (await ctx.db.system.get(me))?.name } }); } });
export const mirrorA = internalAction({ args: { name: v.string() }, handler: async (ctx, { name }) => { const me = await meta(); const q = await ctx.runQuery(jobs.metaQ, {}); const doc: any = await ctx.runQuery(api.sched.get, { id: me }); await ctx.runMutation(jobs.keep, { k: name, v: { state: doc?.state, inner: q === me ? "same" : q, innerM: (await ctx.runMutation(jobs.metaM, {})) === me, innerA: (await ctx.runAction(jobs.metaA, {})) === me } }); } });
export const keep = internalMutation({ args: { k: v.string(), v: v.any() }, handler: async (ctx, a) => { await ctx.db.insert("anything", a); } });
export const cancelsItself = internalMutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { const me: any = await meta(); const e = await ctx.scheduler.cancel(me).then(() => "canceled", said); await ctx.db.insert("anything", { k: name, v: e }); } });
export const cancelsItselfA = internalAction({ args: { name: v.string() }, handler: async (ctx, { name }) => { const me: any = await meta(); const e = await ctx.scheduler.cancel(me).then(() => "canceled", said); const child = await ctx.scheduler.runAfter(0, jobs.note, { name: name + " child" }); const inner = await ctx.runMutation(jobs.scheduleNote, { name: name + " grandchild" }); await ctx.runMutation(jobs.keep, { k: name, v: [e, await ctx.runQuery(api.sched.get, { id: child }).then(plain), await ctx.runQuery(api.sched.get, { id: inner }).then(plain)] }); } });
const plain = (d: any) => (d ? { name: d.name, state: d.state, done: "completedTime" in d } : null);
export const scheduleNote = internalMutation({ args: { name: v.string() }, handler: (ctx, a): any => ctx.scheduler.runAfter(0, jobs.note, a) });

// ---- What schedules ---------------------------------------------------------------------------
export const get = query({ args: { id }, handler: (ctx, a) => ctx.db.system.get(a.id) });
export const list = query({ args: { name: v.string() }, handler: async (ctx, { name }) => (await ctx.db.system.query("_scheduled_functions").order("desc").take(50)).filter((d) => (d.args[0] as any)?.name === name).length });
export const kept = query({ args: { k: v.string() }, handler: async (ctx, { k }) => (await ctx.db.query("anything").withIndex("by_k_v", (q) => q.eq("k", k)).collect()).map((d) => d.v) });
export const value = query({ args: { name: v.string() }, handler: async (ctx, { name }) => (await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).collect()).map((d) => d.value) });
export const states = query({ args: { ids: v.array(id) }, handler: async (ctx, { ids }) => { const out: Record<string, number> = {}; for (const i of ids) { const k = (await ctx.db.system.get(i))?.state.kind ?? "gone"; out[k] = (out[k] ?? 0) + 1; } return out; } });

const call = { fn: v.string(), args: v.optional(v.any()), delay: v.optional(v.number()), at: v.optional(v.number()), times: v.optional(v.number()) };
const plan = async (ctx: any, a: any) => {
  const out: any[] = [];
  const f = makeFunctionReference<"mutation">(a.fn);
  for (let i = 0; i < (a.times ?? 1); i++) out.push(a.at === undefined ? await ctx.scheduler.runAfter(a.delay ?? 0, f, a.args ?? {}) : await ctx.scheduler.runAt(a.at, f, a.args ?? {}));
  return out;
};
export const run = mutation({ args: call, handler: plan });
export const runA = action({ args: call, handler: plan });
export const cancel = mutation({ args: { id: v.any() }, handler: async (ctx, a) => await ctx.scheduler.cancel(a.id) });
export const cancelA = action({ args: { id: v.any() }, handler: async (ctx, a) => await ctx.scheduler.cancel(a.id) });
export const raws = mutation({ args: { calls: v.any() }, handler: async (_, { calls }) => { const out = []; for (const [op, a] of calls) out.push(await raw(op, a)); return out; } });
export const rawsA = action({ args: { calls: v.any() }, handler: async (_, { calls }) => { const out = []; for (const [op, a] of calls) out.push(await raw(op, a)); return out; } });
export const inQuery = query({ args: {}, handler: async () => [await raw("1.0/schedule", { name: "sched:note", ts: 1, args: {} }), await raw("1.0/cancel_job", { id: "x" }), await raw("1.0/actions/schedule", {})] });

// Everything a transaction promises.
export const inside = mutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const id = await ctx.scheduler.runAfter(600000, jobs.note, { name });
    const doc = await ctx.db.system.get(id);
    const listed = (await ctx.db.system.query("_scheduled_functions").order("desc").take(5)).filter((d) => d._id === id).length;
    await ctx.scheduler.cancel(id);
    const after = await ctx.db.system.get(id);
    await ctx.scheduler.cancel(id);
    const write = await (ctx.db as any).patch(id, { name: "x" }).then(() => "patched", said);
    const erase = await ctx.db.delete(id as any).then(() => "deleted", said);
    return { doc, listed, after, write, erase };
  },
});
export const thenThrow = mutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { await ctx.scheduler.runAfter(0, jobs.note, { name }); throw new Error("not scheduled"); } });
export const nestedThrow = mutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { const e = await ctx.runMutation(api.sched.thenThrow, { name }).catch(said); const id = await ctx.runMutation(jobs.scheduleNote, { name: name + " kept" }); return [e, id]; } });
export const actionThrows = action({ args: { name: v.string() }, handler: async (ctx, { name }) => { await ctx.scheduler.runAfter(0, jobs.note, { name }); throw new Error("scheduled all the same"); } });
export const byHandle = mutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { const h: any = await createFunctionHandle(jobs.note); return await ctx.scheduler.runAfter(0, h, { name }); } });
export const badTimes = mutation({
  args: {},
  handler: async (ctx) => {
    const out: any = {};
    const go = async (k: string, f: () => Promise<any>) => (out[k] = await f().then((x) => typeof x, said));
    for (const d of [-1, NaN, Infinity, "1" as any]) await go(`after ${d}`, () => ctx.scheduler.runAfter(d, jobs.note, { name: "never" }));
    for (const d of [NaN, "x" as any, new Date(NaN), -5000]) await go(`at ${typeof d} ${+d}`, () => ctx.scheduler.runAt(d, jobs.note, { name: "never" }));
    await go("no function", () => ctx.scheduler.runAfter(0, undefined as any, {}));
    await go("a string", () => ctx.scheduler.runAfter(0, "sched:note" as any, { name: "string" }));
    await go("a date", () => ctx.scheduler.runAt(new Date(Date.now() + 600000), jobs.note, { name: "never" }).then((x) => ctx.scheduler.cancel(x)));
    return out;
  },
});
export const bigArgs = mutation({ args: { bytes: v.number(), times: v.number() }, handler: async (ctx, { bytes, times }) => { for (let i = 0; i < times; i++) await ctx.scheduler.runAfter(600000, jobs.note, { name: "x".repeat(bytes) }); } });

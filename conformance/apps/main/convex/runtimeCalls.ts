import "./trace";
import { query, mutation, action, internalQuery, internalMutation, internalAction } from "./_generated/server";
import { internal, api } from "./_generated/api";
import { v } from "convex/values";
import { makeFunctionReference, createFunctionHandle, getFunctionName } from "convex/server";
import { seen } from "./runtimeErrors";

declare const Convex: any;
const raw = async (op: string, args: any) => {
  try {
    return JSON.parse(await Convex.asyncSyscall(op, JSON.stringify(args)));
  } catch (e: any) {
    return `${e?.name}: ${e?.message}`;
  }
};
const udf = (udfType: any, name: any, args: any = {}) => raw("1.0/runUdf", { udfType, name, args });

export const add = internalMutation({
  args: { name: v.string(), by: v.number(), fail: v.optional(v.boolean()) },
  returns: v.number(),
  handler: async (ctx, { name, by, fail }) => {
    const row = await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).unique();
    const value = (row?.value ?? 0) + by;
    if (row) await ctx.db.patch(row._id, { value });
    else await ctx.db.insert("counters", { name, value });
    console.log("add", name, value);
    if (fail) throw new Error("undo me");
    return value;
  },
});
export const read = internalQuery({ args: { name: v.string() }, handler: async (ctx, { name }) => (await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).unique())?.value ?? null });
export const clear = mutation({ args: { name: v.string() }, handler: async (ctx, { name }) => { for (const r of await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", name)).collect()) await ctx.db.delete(r._id); } });
export const badReturn = internalQuery({ args: {}, returns: v.string(), handler: async () => 5 as any });
export const noise = internalQuery({ args: { depth: v.number() }, handler: async (ctx, { depth }): Promise<any> => { console.log("in", depth); const r = depth ? await ctx.runQuery(internal.runtimeCalls.noise, { depth: depth - 1 }) : [Date.now() > 0]; console.log("out", depth); return r; } });
export const endlessQ = internalQuery({ args: { n: v.number() }, handler: async (ctx, { n }): Promise<any> => ctx.runQuery(internal.runtimeCalls.endlessQ, { n: n + 1 }) });
export const page = internalQuery({ args: {}, handler: async (ctx) => (await ctx.db.query("counters").paginate({ cursor: null, numItems: 1 })).page.length <= 1 });
export const slowAction = internalAction({ args: { ms: v.number(), tag: v.string() }, handler: async (_, { ms, tag }) => { await new Promise((r) => setTimeout(r, ms)); return tag; } });
export const whoami = internalQuery({ args: {}, handler: async (ctx) => (await ctx.auth.getUserIdentity())?.subject ?? null });

// A failed nested mutation leaves no trace, the ones around it stay.
export const rollback = mutation({
  args: {},
  handler: async (ctx): Promise<any> => {
    const name = "runtimeRollback";
    const add = (by: number, fail?: boolean) => seen(ctx.runMutation(internal.runtimeCalls.add, { name, by, fail }));
    const out: any[] = [await add(1), await add(10, true), await add(100)];
    await ctx.db.insert("counters", { name: name + "2", value: 5 });
    out.push(await ctx.runQuery(internal.runtimeCalls.read, { name }), await ctx.runQuery(internal.runtimeCalls.read, { name: name + "2" }));
    out.push(await Promise.all([add(1000), add(1, true), add(10000)]));
    out.push(await ctx.runQuery(internal.runtimeCalls.read, { name }));
    for (const n of [name, name + "2"]) for (const r of await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", n)).collect()) await ctx.db.delete(r._id);
    return out;
  },
});
export const failsAfter = mutation({ args: {}, handler: async (ctx) => { await ctx.runMutation(internal.runtimeCalls.add, { name: "runtimeFailsAfter", by: 1 }); throw new Error("whole thing"); } });
export const peek = query({ args: { name: v.string() }, handler: async (ctx, a): Promise<any> => ctx.runQuery(internal.runtimeCalls.read, a) });

const nested = async (ctx: any) => ({
  logs: await ctx.runQuery(internal.runtimeCalls.noise, { depth: 2 }),
  missing: await seen(ctx.runQuery("runtimeCalls:nope", {})),
  noModule: await seen(ctx.runQuery("nope:x", {})),
  badPath: await seen(ctx.runQuery("a b:c", {})),
  publicOne: await seen(ctx.runQuery(api.runtimeErrors.default, {})),
  byName: await seen(ctx.runQuery(makeFunctionReference("runtimeErrors:default"), {})),
  badReturn: await seen(ctx.runQuery(internal.runtimeCalls.badReturn, {})),
  missingArg: await seen(ctx.runQuery(internal.runtimeCalls.read, {})),
  extraArg: await seen(ctx.runQuery(internal.runtimeCalls.read, { name: "x", more: 1 })),
  wrongArg: await seen(ctx.runQuery(internal.runtimeCalls.read, { name: 1 })),
  badValue: await seen((async () => ctx.runQuery(internal.runtimeCalls.read, { name: () => 1 }))()),
  arrayArgs: await seen((async () => ctx.runQuery(internal.runtimeCalls.read, [1]))()),
  page: await seen(ctx.runQuery(internal.runtimeCalls.page, {})),
  pages: await seen((async () => [await ctx.runQuery(internal.runtimeCalls.page, {}), await ctx.runQuery(internal.runtimeCalls.page, {})])()),
  who: await ctx.runQuery(internal.runtimeCalls.whoami, {}),
  deployment: await raw("1.0/getDeploymentMetadata", {}).then((r) => Object.keys(r).sort()),
  self: await raw("1.0/getFunctionMetadata", {}),
  request: await raw("1.0/getRequestMetadata", {}).then((r) => (typeof r === "object" ? Object.entries(r).map(([k, x]) => `${k}:${x === null ? null : typeof x}`) : r)),
  identity: await raw("1.0/getUserIdentity", {}),
});
export const nestedQ = query({ args: {}, handler: nested });
export const nestedM = mutation({ args: {}, handler: nested });
export const nestedA = action({ args: {}, handler: nested });

const direct = async () => ({
  mutation: await udf("mutation", "runtimeCalls:add", { name: "runtimeDirect", by: 0 }),
  asMutation: await udf("mutation", "runtimeCalls:read", { name: "x" }),
  asQuery: await udf("query", "runtimeCalls:add", { name: "x", by: 1 }),
  asAction: await udf("action", "runtimeCalls:slowAction", { ms: 1, tag: "x" }),
  asSnapshot: await udf("snapshotQuery", "runtimeCalls:read", { name: "none" }),
  badType: await udf("nope", "runtimeCalls:read", { name: "x" }),
  noType: await raw("1.0/runUdf", { name: "runtimeCalls:read", args: {} }),
  noName: await raw("1.0/runUdf", { udfType: "query", args: {} }),
  noArgs: await raw("1.0/runUdf", { udfType: "query", name: "runtimeCalls:whoami" }),
  numberArgs: await udf("query", "runtimeCalls:whoami", 5),
  arrayArgs: await udf("query", "runtimeCalls:whoami", [{}]),
  badArgs: await udf("query", "runtimeCalls:whoami", { a: { $integer: "x" } }),
  numberName: await udf("query", 5),
  reference: await udf("query", undefined).then(() => raw("1.0/runUdf", { udfType: "query", reference: "_reference/x", args: {} })),
  handle: await raw("1.0/runUdf", { udfType: "query", functionHandle: "function://nope", args: {} }),
});
export const directQ = query({ args: {}, handler: direct });
export const directM = mutation({ args: {}, handler: direct });
export const directA = action({
  args: {},
  handler: async () => ({
    ...(await direct()),
    query: await raw("1.0/actions/query", { name: "runtimeCalls:read", args: { name: "x" }, version: "1" }),
    queryWrong: await raw("1.0/actions/query", { name: "runtimeCalls:add", args: { name: "x", by: 1 }, version: "1" }),
    mutationWrong: await raw("1.0/actions/mutation", { name: "runtimeCalls:read", args: { name: "x" }, version: "1" }),
    actionWrong: await raw("1.0/actions/action", { name: "runtimeCalls:read", args: { name: "x" }, version: "1" }),
    noName: await raw("1.0/actions/query", { args: {} }),
    noArgs: await raw("1.0/actions/query", { name: "runtimeCalls:whoami" }),
    arrayArgs: await raw("1.0/actions/query", { name: "runtimeCalls:whoami", args: [{}] }),
    badPath: await raw("1.0/actions/action", { name: "a b", args: {} }),
    badHandle: await raw("1.0/actions/query", { functionHandle: "function://nope", args: {} }),
    badReference: await raw("1.0/actions/query", { reference: "nope", args: {} }),
    dbInAction: await raw("1.0/insert", { table: "x", value: {} }),
  }),
});
export const depth = query({ args: {}, handler: async (ctx): Promise<any> => ctx.runQuery(internal.runtimeCalls.endlessQ, { n: 0 }) });

export const handles = action({
  args: {},
  handler: async (ctx): Promise<any> => {
    const h: any = await createFunctionHandle(internal.runtimeCalls.read);
    const m: any = await createFunctionHandle(internal.runtimeCalls.add);
    return {
      shape: h.replace(/[0-9a-z]{20,}/, "<id>"),
      same: h === (await createFunctionHandle(internal.runtimeCalls.read)),
      runs: await ctx.runQuery(h, { name: "none" }),
      wrongKind: await seen(ctx.runQuery(m, { name: "x", by: 1 })),
      name: getFunctionName(internal.runtimeCalls.read),
      missing: await seen(createFunctionHandle("runtimeCalls:nope" as any)),
    };
  },
});
export const handleInQuery = query({ args: {}, handler: async (ctx): Promise<any> => { const h: any = await createFunctionHandle(internal.runtimeCalls.read); return [h.replace(/[0-9a-z]{20,}/, "<id>"), await ctx.runQuery(h, { name: "none" })]; } });

export const parallel = action({
  args: {},
  handler: async (ctx): Promise<any> => {
    const start = Date.now();
    const tags = await Promise.all([300, 200, 100].map((ms) => ctx.runAction(internal.runtimeCalls.slowAction, { ms, tag: String(ms) })));
    const took = Date.now() - start;
    const adds = await Promise.all(Array.from({ length: 12 }, () => ctx.runMutation(internal.runtimeCalls.add, { name: "runtimeParallel", by: 1 })));
    const settled = await Promise.allSettled([ctx.runMutation(internal.runtimeCalls.add, { name: "runtimeParallel", by: 1, fail: true }), ctx.runQuery(internal.runtimeCalls.read, { name: "runtimeParallel" })]);
    return { tags, overlapped: took < 550, adds: adds.sort((a: number, b: number) => a - b), settled: settled.map((s: any) => s.value ?? s.reason.message) };
  },
});
export const race = action({ args: {}, handler: async (ctx): Promise<any> => Promise.race([ctx.runAction(internal.runtimeCalls.slowAction, { ms: 400, tag: "slow" }), ctx.runAction(internal.runtimeCalls.slowAction, { ms: 20, tag: "quick" })]) });
export const dangling = action({
  args: { kind: v.string() },
  handler: async (ctx, { kind }) => {
    const kinds: Record<string, () => any> = {
      mutation: () => ctx.runMutation(internal.runtimeCalls.add, { name: "runtimeDangling", by: 0 }),
      several: () => { void ctx.runQuery(internal.runtimeCalls.read, { name: "x" }); void ctx.runQuery(internal.runtimeCalls.read, { name: "y" }); void ctx.runAction(internal.runtimeCalls.slowAction, { ms: 100, tag: "t" }); },
      timer: () => setTimeout(() => console.log("never printed"), 200),
      fetch: () => fetch(process.env.CONVEX_SITE_URL + "/runtime/slow").catch(() => {}),
      schedule: () => ctx.scheduler.runAfter(100000, internal.runtimeCalls.whoami as any, {}),
    };
    void kinds[kind]();
    return kind;
  },
});
export const timers = action({
  args: {},
  handler: async () => {
    const log: any[] = [];
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    setTimeout(() => log.push("150"), 150);
    setTimeout((...a: any[]) => log.push(a), 20, "a", 2);
    setTimeout(() => log.push("0b"), 0);
    setTimeout(() => log.push("neg"), -5);
    const cancelled = setTimeout(() => log.push("cancelled"), 5);
    clearTimeout(cancelled);
    clearTimeout(undefined);
    clearTimeout(12345);
    void Promise.resolve().then(() => log.push("micro"));
    log.push("sync");
    let n = 0;
    const i = setInterval(() => { log.push("tick" + ++n); if (n === 3) clearInterval(i); }, 60);
    await wait(260);
    return [log, typeof cancelled];
  },
});
export const throwInTimer = action({ args: {}, handler: async () => { setTimeout(() => { throw new Error("in a timer"); }, 1); await new Promise((r) => setTimeout(r, 50)); return "survived"; } });
export const rejectInTimer = action({ args: {}, handler: async () => { setTimeout(async () => { throw new Error("rejected in a timer"); }, 1); await new Promise((r) => setTimeout(r, 50)); return "survived"; } });

// Runaway functions.
const greedy: Record<string, () => any> = {
  loop: () => { for (;;); },
  regex: () => /^(a+)+$/.test("a".repeat(40) + "b"),
  json: () => { const a = Array.from({ length: 300000 }, (_, i) => ({ i })); for (;;) JSON.parse(JSON.stringify(a)); },
  sort: () => { for (;;) Array.from({ length: 1e5 }, (_, i) => -i).sort((a, b) => a - b); },
  heap: () => { const a: any[] = []; for (;;) a.push(new Array(50).fill(a.length)); },
  strings: () => { let s = "x"; const all: any[] = []; for (;;) { s += s.slice(0, 1e6) + "y"; all.push(s.split("")); } },
  buffer: () => { const all: any[] = []; for (;;) all.push(new ArrayBuffer(16 << 20)); },
  bigBuffer: () => new ArrayBuffer(1 << 30).byteLength,
  resizable: () => new (ArrayBuffer as any)(10, { maxByteLength: 1 << 30 }).byteLength,
  smallBuffers: () => { for (let i = 0; i < 200; i++) new Uint8Array(1 << 20); return "collected"; },
  microtasks: () => { const f = (): any => { const held = new Array(50).fill(1); return Promise.resolve().then(f).then(() => held.length); }; return f(); },
  bigResult: () => "x".repeat((16 << 20) + 1),
  wasm: () => typeof (globalThis as any).WebAssembly?.instantiate,
};
export const greed = query({ args: { kind: v.string() }, handler: (_, { kind }) => greedy[kind]() });
export const greedNested = query({ args: { kind: v.string() }, handler: async (ctx, a): Promise<any> => seen(ctx.runQuery(internal.runtimeCalls.greedI, a)) });
export const greedI = internalQuery({ args: { kind: v.string() }, handler: (_, { kind }) => greedy[kind]() });
export const greedA = action({ args: { kind: v.string() }, handler: (_, { kind }) => greedy[kind]() });
export const greedKinds = query({ args: {}, handler: () => Object.keys(greedy) });

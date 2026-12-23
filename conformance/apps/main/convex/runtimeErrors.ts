import "./trace";
import { query, mutation, action, internalQuery, internalMutation, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { v, ConvexError } from "convex/values";

const G = globalThis as any;
class Shape {
  explode(): never {
    throw new Error("from a method");
  }
  static fail(): never {
    throw new Error("from a static");
  }
  get trap(): never {
    throw new Error("from a getter");
  }
  constructor(bad?: boolean) {
    if (bad) throw new Error("from a constructor");
  }
}
const deep = (n: number): any => (n ? deep(n - 1) : (() => { throw new Error("deep"); })());
const said = (f: () => any) => { try { return f(); } catch (e: any) { return `${e.name}: ${e.message}`; } };
const later = async () => {
  await null;
  throw new Error("after await");
};
// Frames name the method, too, but only under the function's own name.
class Slow {
  async explode() { await later(); }
  static async fail() { await later(); }
  async ["comp" + "uted"]() { await later(); }
  field = async () => { await later(); };
  async outer() { await this.explode(); }
}
const renamed = { call: async function inner() { await later(); }, plain: async function () { await later(); }, arrow: async () => { await later(); }, now: function inner() { return deep(0); } };
(Slow.prototype as any).alias = async function original() { await later(); };
class Coded extends Error {
  code = 7;
  name = "CodedError";
}

const cases: Record<string, (ctx: any) => any> = {
  method: () => new Shape().explode(),
  statics: () => Shape.fail(),
  getter: () => new Shape().trap,
  ctor: () => new Shape(true),
  deep: () => deep(12),
  later: () => later(),
  asyncMethod: () => new Slow().outer(),
  asyncStatic: () => Slow.fail(),
  asyncComputed: () => (new Slow() as any).computed(),
  asyncField: () => new Slow().field(),
  asyncRenamed: () => renamed.call(),
  renamed: () => renamed.now(),
  asyncPlain: () => renamed.plain(),
  asyncArrow: () => renamed.arrow(),
  asyncAlias: () => (new Slow() as any).alias(),
  promiseAll: () => Promise.all([Promise.resolve(1), later()]),
  arrayCallback: () => [1].map(() => { throw new Error("in map"); }),
  jsonParse: () => JSON.parse("{bad"),
  coded: () => { throw new Coded("coded"); },
  cause: () => { throw new Error("outer", { cause: new Error("inner") }); },
  aggregate: () => { throw new AggregateError([new Error("a")], "many"); },
  aggregateAny: () => Promise.any([Promise.reject(new Error("a"))]),
  emptyMessage: () => { throw new Error(); },
  emptyName: () => { const e = new Error("nameless"); e.name = ""; throw e; },
  multiline: () => { throw new Error("one\ntwo"); },
  unicode: () => { throw new Error("é😀"); },
  longMessage: () => { throw new Error("x".repeat(70000)); },
  domException: () => { throw new DOMException("dom", "AbortError"); },
  reference: () => G.nothing.x,
  notDefined: () => (undefinedThing as any),
  notCallable: () => (null as any)(),
  overflow: () => { const f = (): any => f() + 1; return f(); },
  number: () => { throw 42; },
  nil: () => { throw null; },
  undef: () => { throw undefined; },
  object: () => { throw { a: 1, message: "looks like one" }; },
  symbol: () => { throw Symbol("s"); },
  frozen: () => { throw Object.freeze(new Error("frozen")); },
  stackSet: () => { const e = new Error("x"); e.stack = "mine"; throw e; },
  stackRead: () => { try { deep(1); } catch (e: any) { return e.stack; } },
  stackOfThrown: () => { const e = new Error("made early"); void e.stack; e.message = "changed"; throw e; },
  captureStack: () => { const o: any = {}; (Error as any).captureStackTrace(o); return typeof o.stack; },
  convexNull: () => { throw new ConvexError(null as any); },
  convexNested: () => { throw new ConvexError({ a: [1n, new ArrayBuffer(1)] } as any); },
  convexBad: () => { throw new ConvexError({ f: () => 1 } as any); },
  convexUndefined: () => { throw new ConvexError(undefined as any); },
  convexSub: () => { class Mine extends ConvexError<any> { name = "Mine"; } throw new Mine({ x: 1 }); },
  returnFunction: () => () => 1,
  returnSymbol: () => Symbol("q"),
  returnClass: () => new Shape(),
  returnMap: () => new Map([[1, 2]]),
  returnNested: () => ({ a: [{ b: new Date(0) }] }),
  returnBigint: () => 2n ** 64n,
  returnNaN: () => ({ a: NaN, b: -0 }),
  returnPromise: () => Promise.resolve(Promise.resolve(5)),
  returnTyped: () => new Uint8Array(2),
  returnDeep: () => { let o: any = 1; for (let i = 0; i < 70; i++) o = [o]; return o; },
  returnLongArray: () => Array.from({ length: 8193 }, () => 0),
  returnManyFields: () => Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`f${i}`, 1])),
  returnBadField: () => ({ "": 1 }),
  returnUnderscore: () => ({ _x: 1 }),
  never: () => new Promise(() => {}),
  dangling: () => { void later(); return "returned"; },
  danglingHandledLate: async () => { const p = later(); await null; await null; await null; return p.catch((e) => "caught " + e.message); },
  danglingReject: () => { void Promise.reject("plain"); return 1; },
  unknownSyscall: () => said(() => G.Convex.syscall("1.0/nope", "{}")),
  unknownAsyncSyscall: () => G.Convex.asyncSyscall("1.0/nope", "{}"),
  badSyscallJson: () => said(() => G.Convex.syscall("1.0/queryCleanup", "{bad")),
  badSyscallArgs: () => G.Convex.asyncSyscall("1.0/get", "{}"),
  uncatchable: () => { try { return (new Request("http://a") as any).mode; } catch { return "caught"; } },
  uncatchablePerformance: () => (performance as any).timing,
  uncatchableTimeout: () => setTimeout("code" as any, 1),
  uncatchableWrap: () => (crypto.subtle as any).wrapKey("raw", 1, 2, 3),
  uncatchableKw: () => crypto.subtle.importKey("raw", new Uint8Array(16), "AES-KW", true, ["wrapKey"]),
  uncatchableCtor: () => new (G.Crypto as any)(),
  fetch: () => fetch("http://127.0.0.1:1/"),
  fetchCaught: () => fetch("http://127.0.0.1:1/").catch((e) => `caught ${e.name}: ${e.message}`),
  setTimeout: () => new Promise((r) => setTimeout(r, 1)),
  setTimeoutCaught: () => { try { setTimeout(() => {}, 1); return "allowed"; } catch (e: any) { return `caught ${e.name}: ${e.message}`; } },
  setInterval: () => setInterval(() => {}, 1),
  dynamicImport: () => import("./runtimeProbe").then((m) => Object.keys(m).length),
};
declare const undefinedThing: any;
const args = { kind: v.string() };
export const q = query({ args, handler: (ctx, a) => cases[a.kind](ctx) });
export const m = mutation({ args, handler: (ctx, a) => cases[a.kind](ctx) });
export const act = action({ args, handler: (ctx, a) => cases[a.kind](ctx) });
export const kinds = query({ args: {}, handler: () => Object.keys(cases) });
export const iq = internalQuery({ args, handler: (ctx, a) => cases[a.kind](ctx) });
export const im = internalMutation({ args, handler: async (ctx, a) => { await ctx.db.insert("counters", { name: `nested ${a.kind}`, value: 1 }); return cases[a.kind](ctx); } });
export const ia = internalAction({ args, handler: (ctx, a) => cases[a.kind](ctx) });

// What a caller sees when the function it called fails.
export const seen = async (p: Promise<any>) => p.then((r) => ({ ok: r }), (e: any) => ({ name: e?.name, message: e?.message, data: e?.data ?? null, convex: e instanceof ConvexError, isError: e instanceof Error }));
export const nestedQ = query({ args, handler: async (ctx, a) => seen(ctx.runQuery(internal.runtimeErrors.iq, a)) });
export const nestedM = mutation({ args, handler: async (ctx, a) => [await seen(ctx.runMutation(internal.runtimeErrors.im, a)), await seen(ctx.runQuery(internal.runtimeErrors.iq, a)), (await ctx.db.query("counters").withIndex("by_name", (q) => q.eq("name", `nested ${a.kind}`)).collect()).length] });
export const nestedA = action({ args, handler: async (ctx, a) => [await seen(ctx.runQuery(internal.runtimeErrors.iq, a)), await seen(ctx.runMutation(internal.runtimeErrors.im, a)), await seen(ctx.runAction(internal.runtimeErrors.ia, a))] });
export const through = action({ args, handler: (ctx, a): Promise<any> => ctx.runAction(internal.runtimeErrors.ia, a) });
export const throughQ = query({ args, handler: (ctx, a): Promise<any> => ctx.runQuery(internal.runtimeErrors.iq, a) });
export const throughM = action({ args, handler: (ctx, a): Promise<any> => ctx.runMutation(internal.runtimeErrors.im, a) });

export const notWrapped = () => 1;
export const constant = 5;
export default query({ args: {}, handler: () => "the default export" });

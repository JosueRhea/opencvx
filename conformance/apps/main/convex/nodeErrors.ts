"use node";
// Actions in Node.js that fail, print or never end.
import { action, internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { v, ConvexError } from "convex/values";
import { explode } from "./nodeLib/helper";
import fs from "node:fs";
import util from "node:util";

class Shape { explode(): never { throw new Error("from a method"); } static fail(): never { throw new Error("from a static"); } }
class Coded extends Error { code = 7; name = "CodedError"; }
const later = async () => { await null; throw new Error("after await"); };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const G = globalThis as any;

const cases: Record<string, (ctx: any) => any> = {
  none: () => "fine",
  method: () => new Shape().explode(),
  statics: () => Shape.fail(),
  helper: () => explode(),
  later: () => later(),
  promiseAll: () => Promise.all([1, later()]),
  arrayCallback: () => [1].map(() => { throw new Error("in map"); }),
  jsonParse: () => JSON.parse("{bad"),
  coded: () => { throw new Coded("coded"); },
  cause: () => { throw new Error("outer", { cause: new Error("inner") }); },
  emptyMessage: () => { throw new Error(); },
  emptyName: () => { const e = new Error("nameless"); e.name = ""; throw e; },
  multiline: () => { throw new Error("one\ntwo"); },
  unicode: () => { throw new Error("é😀"); },
  longMessage: () => { throw new Error("x".repeat(70000)); },
  domException: () => { throw new DOMException("dom", "AbortError"); },
  reference: () => G.nothing.x,
  number: () => { throw 42; },
  nil: () => { throw null; },
  undef: () => { throw undefined; },
  text: () => { throw "just text"; },
  object: () => { throw { a: 1, message: "looks like one" }; },
  bareObject: () => { throw { a: 1 }; },
  symbol: () => { throw Symbol("s"); },
  frozen: () => { throw Object.freeze(new Error("frozen")); },
  stackSet: () => { const e = new Error("x"); e.stack = "mine"; throw e; },
  stackRead: () => { try { new Shape().explode(); } catch (e: any) { return e.stack.split("\n").slice(0, 3); } },
  stackType: () => typeof new Error("x").stack,
  convex: () => { throw new ConvexError("just text"); },
  convexNull: () => { throw new ConvexError(null as any); },
  convexNested: () => { throw new ConvexError({ a: [1n, new ArrayBuffer(1)] } as any); },
  convexBad: () => { throw new ConvexError({ f: () => 1 } as any); },
  convexSub: () => { class Mine extends ConvexError<any> { name = "Mine"; } throw new Mine({ x: 1 }); },
  fsError: () => fs.readFileSync("/no/such/file"),
  returnFunction: () => () => 1,
  returnMap: () => new Map([[1, 2]]),
  returnDate: () => ({ a: [{ b: new Date(0) }] }),
  returnBigint: () => 2n ** 64n,
  returnNaN: () => ({ a: NaN, b: -0 }),
  returnBuffer: () => Buffer.from("x"),
  returnUndefined: () => undefined,
  returnManyFields: () => Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`f${i}`, 1])),
  returnUnderscore: () => ({ $x: 1 }),
};
export const inner = internalAction({ args: { kind: v.string() }, handler: (ctx, a) => cases[a.kind](ctx) });
export const fail = action({ args: { kind: v.string() }, handler: (ctx, a) => cases[a.kind](ctx) });
export const kinds = action({ args: {}, handler: () => Object.keys(cases) });

// These end the process, or may.
const ends: Record<string, (ctx: any) => any> = {
  rejection: async () => { void later(); await wait(500); return "survived"; },
  rejectionText: async () => { void Promise.reject("plain"); await wait(500); return "survived"; },
  rejectionNull: async () => { void Promise.reject(null); await wait(500); return "survived"; },
  exception: async () => { setTimeout(() => { throw new RangeError("in a timer"); }, 1); await wait(500); return "survived"; },
  exit: async () => { process.exit(); },
  exitCode: async () => { process.exit(3); },
  exitLater: async () => { setTimeout(() => process.exit(1), 1); await wait(500); return "survived"; },
  printsThenExits: async () => { console.log("before the end"); process.exit(0); },
  again: () => "a new process serves",
};
export const end = action({ args: { kind: v.string() }, handler: (ctx, a) => ends[a.kind](ctx) });

const danglers: Record<string, (ctx: any) => any> = {
  mutation: (ctx) => ctx.runMutation(internal.nodeFar.add, { name: "nodeDangling", by: 0 }),
  several: (ctx) => { void ctx.runQuery(internal.nodeFar.read, { name: "x" }); void ctx.runAction(internal.nodeFar.slow, { ms: 200 }); },
  storage: (ctx) => ctx.storage.getUrl("kg2abcdefghjkmnpqrstvwxyz012345678").catch(() => {}),
  timer: () => setTimeout(() => {}, 200),
};
export const dangling = action({ args: { kind: v.string() }, handler: async (ctx, { kind }) => { void danglers[kind](ctx); return kind; } });

const prints: Record<string, () => any> = {
  primitives: () => console.log("s", 1, -0, 1.5, NaN, true, null, undefined, 10n, Symbol("y")),
  none: () => console.log(),
  strings: () => console.log("a\nb", ["a\nb", "it's"], { k: "v" }),
  objects: () => console.log({}, [], { a: 1, "b-c": 2 }, { nested: { deeper: { deepest: { bottom: 1 } } } }),
  longArray: () => console.log(Array.from({ length: 150 }, (_, i) => i)),
  classes: () => console.log(new Shape(), Shape, () => 1, function named() {}),
  collections: () => console.log(new Map([["k", { a: 1 }]]), new Set([1, "x"])),
  builtins: () => console.log(new Date(0), /re/g, Promise.resolve(1), Buffer.from("ab"), new URL("http://a/b?c=1")),
  custom: () => console.log({ [util.inspect.custom]: () => "custom text" }),
  circular: () => { const o: any = { a: 1 }; o.self = o; console.log(o); },
  error: () => console.log(new RangeError("shown").message),
  levels: () => { console.debug("d"); console.info("i"); console.warn("w"); console.error("e"); },
  trace: () => console.trace("tr", 1),
  timers: () => { console.time(); console.time(); console.timeLog("nope"); console.timeEnd("nope"); console.time("t"); },
  others: () => { console.table([1]); console.dir({ a: 1 }); console.count(); console.assert(false, "x"); console.group("g"); console.log("in a group"); console.groupEnd(); },
  members: () => ["log", "table", "dir", "count", "assert", "group", "clear", "Console"].map((k) => typeof (console as any)[k]),
  format: () => console.log("%s is %d", "x", 5),
  longString: () => console.log("a".repeat(40000)),
  longParts: () => console.log("a".repeat(20000), "b".repeat(20000), "c"),
  direct: () => { process.stdout.write("written to stdout\n"); process.stderr.write("written to stderr\n"); },
  thenThrow: () => { console.log("before"); throw new Error("after a log"); },
};
// These never end by themselves.
const endless: Record<string, () => any> = { waits: () => new Promise(() => {}), sleeps: () => wait(1e7), spins: () => { for (;;); }, prints: async () => { console.log("so far"); await wait(1e7); } };
export const never = action({ args: { kind: v.string() }, handler: (_, a) => endless[a.kind]() });
export const print = action({ args: { kind: v.string() }, handler: (_, a) => prints[a.kind]() ?? null });
export const printKinds = action({ args: {}, handler: () => Object.keys(prints) });
export const printMany = action({ args: { n: v.number(), size: v.optional(v.number()) }, handler: (_, a) => { for (let i = 0; i < a.n; i++) console.log(a.size ? "z".repeat(a.size) : i); return a.n; } });
export const timed = action({ args: {}, handler: () => { console.time("x"); console.timeLog("x", "more"); console.timeEnd("x"); } });

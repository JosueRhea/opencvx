import "./trace";
import { query, action } from "./_generated/server";
import { v } from "convex/values";

class Plain { x = 1; }
class Tagged { get [Symbol.toStringTag]() { return "Tag"; } }
const kinds: Record<string, () => any> = {
  primitives: () => console.log("s", 1, -0, 1.5, NaN, true, null, undefined, 10n, Symbol("y")),
  none: () => console.log(),
  strings: () => console.log("a\nb", ["a\nb", "it's", 'say "hi"', "tab\t", "\u0001", "é"], { k: "v" }),
  objects: () => console.log({}, [], { a: 1, "b-c": 2, 3: "x" }, { nested: { deeper: { deepest: { bottom: 1 } } } }, Object.create(null)),
  sparse: () => console.log([1, , 3], [undefined, null], Object.assign([1], { extra: 2 })),
  longArray: () => console.log(Array.from({ length: 150 }, (_, i) => i)),
  wide: () => console.log(Object.fromEntries(Array.from({ length: 30 }, (_, i) => ["key" + i, "value" + i]))),
  classes: () => console.log(new Plain(), new Tagged(), Plain, () => 1, function named() {}, async () => {}, class {}),
  collections: () => console.log(new Map<any, any>([["k", { a: 1 }], [{ o: 1 }, 2]]), new Set([1, "x"]), new WeakMap(), new WeakSet(), new WeakRef({})),
  builtins: () => console.log(new Date(0), /re/g, new Error("boom").message, new Number(5), new String("s"), new Boolean(true), Object(5n), Object(Symbol("z")), Promise.resolve(1), new Proxy({ a: 1 }, {})),
  bytes: () => console.log(new Uint8Array([1, 2]), new ArrayBuffer(2), new DataView(new ArrayBuffer(1)), new Float64Array([1.5])),
  symbols: () => console.log({ [Symbol("k")]: 1, a: 2 }),
  getters: () => console.log({ get g() { return 5; }, set s(_: any) {} }),
  circular: () => { const o: any = { a: 1 }; o.self = o; console.log(o); },
  web: () => console.log(new URL("http://a/b?c=1"), new URLSearchParams("a=1"), new Headers({ a: "1" }), new Blob(["x"], { type: "t/x" }), new AbortController().signal.aborted, process.env, new Date(NaN)),
  error: () => console.log(new RangeError("shown")),
  errorIn: () => console.log({ e: new TypeError("inside") }),
  errorProps: () => console.log(Object.assign(new Error("props"), { code: 5 })),
  levels: () => { console.debug("d"); console.info("i"); console.warn("w"); console.error("e"); },
  trace: () => console.trace("tr", 1),
  timers: () => { console.time(); console.time(); console.timeLog("nope"); console.timeEnd("nope"); console.time("t"); },
  missing: () => ["count", "dir", "table", "group", "assert", "clear", "groupEnd", "countReset", "dirxml", "profile"].map((k) => typeof (console as any)[k]),
  members: () => Object.keys(console),
  format: () => console.log("%s is %d %o %%", "x", 5, { a: 1 }),
  longString: () => console.log("a".repeat(40000)),
  longParts: () => console.log("a".repeat(20000), "b".repeat(20000), "c"),
  longInObject: () => console.log({ s: "z".repeat(33000) }),
  toJson: () => console.log({ toJSON() { return "no"; } }, { inspect() { return "custom"; } }, { toString() { return "str"; } }),
  html: () => console.log("<b>&amp;</b>"),
};
export const log = query({ args: { kind: v.string() }, handler: (_, a) => kinds[a.kind]() ?? null });
export const logA = action({ args: { kind: v.string() }, handler: (_, a) => kinds[a.kind]() ?? null });
export const many = query({ args: { n: v.number() }, handler: (_, a) => { for (let i = 0; i < a.n; i++) console.log(i); return a.n; } });
export const manyA = action({ args: { n: v.number() }, handler: (_, a) => { for (let i = 0; i < a.n; i++) console.log(i); return a.n; } });
export const names = query({ args: {}, handler: () => Object.keys(kinds) });
export const timed = query({ args: {}, handler: () => { console.time("x"); console.timeLog("x", "more", { a: 1 }); console.timeEnd("x"); } });
export const thenThrow = query({ args: {}, handler: () => { console.log("before"); throw new Error("after a log"); } });

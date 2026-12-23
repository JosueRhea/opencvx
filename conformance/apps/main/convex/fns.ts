import "./trace";
import { query, mutation, action, internalQuery } from "./_generated/server";
import { v, ConvexError } from "convex/values";

export const echo = query({ args: { v: v.any() }, handler: (_, a) => a.v });
export const noValidator = query(async (_: any, a: any) => ({ got: a }));
export const returnsUndefined = query({ args: {}, handler: () => undefined });
export const secret = internalQuery({ args: {}, handler: () => "hidden" });
export const typed = query({
  args: {
    s: v.optional(v.string()),
    n: v.optional(v.number()),
    big: v.optional(v.int64()),
    b: v.optional(v.boolean()),
    by: v.optional(v.bytes()),
    nul: v.optional(v.null()),
    id: v.optional(v.id("messages")),
    arr: v.optional(v.array(v.string())),
    rec: v.optional(v.record(v.string(), v.number())),
    obj: v.optional(v.object({ x: v.number(), y: v.optional(v.string()) })),
    un: v.optional(v.union(v.literal("a"), v.literal(1), v.object({ z: v.null() }))),
  },
  handler: (_, a) => a,
});
export const required = query({ args: { must: v.string() }, handler: (_, a) => a.must });
export const badReturn = query({ args: { v: v.any() }, returns: v.object({ ok: v.boolean() }), handler: (_, a) => a.v });

const boom = (kind: string): any => {
  switch (kind) {
    case "error": throw new Error("plain failure");
    case "type": return (undefined as any).nope;
    case "convex": throw new ConvexError({ code: 42, why: ["a", { b: null }] });
    case "convexString": throw new ConvexError("just text");
    case "string": throw "a bare string";
    case "custom": { class Mine extends TypeError {} throw new Mine("subclassed"); }
    case "badReturn": return () => 1;
    case "date": return new Date(0);
    case "nestedUndefined": return { a: undefined, b: [1] };
    case "undefinedInArray": return [undefined];
    case "badKey": return { $x: 1 };
    case "nonAscii": return { "é": 1 };
    case "loop": for (;;) {}
  }
  return "no such kind";
};
export const throwQ = query({ args: { kind: v.string() }, handler: (_, a) => boom(a.kind) });
export const throwM = mutation({
  args: { kind: v.string() },
  handler: async (ctx, a) => {
    await ctx.db.insert("counters", { name: "rolledback", value: 1 });
    return boom(a.kind);
  },
});
export const throwA = action({ args: { kind: v.string() }, handler: (_, a) => boom(a.kind) });
export const logs = query({
  args: {},
  handler: () => {
    console.log("text", 1, true, null, undefined, 1.5, 10n);
    console.log({ a: 1, b: { c: [1, 2, { d: "x" }] } }, ["s"], new Map([["k", 1]]), new Set([1]));
    console.warn("warned");
    console.error("errored", new Error("inside").message);
    console.info("info");
    console.debug("debug");
    return null;
  },
});

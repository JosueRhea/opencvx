// A module that lets the backend keep what it has loaded for the next call. Whether that happens is up to the backend.
import { query, mutation, action } from "./_generated/server";
import { makeFunctionReference as ref } from "convex/server";
import { v } from "convex/values";

export const experimental_reuseContext = true;

console.log("loaded");
let calls = 0;
let spoiled = false;
const at = Date.now(), luck = Math.random(), word = process.env.REUSE_WORD ?? null;
const G = globalThis as any;
const look = () => ({ calls: ++calls, global: (G.reuseCalls = (G.reuseCalls ?? 0) + 1), spoiled, at, luck, word, now: Date.now(), dice: Math.random() });

export const count = query({ args: { salt: v.number() }, handler: () => look() });
export const countM = mutation({ args: { salt: v.number() }, handler: () => look() });
export const countA = action({ args: { salt: v.number() }, handler: () => look() });
// Works with every kind of system call, and calls its own module.
export const work = mutation({
  args: { salt: v.number() },
  handler: async (ctx, { salt }) => {
    calls++;
    const id = await ctx.db.insert("notes" as any, { body: `reuse ${salt}` } as any);
    const got: any = await ctx.db.get(id as any);
    const again = await ctx.runQuery(ref<"query">("reuse:count"), { salt });
    await ctx.db.delete(id as any);
    return { body: got.body, gone: await ctx.db.get(id as any), again: again.calls >= 1, identity: await ctx.auth.getUserIdentity() };
  },
});
export const spoil = query({
  args: { salt: v.number(), how: v.string() },
  handler: async (_, { how }) => {
    spoiled = true;
    calls++;
    if (how === "throw") throw new Error("spoiled on purpose");
    if (how === "never") await new Promise(() => {});
    void Promise.reject(new Error("nobody handles this"));
  },
});
export const word1 = query({ args: {}, handler: () => word });

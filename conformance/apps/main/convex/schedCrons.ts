import "./trace";
import { internalMutation, internalAction } from "./_generated/server";
import { v } from "convex/values";

// What the log of a cron run keeps: long results and many lines are cut.
export const talks = internalMutation({ args: { times: v.number() }, handler: (_, { times }) => { for (let i = 0; i < times; i++) console.log("line", i); return { times, big: 5n }; } });
export const long = internalMutation({ args: {}, handler: () => { for (let i = 0; i < 60; i++) console.log("a line that takes some room", i); return "r".repeat(3000); } });
export const longA = internalAction({ args: {}, handler: async () => { console.warn("careful"); return [1, { a: null }]; } });
export const slow = internalAction({ args: {}, handler: async () => { await new Promise((r) => setTimeout(r, 2600)); return "slow"; } });

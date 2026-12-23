// Writes for those who follow a deployment from outside.
import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

const TABLES = ["notes", "streamingLoose"];

// A commit of `n` random changes to two tables.
export const churn = mutation({
  args: { n: v.number(), grow: v.number() },
  handler: async (ctx, { n, grow }) => {
    for (let i = 0; i < n; i++) {
      const table = TABLES[Math.floor(Math.random() * 2)] as any;
      const near = ctx.db.query(table).withIndex("by_creation_time", (q: any) => q.gt("_creationTime", Date.now() - Math.random() * 20000));
      const d = Math.random() < grow ? null : await near.first();
      if (!d) await ctx.db.insert(table, { box: "streaming", body: Math.random() });
      else if (Math.random() < 0.5) await ctx.db.patch(d._id, { body: Math.random() });
      else await ctx.db.delete(d._id);
    }
  },
});
export const everything = query({ args: { table: v.string() }, handler: (ctx, { table }) => ctx.db.query(table as any).collect() });
export const drop = mutation({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.db.delete(id as any) });

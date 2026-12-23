import "./trace";
import { mutation, query } from "./_generated/server";
import { v } from "convex/values";

// Runs steps in one transaction, so that they get one timestamp. `["insert", table, doc]` gives an ID, which
// later steps of the same call can name as `#0`, `#1`, ...
export const write = mutation({
  args: { steps: v.array(v.any()) },
  handler: async (ctx, { steps }) => {
    const ids: any[] = [];
    const id = (x: string) => (x.startsWith("#") ? ids[+x.slice(1)] : x);
    for (const [op, a, b] of steps) {
      if (op === "insert") ids.push(await ctx.db.insert(a, b));
      else if (op === "patch") await ctx.db.patch(id(a), b);
      else if (op === "replace") await ctx.db.replace(id(a), b);
      else if (op === "delete") await ctx.db.delete(id(a));
      else if (op === "fill") for (let i = 0; i < b; i++) await ctx.db.insert(a, { k: i });
      else if (op === "clear") for (const d of await ctx.db.query(a).collect()) await ctx.db.delete(d._id);
    }
    return ids;
  },
});
export const all = query({ args: { table: v.string() }, handler: (ctx, { table }) => ctx.db.query(table as any).collect() });

import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  // Lists kept as rows: position `n` of list `k` holds `v`, written by the commit at `ts`.
  cells: defineTable({ k: v.string(), n: v.number(), v: v.string(), ts: v.int64() }).index("by_k", ["k", "n"]),
  // The same kind of list, kept in one document.
  lists: defineTable({ k: v.string(), items: v.array(v.object({ v: v.string(), ts: v.int64() })) }).index("by_k", ["k"]),
  accounts: defineTable({ owner: v.number(), money: v.number() }).index("by_owner", ["owner"]),
  names: defineTable({ name: v.string(), by: v.string() }).index("by_name", ["name"]),
  shifts: defineTable({ pair: v.number(), who: v.number(), on: v.boolean() }).index("by_pair", ["pair"]),
  notes: defineTable({ box: v.string(), body: v.any() }).index("by_box", ["box"]).searchIndex("text", { searchField: "body", filterFields: ["box"] }),
  files: defineTable({ box: v.string(), id: v.id("_storage") }),
});

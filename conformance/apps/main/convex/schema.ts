import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  messages: defineTable({
    channel: v.string(),
    body: v.string(),
    n: v.optional(v.number()),
    author: v.optional(v.object({ name: v.string(), age: v.optional(v.number()) })),
  })
    .index("by_channel", ["channel"])
    .index("by_channel_n", ["channel", "n"])
    .index("by_author", ["author.name"])
    .searchIndex("search_body", { searchField: "body", filterFields: ["channel"] }),
  anything: defineTable(v.any()).index("by_v", ["v"]).index("by_k_v", ["k", "v"]),
  strict: defineTable({
    s: v.string(),
    num: v.number(),
    big: v.int64(),
    b: v.boolean(),
    bytes: v.bytes(),
    nul: v.null(),
    arr: v.array(v.number()),
    rec: v.record(v.string(), v.number()),
    lit: v.union(v.literal("a"), v.literal(2), v.literal(true)),
    ref: v.optional(v.id("messages")),
  }),
  shapes: defineTable(
    v.union(v.object({ kind: v.literal("circle"), r: v.number() }), v.object({ kind: v.literal("sq"), side: v.number() })),
  ),
  imported: defineTable({ name: v.string(), value: v.number() }),
  counters: defineTable({ name: v.string(), value: v.number() }).index("by_name", ["name"]),
  syncItems: defineTable({ box: v.string(), item: v.any() }).index("by_box", ["box"]),
  vectors: defineTable({ tag: v.string(), e: v.array(v.float64()) }).vectorIndex("by_e", {
    vectorField: "e",
    dimensions: 3,
    filterFields: ["tag"],
  }),
  dataDocs: defineTable(v.any()).index("by_k", ["k"]).index("by_k_v", ["k", "v"]).index("by_deep", ["o.p.q", "k"]),
  dataBig: defineTable(v.any()).index("by_k", ["k"]),
  dataTyped: defineTable({
    name: v.string(),
    tags: v.optional(v.array(v.object({ label: v.string(), weight: v.optional(v.number()) }))),
    meta: v.optional(v.record(v.string(), v.union(v.number(), v.null()))),
    owner: v.optional(v.union(v.id("messages"), v.id("dataDocs"))),
    file: v.optional(v.id("_storage")),
    state: v.optional(v.union(v.object({ kind: v.literal("on"), since: v.number() }), v.object({ kind: v.literal("off") }))),
    stamp: v.optional(v.int64()),
  }).index("by_name", ["name"]).index("by_stamp", ["stamp"]),
  filesRows: defineTable({ name: v.string(), value: v.optional(v.number()), note: v.optional(v.string()), ref: v.optional(v.id("filesRefs")), file: v.optional(v.id("_storage")) }).index("by_name", ["name"]),
  filesRefs: defineTable({ label: v.string() }),
  filesAny: defineTable(v.any()).index("by_k", ["k"]),
  opsRows: defineTable({ k: v.string(), text: v.string() }).index("by_k", ["k"]),
  searchDocs: defineTable(v.any()).index("by_n", ["n"])
    .searchIndex("by_text", { searchField: "text", filterFields: ["lang", "kind", "o.p"] })
    .searchIndex("by_deep", { searchField: "o.text" }),
  searchVecs: defineTable(v.any()).index("by_n", ["n"])
    .vectorIndex("by_v", { vectorField: "v", dimensions: 4, filterFields: ["tag", "kind", "o.p"] })
    .vectorIndex("by_wide", { vectorField: "o.wide", dimensions: 100 })
    .vectorIndex("by_large", { vectorField: "large", dimensions: 1536, filterFields: ["tag"] }),
});

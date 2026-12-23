import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

const streamingFields = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`f${i}`, v.optional(v.number())]));

export default defineSchema({
  realLimits: defineTable({ k: v.number(), x: v.any() }).index("by_k", ["k"]),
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
    .vectorIndex("by_mid", { vectorField: "mid", dimensions: 27 })
    .vectorIndex("by_wide", { vectorField: "o.wide", dimensions: 100 })
    .vectorIndex("by_large", { vectorField: "large", dimensions: 1536, filterFields: ["tag"] }),
  streamingRows: defineTable(v.any()),
  streamingMore: defineTable(v.any()),
  streamingMany: defineTable(v.any()),
  streamingShape: defineTable(v.any()),
  streamingTyped: defineTable({
    name: v.string(),
    data: v.record(v.string(), v.number()),
    big: v.optional(v.int64()),
    raw: v.optional(v.bytes()),
    ref: v.optional(v.id("streamingRows")),
    kind: v.optional(v.union(v.literal("a"), v.literal(2), v.null())),
    list: v.optional(v.array(v.object({ x: v.number(), y: v.optional(v.any()) }))),
    flag: v.optional(v.boolean()),
  }),
  streamingUnion: defineTable(v.union(v.object({ a: v.record(v.string(), v.number()) }), v.object({ b: v.string() }))),
  // More fields than a shape can list.
  streamingWide: defineTable({
    ...streamingFields,
    name: v.string(),
    data: v.optional(v.record(v.string(), v.number())),
    byId: v.optional(v.record(v.id("streamingRows"), v.object({ x: v.number() }))),
    big: v.optional(v.int64()),
    raw: v.optional(v.bytes()),
    ref: v.optional(v.id("streamingRows")),
    file: v.optional(v.id("_storage")),
    kind: v.optional(v.union(v.literal("a"), v.literal(2), v.literal(3n), v.literal(true), v.null())),
    list: v.optional(v.array(v.object({ x: v.number(), y: v.optional(v.any()) }))),
    flag: v.optional(v.boolean()),
    deep: v.optional(v.object({ o: v.optional(v.object({})), l: v.array(v.array(v.string())) })),
    one: v.optional(v.union(v.string())),
    maybe: v.optional(v.union(v.object({ a: v.number() }), v.null())),
    any: v.optional(v.any()),
  }),
  streamingWideInner: defineTable({ ...streamingFields, inner: v.optional(v.union(v.object({ a: v.number() }), v.object({ b: v.number() }))) }),
  streamingWideUnion: defineTable(v.union(v.object(streamingFields), v.object({ b: v.string() }))),
  streamingImport: defineTable({ id: v.number(), name: v.optional(v.string()) }),
});

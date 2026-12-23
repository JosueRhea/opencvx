import { query } from "./_generated/server";
import { v } from "convex/values";

export const literals = query({ args: { x: v.union(v.literal(0), v.literal(0.1), v.literal(5n), v.literal("é")) }, handler: () => "accepted" });
export const members = query({ args: { x: v.union(v.object({ a: v.string(), k: v.literal("a") }), v.object({ b: v.array(v.union(v.object({ q: v.null() }), v.id("messages"))), k: v.literal("b") })) }, handler: () => "accepted" });

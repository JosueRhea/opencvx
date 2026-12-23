import "./trace";
import { action, httpAction, internalMutation, mutation, query } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { v, ConvexError } from "convex/values";

declare const Convex: any;

export const read = query({
  args: { k: v.string() },
  handler: async (ctx, a) => {
    console.log("reading", a.k, { deep: [1, 2] });
    console.warn("warned");
    console.error("errored");
    console.info("info");
    console.debug("debug");
    return (await ctx.db.query("opsRows").withIndex("by_k", (q) => q.eq("k", a.k)).collect()).length;
  },
});
export const write = mutation({
  args: { k: v.string(), text: v.optional(v.string()) },
  handler: async (ctx, a) => {
    console.log("before");
    const n: number = await ctx.runQuery(api.ops.read, { k: a.k });
    console.log("after", n);
    return await ctx.db.insert("opsRows", { k: a.k, text: a.text ?? "" });
  },
});
export const quiet = query({ args: { n: v.number() }, handler: (_, a) => a.n });
export const long = query({ args: { fresh: v.optional(v.number()) }, handler: () => { console.log("x".repeat(40000), "tail"); console.log("y".repeat(32766)); console.log("é".repeat(20000)); return null; } });
export const many = query({ args: { n: v.number() }, handler: (_, a) => { for (let i = 0; i < a.n; i++) console.log("line", i); return null; } });
export const fails = mutation({ args: { how: v.string() }, handler: async (ctx, a) => {
  console.log("about to fail");
  await ctx.db.insert("opsRows", { k: "never", text: "" });
  if (a.how === "convex") throw new ConvexError({ why: a.how });
  throw new Error("failed as asked: " + a.how);
} });
export const later = internalMutation({ args: { k: v.string() }, handler: async (ctx, a) => { console.log("later", a.k); await ctx.db.insert("opsRows", { k: a.k, text: "later" }); } });
export const act = action({
  args: { k: v.string(), fail: v.optional(v.boolean()), wait: v.optional(v.number()) },
  handler: async (ctx, a) => {
    console.log("act starts");
    await ctx.runMutation(api.ops.write, { k: a.k });
    const n: number = await ctx.runQuery(api.ops.read, { k: a.k });
    if (a.wait) await new Promise((r) => setTimeout(r, a.wait));
    await ctx.scheduler.runAfter(0, internal.ops.later, { k: a.k + "-later" });
    console.log("act ends", n);
    if (a.fail) throw new Error("the action failed");
    return n;
  },
});
export const page = httpAction(async (ctx, req) => {
  const u = new URL(req.url);
  console.log("page", u.pathname);
  if (u.searchParams.get("fail")) throw new Error("the page failed");
  await ctx.runQuery(api.ops.quiet, { n: 7 });
  return new Response("page", { status: Number(u.searchParams.get("status") ?? 200) });
});
export const bump = mutation({ args: { ms: v.number() }, handler: async (ctx, a) => {
  const row = await ctx.db.query("opsRows").withIndex("by_k", (q) => q.eq("k", "bump")).first();
  const until = Date.now() + a.ms;
  let n = 0;
  for (let i = 0; i < a.ms * 20000; i++) n += i % 7;
  if (row) await ctx.db.patch(row._id, { text: String(Number(row.text) + 1) }); else await ctx.db.insert("opsRows", { k: "bump", text: "1" });
  return n > until;
} });
export const heavy = mutation({ args: { bytes: v.number() }, handler: async (ctx, a) => {
  for (let left = a.bytes; left > 0; left -= 900_000) await ctx.db.insert("opsRows", { k: "heavy", text: "h".repeat(Math.min(left, 900_000)) });
} });

export const clear = mutation({ args: { k: v.string() }, handler: async (ctx, a) => {
  const rows = await ctx.db.query("opsRows").withIndex("by_k", (q) => q.eq("k", a.k)).take(3);
  for (const r of rows) await ctx.db.delete(r._id);
  return rows.length;
} });

/// Raw system calls, and what they say.
const raw = async (kind: "syscall" | "asyncSyscall", op: string, args: any) => {
  console.log("@@syscall " + op);
  try { return { ok: JSON.parse(await Convex[kind](op, typeof args === "string" ? args : JSON.stringify(args))) }; } catch (e: any) { return { error: String(e?.message ?? e) }; }
};
const calls = { calls: v.array(v.array(v.any())) };
const all = async (cs: any[]) => { const out = []; for (const [kind, op, args] of cs) out.push(await raw(kind, op, args)); return out; };
export const rawQ = query({ args: calls, handler: (_, a) => all(a.calls) });
export const rawM = mutation({ args: calls, handler: (_, a) => all(a.calls) });
export const rawA = action({ args: calls, handler: (_, a) => all(a.calls) });
/// The time of the snapshot, next to that of the newest document.
export const snapshot = query({ args: {}, handler: async (ctx) => {
  console.log("@@syscall 1.0/getSnapshotTs");
  const ts = JSON.parse(Convex.syscall("1.0/getSnapshotTs", "{}"));
  return { kind: Object.keys(ts), rows: (await ctx.db.query("opsRows").take(1)).length };
} });
export const ts = mutation({ args: {}, handler: () => { console.log("@@syscall 1.0/getSnapshotTs"); return JSON.parse(Convex.syscall("1.0/getSnapshotTs", "{}")).$integer as string; } });

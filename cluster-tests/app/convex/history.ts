// Transactions whose histories a checker can judge: see cluster-tests/lib/checker.mjs.
import { query, mutation } from "./_generated/server";
import { v } from "convex/values";

// Lists whose names begin with "d" live in one document, the others in rows.
const read = async (db: any, k: string): Promise<{ v: string; ts: any }[]> =>
  k[0] === "d"
    ? ((await db.query("lists").withIndex("by_k", (q: any) => q.eq("k", k)).unique())?.items ?? [])
    : await db.query("cells").withIndex("by_k", (q: any) => q.eq("k", k)).collect();
const shown = (xs: { v: string }[]) => xs.map((x) => x.v);

// Reads every list in `read`, then appends `item` to every list in `add`. Answers with what it read and
// with the timestamp of its own commit.
export const txn = mutation({
  args: { read: v.array(v.string()), add: v.array(v.string()), item: v.string() },
  handler: async (ctx, a) => {
    const ts = ctx.db.vars.commitTs as any;
    const seen: Record<string, string[]> = {};
    for (const k of a.read) seen[k] = shown(await read(ctx.db, k));
    for (const k of a.add) {
      if (k[0] === "d") {
        const l = await ctx.db.query("lists").withIndex("by_k", (q) => q.eq("k", k)).unique();
        if (l) await ctx.db.patch(l._id, { items: [...l.items, { v: a.item, ts }] });
        else await ctx.db.insert("lists", { k, items: [{ v: a.item, ts }] });
      } else {
        const last = await ctx.db.query("cells").withIndex("by_k", (q) => q.eq("k", k)).order("desc").first();
        await ctx.db.insert("cells", { k, n: (last?.n ?? -1) + 1, v: a.item, ts });
      }
    }
    return { seen, ts };
  },
});
export const look = query({
  args: { read: v.array(v.string()) },
  handler: async (ctx, a) => {
    const seen: Record<string, string[]> = {};
    for (const k of a.read) seen[k] = shown(await read(ctx.db, k));
    return seen;
  },
});
export const whole = query({ args: { k: v.string() }, handler: async (ctx, { k }) => (await read(ctx.db, k)).map((x) => ({ v: x.v, ts: String(x.ts) })) });

export const openAccounts = mutation({
  args: { n: v.number() },
  handler: async (ctx, { n }) => { for (let owner = 0; owner < n; owner++) await ctx.db.insert("accounts", { owner, money: 100 }); },
});
export const transfer = mutation({
  args: { from: v.number(), to: v.number(), amount: v.number() },
  handler: async (ctx, { from, to, amount }) => {
    const get = (o: number) => ctx.db.query("accounts").withIndex("by_owner", (q) => q.eq("owner", o)).unique();
    const [a, b] = [await get(from), await get(to)];
    if (from === to || a!.money < amount) return false;
    await ctx.db.patch(a!._id, { money: a!.money - amount });
    await ctx.db.patch(b!._id, { money: b!.money + amount });
    return true;
  },
});
export const balances = query({ args: {}, handler: async (ctx) => (await ctx.db.query("accounts").withIndex("by_owner").collect()).map((a) => a.money) });

// Of all who want a name, one gets it.
export const claim = mutation({
  args: { name: v.string(), by: v.string() },
  handler: async (ctx, { name, by }) => {
    const taken = await ctx.db.query("names").withIndex("by_name", (q) => q.eq("name", name)).first();
    if (!taken) await ctx.db.insert("names", { name, by });
    return taken?.by ?? by;
  },
});
export const names = query({ args: {}, handler: async (ctx) => (await ctx.db.query("names").collect()).map((n) => [n.name, n.by]) });

// Write skew: two are on duty, and each may leave only while the other stays.
export const hire = mutation({ args: { pairs: v.number() }, handler: async (ctx, { pairs }) => { for (let pair = 0; pair < pairs; pair++) for (const who of [0, 1]) await ctx.db.insert("shifts", { pair, who, on: true }); } });
export const leave = mutation({
  args: { pair: v.number(), who: v.number() },
  handler: async (ctx, { pair, who }) => {
    const both = await ctx.db.query("shifts").withIndex("by_pair", (q) => q.eq("pair", pair)).collect();
    if (!both.some((s) => s.who !== who && s.on)) return false;
    await ctx.db.patch(both.find((s) => s.who === who)!._id, { on: false });
    return true;
  },
});
export const back = mutation({ args: { pair: v.number() }, handler: async (ctx, { pair }) => { for (const s of await ctx.db.query("shifts").withIndex("by_pair", (q) => q.eq("pair", pair)).collect()) if (!s.on) await ctx.db.patch(s._id, { on: true }); } });
export const duty = query({ args: {}, handler: async (ctx) => { const on: Record<string, number> = {}; for (const s of await ctx.db.query("shifts").collect()) on[s.pair] = (on[s.pair] ?? 0) + (s.on ? 1 : 0); return on; } });

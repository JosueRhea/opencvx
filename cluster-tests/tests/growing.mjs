// Indexes come and go while two nodes write to their table, and a page keeps its end on another node.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { startCluster, deploy, call } from "../lib/cluster.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const FUNCTIONS = (indexed) => `
import { query, mutation } from "./_generated/server";
export const fill = mutation({ args: {}, handler: async (ctx) => { for (let i = 0; i < 1000; i++) await ctx.db.insert("notes", { box: "g" + (i % 7), body: i }); } });
export const churn = mutation({ args: {}, handler: async (ctx) => {
  const at = Math.random() * Date.now();
  const some = await ctx.db.query("notes").withIndex("by_creation_time", (q) => q.gt("_creationTime", Date.now() - Math.random() * 60000)).take(3);
  if (some[0]) await ctx.db.patch(some[0]._id, { body: Math.floor(Math.random() * 1000) });
  if (some[1]) await ctx.db.delete(some[1]._id);
  await ctx.db.insert("notes", { box: "g" + Math.floor(Math.random() * 7), body: Math.floor(at) % 1000 });
} });
${indexed ? `export const same = query({ args: { salt: v.any() }, handler: async (ctx) => {
  const key = (d) => JSON.stringify([d.body, d.box, d._creationTime, d._id]);
  const full = (await ctx.db.query("notes").collect()).map(key).sort();
  const got = await ctx.db.query("notes").withIndex("by_body").collect();
  const ordered = got.every((d, i) => !i || got[i - 1].body <= d.body);
  const listed = got.map(key).sort();
  return { full: full.length, listed: listed.length, same: full.join() === listed.join(), ordered };
} });`.replace(/^/, 'import { v } from "convex/values";\n') : ""}`;

/// Subscribes to one query on `node` and returns the first transition's change.
const first = (node, args, journal) => new Promise((ok, no) => {
  const ws = new WebSocket(`${node.url.replace("http", "ws")}/api/1.52.0/sync`, { perMessageDeflate: false });
  ws.on("error", no);
  ws.on("open", () => {
    ws.send(JSON.stringify({ type: "Connect", sessionId: randomUUID(), connectionCount: 0, lastCloseReason: null, clientTs: Date.now() }));
    ws.send(JSON.stringify({ type: "ModifyQuerySet", baseVersion: 0, newVersion: 1, modifications: [{ type: "Add", queryId: 0, udfPath: "work:page", args: [args], journal }] }));
  });
  ws.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "Transition" && m.modifications.length) ws.close(), ok(m.modifications[0]); });
});

export default async (t) => {
  const c = await startCluster({ nodes: 2, workers: 3 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cluster-growing-"));
  const version = (indexed) => {
    const app = path.join(dir, `${indexed}`);
    fs.cpSync(path.join(here, "../app"), app, { recursive: true, filter: (p) => !p.includes("node_modules") });
    fs.writeFileSync(path.join(app, "convex/grow.ts"), FUNCTIONS(indexed));
    if (indexed) { const f = path.join(app, "convex/schema.ts"); fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace('.index("by_box", ["box"]).searchIndex', '.index("by_box", ["box"]).index("by_body", ["body", "box"]).searchIndex')); }
    return app;
  };
  let on = true;
  try {
    const [a, b] = c.nodes, key = c.keys.main, plain = version(false), indexed = version(true);
    await deploy(a.url, key, plain);
    for (let i = 0; i < 4; i++) await call(a.url, "mutation", "grow:fill");
    let writes = 0; const failed = new Set();
    // They contend for the same documents as well, and a mutation that lost every time may say so.
    const writers = Array.from({ length: 6 }, async (_, i) => { while (on) try { await call(c.nodes[i % 2].url, "mutation", "grow:churn"); writes++; } catch (e) { if (!e.message.includes("changed while this mutation was being run")) failed.add(e.message.slice(0, 200)); } });
    const seen = [];
    for (let round = 0; round < 3; round++) {
      const before = writes;
      await deploy(c.nodes[round % 2].url, key, indexed);
      const during = writes - before;
      for (let i = 0; i < 10; i++) seen.push(await call(c.nodes[i % 2].url, "query", "grow:same", { salt: `${round} ${i}` }));
      t.say(`round ${round}: ${during} writes during the push; ${JSON.stringify(seen.at(-1))}`);
      if (round < 2) await deploy(c.nodes[(round + 1) % 2].url, key, plain);
    }
    on = false;
    await Promise.all(writers);
    seen.push(await call(a.url, "query", "grow:same", { salt: "end" }));
    t.check("a new index holds exactly the documents of its table", seen.every((x) => x.same && x.ordered), JSON.stringify(seen.filter((x) => !x.same || !x.ordered).slice(0, 3)));
    t.check("and no write fails because of it", !failed.size, [...failed].slice(0, 3).join("; "));

    for (const body of [1, 2, 3, 4, 5]) await call(a.url, "mutation", "work:put", { box: "p", body });
    const args = { box: "p", paginationOpts: { numItems: 3, cursor: null } };
    const one = await first(a, args, null);
    // Two of the three on the page go, so that a page without a journal would reach further.
    const db = await call(a.url, "query", "work:all").then((xs) => xs.filter((x) => x[1] === "p" && x[2] < 3).map((x) => x[0]));
    for (const id of db) await call(b.url, "mutation", "work:remove", { id });
    const left = (await call(a.url, "query", "work:list", { box: "p" })).join();
    const two = await first(b, args, one.journal), fresh = await first(b, args, null);
    t.check("a page keeps its end on another node", left === "3,4,5" && two.value.page.map((d) => d.body).join() === "3" && two.value.continueCursor === one.value.continueCursor, JSON.stringify({ left, two: two.value?.page?.map((d) => d.body), fresh: fresh.value?.page?.map((d) => d.body) }));
  } finally { on = false; await c.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
};

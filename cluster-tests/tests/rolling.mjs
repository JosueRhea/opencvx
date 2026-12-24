// Nodes are restarted one after the other while everybody goes on working, and the database goes away.
import { Client } from "../lib/client.mjs";
import { own } from "../lib/pg.mjs";
import { startCluster, deploy, call, sleep, until, load } from "../lib/cluster.mjs";

const health = async (node) => { try { const r = await fetch(`${node.url}/_opencvx/health`, { signal: AbortSignal.timeout(1000) }); return `${r.status} ${await r.text()}`; } catch { return "nobody there"; } };

export default async (t) => {
  await Promise.all([rolling(t), database(t)]);
};

async function rolling(t) {
  const c = await startCluster({ nodes: 3, workers: 3 });
  const failed = [];
  try {
    await deploy(c.url, c.keys.main);
    let on = true, calls = 0, serial = 0;
    const wrote = [];
    const loop = async (what, f) => { while (on) { try { await f(); calls++; } catch (e) { failed.push(`${what}: ${e.message.slice(0, 200)}`); } await sleep(5); } };
    const watchers = Array.from({ length: 30 }, () => { const w = new Client(c.url); w.q = w.watch("work:list", { box: "r" }); return w; });
    await until(() => watchers.every((w) => w.state[w.q]));
    const busy = new Client(c.url);
    const all = [
      ...Array.from({ length: 4 }, () => loop("query", () => call(c.url, "query", "work:list", { box: "r" }))),
      loop("mutation", async () => { const n = serial++; await call(c.url, "mutation", "work:put", { box: "r", body: n }); wrote.push(n); }),
      loop("socket mutation", async () => { const n = serial++; await busy.mutation("work:put", { box: "r", body: n }); wrote.push(n); }),
      ...Array.from({ length: 8 }, () => loop("action", () => call(c.url, "action", "work:wait", { ms: 1500 }))),
      // With pauses: a client that always has an action running is cut off when the time to stop is up.
      loop("socket action", async () => { await sleep(500); await Promise.race([busy.action("work:wait", { ms: 1000 }), sleep(15000).then(() => { throw new Error("never answered"); })]); }),
    ];
    const took = [];
    for (const n of c.nodes) {
      await sleep(500);
      const gone = new Promise((r) => n.p.child.once("exit", (code, s) => r(code ?? s)));
      const t0 = Date.now();
      n.signal("SIGTERM");
      const code = await Promise.race([gone, sleep(40000).then(() => "never ended")]);
      took.push(Date.now() - t0);
      t.check("a node that is told to stop ends well", code === 0, `${code}`);
      await n.start(false);
      if (!t.check("and is ready soon after it starts", await until(async () => (await health(n)) === "200 ok", 5000))) break;
    }
    on = false;
    await Promise.all(all);
    const want = wrote.sort((a, b) => a - b).join();
    const have = (w) => (w.state[w.q] ?? []).slice().sort((a, b) => a - b).join();
    t.say(`${calls} calls during three restarts, which took ${took.join(", ")} ms; load ${load()}`);
    t.check("nobody notices", !failed.length, failed.length ? `${failed.length} failed: ${[...new Set(failed)].slice(0, 5).join("; ")}` : "");
    t.check("everybody who watches sees every write once", await until(() => watchers.every((w) => have(w) === want), 5000));
    const codes = [...new Set([...watchers, busy].flatMap((w) => w.codes))];
    t.check("clients are told to go elsewhere", codes.join() === "1001", codes.join());
    for (const w of [...watchers, busy]) w.close();
  } finally { await c.stop(); }
}

async function database(t) {
  const pg = await own();
  pg.start();
  let c;
  try {
    c = await startCluster({ nodes: 1, workers: 2, server: pg.url });
    const n = c.nodes[0];
    await deploy(n.url, c.keys.main);
    t.check("a healthy node says so", (await health(n)) === "200 ok", await health(n));
    pg.stop();
    t.check("a node without database says so", await until(async () => (await health(n)).startsWith("503"), 10000, 100), await health(n));
    pg.start();
    t.check("and recovers by itself", await until(async () => (await health(n)) === "200 ok", 10000, 100), await health(n));
    t.check("so that it can work again", (await call(n.url, "query", "work:one", {})) === 1);
    await n.kill();
    pg.stop();
    await n.start(false);
    await sleep(3000);
    t.check("a node that starts without database waits, and answers nobody", !n.status() && (await health(n)) === "nobody there", `${n.status()} ${await health(n)}`);
    pg.start();
    t.check("and serves once there is one", await until(async () => (await health(n)) === "200 ok", 5000, 100), await health(n));
    t.check("really", (await call(n.url, "query", "work:one", {})) === 1);
  } finally {
    try { pg.start(); await c?.stop(); } finally { pg.remove(); }
  }
}

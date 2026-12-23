// What clients of one node see of the others, also when they move between nodes.
import { Client } from "../lib/client.mjs";
import { startCluster, deploy, call, sleep, until, quantile, load } from "../lib/cluster.mjs";

export default async (t) => {
  const c = await startCluster({ nodes: 3 });
  try {
    await deploy(c.url, c.keys.main);
    const [A, B, C] = c.nodes.map((n) => n.url);
    // Another node's commits arrive, and quickly.
    const arrived = new Map();
    const a = new Client(A, { onTransition: (s, m) => { for (const x of m.modifications) for (const v of x.value ?? []) arrived.has(v) || arrived.set(v, performance.now()); } });
    a.watch("work:list", { box: "far" });
    await until(() => a.state[0]);
    const late = [];
    for (let i = 0; i < 100; i++) {
      await call(B, "mutation", "work:put", { box: "far", body: i });
      const acked = performance.now();
      if (!await until(() => arrived.has(i), 5000, 1)) break;
      late.push(arrived.get(i) - acked);
      await sleep(10);
    }
    t.check("a client of node A sees every write made on node B", late.length === 100, `p50 ${quantile(late, 0.5).toFixed(0)} ms, p99 ${quantile(late, 0.99).toFixed(0)} ms after its answer, load ${load()}`);

    // Moving to node C, with writes in between that only A and B heard of.
    let at = A;
    const m = new Client(() => at);
    const q = m.watch("work:list", { box: "far" });
    await until(() => m.state[q]?.length === 100);
    at = C;
    m.cut();
    for (let i = 100; i < 110; i++) await call(B, "mutation", "work:put", { box: "far", body: i });
    t.check("after moving to node C it goes on from there", await until(() => m.state[q]?.length === 110), `(${m.state[q]?.length} of 110)`);
    await call(A, "mutation", "work:put", { box: "far", body: 110 });
    t.check("and node C tells it of node A", await until(() => m.state[q]?.length === 111), "");
    // Its own writes show at once, wherever it is.
    let own = 0;
    for (let i = 0; i < 30; i++) {
      at = [A, B, C][i % 3];
      m.cut();
      await m.mutation("work:put", { box: "own", body: i });
      if ((await call([A, B, C][(i + 1) % 3], "query", "work:list", { box: "own" })).length !== i + 1) own++;
    }
    t.check("what one node acknowledged every node knows", own === 0, `(${own} of 30 did not)`);

    // A mutation repeated on another node gives the answer it gave, to the last timestamp.
    let differ = [];
    for (let i = 0; i < 20; i++) {
      const [x, y] = [new Client(A), new Client(B)];
      y.session = x.session;
      const args = { read: ["a"], add: ["a"], item: `twice${i}` };
      const [r, s] = await Promise.all([x.mutation("history:txn", args), y.mutation("history:txn", args)]);
      if (JSON.stringify(r.value) !== JSON.stringify(s.value) || r.ts !== s.ts) differ.push([r.value.ts, s.value.ts]);
      x.close(), y.close();
    }
    t.check("a mutation repeated on another node gets the same answer", differ.length === 0, JSON.stringify(differ[0] ?? ""));
    a.close(), m.close();
  } finally {
    await c.stop();
  }
};

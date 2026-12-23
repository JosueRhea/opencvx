// Functions that talk to the server in their own way get errors, and nobody else notices.
import { startCluster, deploy, call } from "../lib/cluster.mjs";

export default async (t, flag) => {
  const c = await startCluster({ nodes: 1 });
  try {
    const [n] = c.nodes;
    await deploy(n.url, c.keys.main);
    for (let i = 0; i < 5; i++) await call(n.url, "mutation", "work:put", { box: `b${i}`, body: i });
    const said = {};
    const seeds = +(flag("seeds") ?? 40);
    for (let seed = 1; seed <= seeds; seed += 4) {
      await Promise.all([0, 1, 2, 3].flatMap((k) => ["query:q", "mutation:m", "action:a"].map(async (x) => {
        const [kind, f] = x.split(":");
        const r = await call(n.url, kind, `hostile:${f}`, { seed: seed + k, rounds: 150, forge: (seed + k) % 2 === 0 }, { ms: 4000 }).catch((e) => e.message);
        const why = `${f} ${String(r).split("\n").find((l) => !l.startsWith("[Request"))?.slice(0, 100)}`;
        said[why] = (said[why] ?? 0) + 1;
      })));
      if (n.p.child.exitCode !== null || n.p.child.signalCode) break;
    }
    for (const [k, x] of Object.entries(said)) t.say(`${x} x ${k}`);
    t.check("the node is alive", n.p.child.exitCode === null && !n.p.child.signalCode, n.status());
    t.check("and well", (await call(n.url, "query", "work:one")) === 1);
  } finally { await c.stop(); }
};

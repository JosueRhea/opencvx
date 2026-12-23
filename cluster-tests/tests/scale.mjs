// How throughput grows with nodes. This is one machine with ten cores: Postgres, the nodes and the clients
// share them, so each node gets two workers. More nodes than that would only measure the machine.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { own } from "../lib/pg.mjs";
import { startCluster, deploy, call, load } from "../lib/cluster.mjs";

const run = promisify(execFile);
const PRESS = path.join(import.meta.dirname, "../lib/press.mjs");
const names = ["d0", "d1", "d2", "d3"];

export default async (t, flag) => {
  const seconds = +flag("seconds", 3), pg = await own();
  let c;
  try {
    // A real write to the disk, which macOS does not do for a mere fsync.
    pg.start(process.platform === "darwin" ? "-c wal_sync_method=fsync_writethrough" : "");
    c = await startCluster({ nodes: 3, workers: 2, deployments: names, server: pg.url });
    await Promise.all(names.map(async (d) => { await deploy(c.of(d), c.keys[d]); for (let i = 0; i < 20; i++) await call(c.of(d), "mutation", "work:put", { box: "ten", body: i }); }));
    const press = async (nodes, each, ...what) => {
      const ports = c.nodes.slice(0, nodes).map((n) => n.port).join();
      const rs = await Promise.all([0, 1].map(async () => JSON.parse((await run(process.execPath, [PRESS, ports, `${(each * nodes) / 2}`, `${seconds}`, ...what])).stdout)));
      const bad = rs.find((r) => r.failed);
      if (bad) t.check("every call is answered", false, bad.first);
      return { rate: rs[0].rate + rs[1].rate, p50: Math.max(...rs.map((r) => r.p50)), p99: Math.max(...rs.map((r) => r.p99)) };
    };
    const all = names.join();
    const kinds = [
      ["queries of 20 documents", 16, "query", "work:list", all, '{"box":"ten"}'],
      ["mutations, four deployments", 64, "mutation", "work:put", all, '{"box":"#","body":1}'],
      ["mutations, one deployment", 64, "mutation", "work:put", "d0", '{"box":"#","body":1}'],
    ];
    const rate = {};
    for (const [name, each, ...what] of kinds) {
      const rs = [];
      for (const n of [1, 2, 3]) rs.push(await press(n, each, ...what));
      rate[name] = rs.map((r) => r.rate);
      t.say(`${name} with 1, 2, 3 nodes: ${rs.map((r) => `${r.rate.toFixed(0)}/s (p50 ${r.p50.toFixed(1)}, p99 ${r.p99.toFixed(0)} ms)`).join(", ")}; load ${load()}`);
    }
    const q = rate[kinds[0][0]];
    t.check("more nodes answer more queries", q[2] > q[0] * 1.3, `${(q[2] / q[0]).toFixed(2)} times as many with three as with one`);
  } finally {
    try { await c?.stop(); } finally { pg.remove(); }
  }
};

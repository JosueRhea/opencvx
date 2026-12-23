// Old versions are forgotten as fast as they are made, also when a busy deployment is one among thousands.
import { startCluster, deploy, call, sleep, until, load } from "../lib/cluster.mjs";

export default async (t, flag) => {
  const c = await startCluster({ nodes: 1, workers: 4 });
  try {
    await deploy(c.url, c.keys.main);
    // Four fifths of these replace documents that are there already.
    const writes = +flag("writes", 5000), t0 = Date.now();
    await Promise.all(Array.from({ length: 40 }, async (_, i) => { for (let n = 0; n < writes / 40; n++) await call(c.url, "mutation", "work:poke", { box: `b${(i * 7 + n) % 50}`, body: n }); }));
    const pace = writes / ((Date.now() - t0) / 1000);
    await c.sql(`INSERT INTO deployments (name, secret, last_ts) SELECT 'idle-' || n, '\\x00', 1 FROM generate_series(1, ${+flag("idle", 5000)}) n`);
    // Housekeeping has moved on to them by now.
    await sleep(3000);
    // Ten minutes go by.
    const age = 600_000_000_000n;
    const t1 = Date.now();
    await c.sql(`WITH a AS (UPDATE commits SET ts = ts - ${age} RETURNING 1), b AS (UPDATE docs SET ts = ts - ${age} WHERE tbl > 4 OR tbl = 1 AND ts > ${age} RETURNING 1), i AS (UPDATE idx SET ts = ts - ${age} WHERE ts > ${age} RETURNING 1) UPDATE deployments SET last_ts = last_ts - ${age} WHERE name = 'main'`);
    const left = async () => (await c.sql("SELECT count(*)::int n FROM commits"))[0].n;
    const done = await until(async () => (await left()) === 0, 40000, 100);
    const took = (Date.now() - t1) / 1000;
    const versions = (await c.sql("SELECT count(*)::int n, count(DISTINCT id)::int d FROM docs WHERE tbl > 4"))[0];
    t.say(`${writes} writes came at ${pace.toFixed(0)} a second and were forgotten in ${took.toFixed(1)} s, ${(writes / took).toFixed(0)} a second; ${versions.n} versions of ${versions.d} documents are left; load ${load()}`);
    t.check("everything old goes", done && versions.n === versions.d, `${await left()} commits left`);
    t.check("within seconds", took < 10, `${took} s`);
  } finally { await c.stop(); }
};

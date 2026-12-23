// A deployment that has been in use for long is as quick as a new one: nothing that happens for every
// commit or every look at the log may depend on how much there is.
import { Client } from "../lib/client.mjs";
import { startCluster, deploy, call, quantile, until, load } from "../lib/cluster.mjs";

export default async (t, flag) => {
  const c = await startCluster({ nodes: 2, workers: 2 });
  try {
    const [a, b] = c.nodes;
    await deploy(a.url, c.keys.main);
    const arrived = new Map();
    const w = new Client(b.url, { onTransition: (s, m) => { for (const x of m.modifications) arrived.set(x.value?.at(-1), performance.now()); } });
    w.watch("work:list", { box: "old" });
    await until(() => w.state[0]);
    let n = 0;
    const measure = async () => {
      const took = [], seen = [];
      for (let i = 0; i < 100; i++) {
        const body = n++, t0 = performance.now();
        await call(a.url, "mutation", "work:poke", { box: "old", body });
        took.push(performance.now() - t0);
        if (!(await until(() => arrived.has(body), 5000, 1))) throw new Error("a change never arrived");
        seen.push(arrived.get(body) - t0);
      }
      const p = (xs) => quantile(xs, 0.5);
      return { mutation: p(took), live: p(seen), text: `mutation ${p(took).toFixed(1)}, seen on the other node ${p(seen).toFixed(1)}` };
    };
    await measure();
    const young = await measure();
    const rows = +flag("rows", 400000);
    // The answers of mutations over WebSockets, other tables, and old versions.
    await c.sql(`INSERT INTO docs SELECT d.id, 2, decode(md5(n::text), 'hex'), 5 + n, '{"logs":[],"value":null}' FROM deployments d, generate_series(1, ${rows}) n`);
    await c.sql(`INSERT INTO idx SELECT d.id, 2, decode(md5(n::text), 'hex'), 5 + n, 2, decode(md5(n::text), 'hex') FROM deployments d, generate_series(1, ${rows}) n`);
    await c.sql(`INSERT INTO docs SELECT d.id, 9999, decode(md5(n::text), 'hex'), 5 + n, '{}' FROM deployments d, generate_series(1, ${rows}) n`);
    await c.sql("ANALYZE");
    const old = await measure();
    t.say(`p50 in ms: new: ${young.text}; with ${rows} answers and documents: ${old.text}; load ${load()}`);
    t.check("age does not make it slower", old.mutation < young.mutation + 5 && old.live < young.live + 6);
    w.close();
  } finally { await c.stop(); }
};

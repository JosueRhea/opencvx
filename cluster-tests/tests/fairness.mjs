// One deployment makes all the noise it can; how does another one fare on the same node?
// `--only=burn,waits` picks kinds of noise, `--seconds=N` sets how long each lasts.
import { fork } from "node:child_process";
import { Client } from "../lib/client.mjs";
import { startCluster, deploy, call, sleep, until, quantile, load } from "../lib/cluster.mjs";

const now = () => performance.now();

export default async (t, flag) => {
  const seconds = +flag("seconds", 3), only = flag("only")?.split(",");
  const c = await startCluster({ nodes: 1, workers: 4, deployments: ["quiet", "noisy"] });
  const Q = c.of("quiet"), N = c.of("noisy");
  try {
    await Promise.all([deploy(Q, c.keys.quiet), deploy(N, c.keys.noisy)]);
    // The quiet one: a query, a mutation and an action at a time, and somebody who watches.
    const arrived = new Map();
    const w = new Client(Q, { onTransition: (s, m) => { for (const x of m.modifications) arrived.set(x.value?.at(-1), now()); } });
    w.watch("work:list", { box: "light" });
    await until(() => w.state[0]);
    let serial = 0;
    const light = async (ms) => {
      const took = { query: [], mutation: [], action: [], live: [] }, failed = [];
      const loop = async (kind, f) => { for (const end = now() + ms; now() < end; await sleep(20)) { const t0 = now(); try { await f(); took[kind].push(now() - t0); } catch (e) { failed.push(`${kind}: ${e.message.slice(0, 200)}`); } } };
      await Promise.all([
        loop("query", () => call(Q, "query", "work:one", { x: serial++ })),
        loop("mutation", async () => {
          const n = serial++, t0 = now();
          await call(Q, "mutation", "work:poke", { box: "light", body: n });
          if (await until(() => arrived.has(n), 5000, 1)) took.live.push(arrived.get(n) - t0); else failed.push("a change never arrived");
        }),
        loop("action", () => call(Q, "action", "work:wait", { ms: 1 })),
      ]);
      return { took, failed };
    };
    const show = (r) => Object.entries(r.took).map(([k, xs]) => `${k} ${quantile(xs, 0.5).toFixed(1)}/${quantile(xs, 0.99).toFixed(0)}`).join(", ");
    await light(1000);
    const calm = await light(seconds * 1000);
    t.say(`alone, p50/p99 in ms: ${show(calm)}; load ${load()}`);

    for (const name of ["burn", "burnWrites", "burnActions", "waits", "floods", "sessions", "log"]) {
      if (only && !only.includes(name)) continue;
      const noise = fork(new URL("../lib/noise.mjs", import.meta.url), [name, N]);
      // 100,000 commits that a new subscription, a commit and housekeeping all have to deal with.
      if (name === "log") await c.sql(`WITH d AS (UPDATE deployments SET last_ts = last_ts + 1000000 WHERE name = 'noisy' RETURNING id, last_ts) INSERT INTO commits SELECT id, last_ts - 1000000 + n * 10, gen_random_uuid(), decode(repeat('00', 200), 'hex') FROM d, generate_series(1, 100000) n`);
      await sleep(2500);
      const r = await light(seconds * 1000);
      const { mb } = c.nodes[0].usage();
      const told = await new Promise((done) => { noise.once("message", done); noise.once("exit", () => done("it died")); noise.send("stop"); });
      t.say(`${name}: ${show(r)}; load ${load()}; ${mb} MB; the noisy one was told ${JSON.stringify(told)}`);
      const worst = Math.max(...Object.values(r.took).map((xs) => quantile(xs, 0.99)));
      t.check(`under ${name} the quiet one is served`, r.failed.length === 0 && worst < 250, `p99 ${worst.toFixed(0)} ms ${r.failed.length ? `${r.failed.length} failed: ${r.failed[0]}` : ""}`);
      if (!t.check("and the node lives", !c.nodes[0].status(), c.nodes[0].status() ?? "")) break;
      await sleep(500);
    }
    w.close();
  } finally {
    await c.stop();
  }
};

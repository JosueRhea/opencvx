// The database machine dies under load, and its standby takes over. With synchronous replication no
// acknowledged write is lost, and the nodes go on by themselves. `--async` shows what happens without.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Client } from "../lib/client.mjs";
import { address } from "../lib/address.mjs";
import { own } from "../lib/pg.mjs";
import { startCluster, deploy, call, onServer, sleep, until, load } from "../lib/cluster.mjs";

export default async (t, flag) => {
  const sync = !flag("async", false);
  const first = await own(), standby = await own();
  const at = await address(+first.url.split(":").at(-1));
  const options = "-c wal_level=replica -c max_wal_senders=5 -c wal_keep_size=1GB -c hot_standby=on";
  let c;
  try {
    // A copy of a stopped database is as good as a base backup.
    first.start(options);
    first.stop();
    fs.rmSync(standby.data, { recursive: true, force: true });
    fs.cpSync(first.data, standby.data, { recursive: true });
    fs.rmSync(path.join(standby.data, "server.log"), { force: true });
    fs.chmodSync(standby.data, 0o700);
    fs.writeFileSync(path.join(standby.data, "standby.signal"), "");
    fs.appendFileSync(path.join(standby.data, "postgresql.auto.conf"), `primary_conninfo = 'host=127.0.0.1 port=${first.url.split(":").at(-1)} user=opencvx application_name=standby'\n`);
    first.start(options);
    standby.start(options);
    if (sync) for (const q of ["ALTER SYSTEM SET synchronous_standby_names = 'standby'", "SELECT pg_reload_conf()"]) await onServer(first.url, q);
    const state = async () => (await onServer(first.url, "SELECT sync_state FROM pg_stat_replication"))[0]?.sync_state;
    t.check("the standby follows", await until(async () => (await state()) === (sync ? "sync" : "async"), 15000, 100), await state());

    c = await startCluster({ nodes: 3, workers: 3, server: at.url });
    await deploy(c.url, c.keys.main);
    let on = true, serial = 0, refused = 0;
    const why = new Map(), seen = new Set();
    const acked = [], answers = [];
    const w = new Client(c.url, { onTransition: (_, m) => { for (const x of m.modifications) for (const n of x.value ?? []) seen.add(n); } });
    const q = w.watch("work:list", { box: "f" });
    const writers = Array.from({ length: 12 }, async (_, i) => {
      while (on) {
        const n = serial++;
        try { await call(c.nodes[i % 3].url, "mutation", "work:put", { box: "f", body: n }); acked.push(n); answers.push(Date.now()); await sleep(10); } catch (e) { refused++; why.set(e.message.slice(0, 160), (why.get(e.message.slice(0, 160)) ?? 0) + 1); await sleep(20); }
      }
    });
    await sleep(3000);
    const t0 = Date.now(), before = acked.length;
    execFileSync("kill", ["-9", fs.readFileSync(path.join(first.data, "postmaster.pid"), "utf8").split("\n")[0]]);
    await at.move(0);
    await sleep(1000);
    // The address may lead to the standby before it is promoted: it answers questions, but takes no writes.
    await at.move(+standby.url.split(":").at(-1));
    await sleep(2000);
    standby.promote();
    await onServer(standby.url, "SELECT 1");
    const t1 = Date.now();
    const back = await until(() => answers.at(-1) > t1, 30000);
    const errors = [...why].filter(([m]) => m.startsWith("500")).reduce((a, [, n]) => a + n, 0);
    t.check("they wait while the address leads to a standby", errors <= 12, `${errors} errors from 12 writers`);
    t.check("the nodes go on by themselves", back, `${(answers.find((x) => x > t1) - t1)} ms after the new address, ${t1 - t0} ms after the death`);
    await sleep(3000);
    on = false;
    await Promise.all(writers);
    const health = await Promise.all(c.nodes.map(async (n) => (await fetch(`${n.url}/_opencvx/health`)).status));
    t.check("and all are well", health.every((s) => s === 200), health.join());
    const have = await call(c.url, "query", "work:list", { box: "f" }), is = new Set(have);
    const lost = acked.filter((n) => !is.has(n)), ghosts = [...seen].filter((n) => !is.has(n));
    t.say(`${acked.length} writes acknowledged, ${before} of them before the death; ${refused} calls failed; load ${load()}`);
    for (const [m, n] of [...why].slice(0, 5)) t.say(`  ${n} x ${m}`);
    if (!sync) return t.say(`without synchronous replication ${lost.length} acknowledged writes are lost, and ${ghosts.length} that a subscriber saw`);
    t.check("no acknowledged write is lost", lost.length === 0, `${lost.length} lost`);
    t.check("none is there twice", is.size === have.length);
    t.check("nobody saw what is not there", ghosts.length === 0, `${ghosts.length}`);
    t.check("subscriptions show the same", await until(() => new Set(w.state[q]).size === is.size, 10000), `${w.state[q]?.length} of ${is.size}`);
    w.close();
  } finally {
    try { await c?.stop(); } catch {} finally { at.stop(); first.remove(); standby.remove(); }
  }
};

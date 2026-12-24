// The life of deployments: made, listed, paused, deleted in the middle of their work; and ten thousand idle ones.
import { spawn } from "node:child_process";
import { Client } from "../lib/client.mjs";
import { startCluster, deploy, call, sleep, until, quantile, load, BIN } from "../lib/cluster.mjs";

const fails = async (f) => { try { await f(); return ""; } catch (e) { return e.message; } };

export default async (t, flag) => {
  const c = await startCluster({ nodes: 2, workers: 3, deployments: ["stays", "goes"] });
  const S = c.of("stays"), G = c.of("goes");
  try {
    await Promise.all([deploy(S, c.keys.stays), deploy(G, c.keys.goes)]);
    // Everything that a deployment owns, table by table.
    const owned = async (dep) => {
      const tables = (await c.sql("SELECT c.relname AS t FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE a.attname = 'dep' AND c.relkind = 'r' AND c.relname <> 'doomed'")).map((r) => r.t);
      const out = {};
      for (const x of tables) { const [{ n }] = await c.sql(`SELECT count(*)::int n FROM "${x}" WHERE dep = $1`, [dep]); if (n) out[x] = n; }
      return out;
    };
    const id = async (name) => (await c.sql("SELECT id FROM deployments WHERE name = $1", [name]))[0]?.id;

    c.opencvx("deployment", "pause", "goes");
    t.check("a paused deployment runs nothing", /while this deployment is paused/.test(await fails(() => call(G, "query", "work:one", {}))));
    t.check("the list says so", c.opencvx("deployment", "list") === "goes\tpaused\nstays", c.opencvx("deployment", "list"));
    c.opencvx("deployment", "resume", "goes");
    t.check("and then it goes on", (await call(G, "query", "work:one", {})) === 1);
    for (const bad of ["", "Upper", "a.b", "a|b"]) t.check(`no deployment is called "${bad}"`, !!(await fails(async () => c.opencvx("deployment", "create", bad))));

    // Deleted while it is watched and written to.
    await call(S, "mutation", "work:put", { box: "s", body: 1 });
    const dep = await id("goes");
    await c.sql(`INSERT INTO docs SELECT $1, 9999, decode(md5(n::text), 'hex'), 5 + n, '{}' FROM generate_series(1, 200000) n`, [dep]);
    // A file and an upload that was given up.
    await c.sql(`INSERT INTO blobs (dep, key, part, data) SELECT $1, k, 0, 'x' FROM unnest(ARRAY[repeat('a', 32), repeat('b', 32)]) k`, [dep]);
    await c.sql(`INSERT INTO docs VALUES ($1, 9998, decode(repeat('07', 16), 'hex'), 5, '{"$file":"' || repeat('a', 32) || '"}')`, [dep]);
    // Without the note of housekeeping, which comes whenever it first passes by.
    const kept = async () => { const d = await id("stays"), o = await owned(d); o.docs -= (await c.sql("SELECT 1 FROM docs WHERE dep = $1 AND tbl = 2", [d])).length; return JSON.stringify(o); };
    const stays = await kept();
    const watcher = new Client(G);
    watcher.watch("work:list", { box: "g" });
    await until(() => watcher.state[0]);
    let on = true;
    const writers = Array.from({ length: 6 }, async (_, i) => { while (on) await fails(() => call(c.of("goes", c.nodes[i % 2].port), "mutation", "work:flood", { box: "g", rows: 200, size: 100 })); });
    await sleep(300);
    // The command dies, so the nodes have to end what it began.
    const p = spawn(BIN, ["deployment", "delete", "goes", "--db", c.db], { stdio: "ignore" });
    await until(async () => !(await id("goes")), 5000, 5);
    p.kill("SIGKILL");
    const t0 = Date.now();
    t.check("who watches it is sent away", await until(() => watcher.codes.length > 0, 3000), `${watcher.codes}`);
    t.check("nobody finds it any more", await until(async () => /InstanceNotFound/.test(await fails(() => call(G, "query", "work:one", {}))), 7000, 100), await fails(() => call(G, "query", "work:one", {})));
    t.check("nor with its key", await until(async () => /InstanceNotFound/.test(await fails(() => call(G, "query", "work:one", {}, { key: c.keys.goes }))), 7000, 100));
    const empty = await until(async () => !Object.keys(await owned(dep)).length, 40000, 200);
    t.check("the nodes delete what is left", empty, JSON.stringify(await owned(dep)));
    t.say(`200,000 rows were gone after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    on = false;
    await Promise.all(writers);
    await c.sql("UPDATE doomed SET since = since - interval '1 hour'");
    t.check("and then forget it", await until(async () => !(await c.sql("SELECT 1 FROM doomed")).length, 10000, 100));
    t.check("nothing came afterwards", !Object.keys(await owned(dep)).length, JSON.stringify(await owned(dep)));
    watcher.close();
    t.check("the other one lost nothing", (await kept()) === stays && (await call(S, "query", "work:list", { box: "s" })).join() === "1", `${stays} ${await kept()}`);
    const again = c.opencvx("deployment", "create", "goes");
    t.check("a new one of that name is another one", again !== c.keys.goes && /Could not find/.test(await fails(() => call(G, "query", "work:one", {}))) && /BadAdminKey/.test(await fails(() => call(G, "query", "work:one", {}, { key: c.keys.goes }))), await fails(() => call(G, "query", "work:one", {}, { key: c.keys.goes })));

    // Idle ones.
    const n = +flag("idle", 10000), used = () => c.nodes.map((x) => x.usage());
    const idle = async () => { const a = used(); await sleep(8000); const b = used(); return { cpu: b.map((x, i) => (x.cpu - a[i].cpu) / 8), mb: b.map((x) => x.mb) }; };
    const few = await idle();
    const took = [];
    for (let i = 0; i < 10; i++) { const t0 = performance.now(); c.opencvx("deployment", "create", `new-${i}`); took.push(performance.now() - t0); }
    await c.sql(`WITH d AS (INSERT INTO deployments (name, secret, last_ts) SELECT 'idle-' || n, sha256(n::text::bytea), 1 FROM generate_series(1, ${n}) n RETURNING id) INSERT INTO docs SELECT d.id, 1, m.id, 1, m.body FROM d, (SELECT docs.id, body FROM docs JOIN deployments e ON e.id = dep WHERE e.name = 'new-0' AND tbl = 1) m`);
    const many = await idle();
    const say = (x) => `${x.cpu.map((v) => (v * 100).toFixed(1)).join("/")} % of a core, ${x.mb.join("/")} MB`;
    t.say(`idle nodes with 13 deployments: ${say(few)}; with ${n}: ${say(many)}; load ${load()}`);
    t.say(`a new deployment takes ${quantile(took, 0.5).toFixed(0)} ms, the start of the program included`);
    t.check("idle deployments cost next to nothing", Math.max(...many.cpu) < Math.max(...few.cpu) + 0.03 && Math.max(...many.mb) < Math.max(...few.mb) + 20);
    t.check("one of them is served at once", (await fails(() => call(c.of("idle-77"), "query", "work:one", {}))).includes("Could not find"));
    t.check("the list has them all", c.opencvx("deployment", "list").split("\n").length === n + 12);
  } finally { await c.stop(); }
};

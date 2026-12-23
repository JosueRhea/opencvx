// Consumers that copy a deployment from outside, page by page and each page from another node, while
// writers commit, a node dies and a table is replaced. At the end their copies equal the source.
import { startCluster, deploy, call, sleep, load } from "../lib/cluster.mjs";

const TABLES = ["notes", "streamingLoose"];
const plain = (d) => JSON.stringify(Object.fromEntries(Object.entries(d).sort(([a], [b]) => (a < b ? -1 : 1))));

export default async (t) => {
  const c = await startCluster({ nodes: 3 });
  let running = true, written = false;
  try {
    await deploy(c.url, c.keys.main);
    // Commit timestamps do not fit a double, so they are strings here.
    let turn = 0;
    const ask = async (method, path, body) => {
      for (let i = 0; ; i++) {
        const node = c.nodes[turn++ % 3];
        try {
          const r = await fetch(`${node.url}${path}`, { method, headers: { authorization: `Convex ${c.keys.main}`, "content-type": "application/json" }, body, signal: AbortSignal.timeout(20000) });
          const text = await r.text();
          if (r.status !== 200) throw Object.assign(new Error(`${path}: ${r.status} ${text.slice(0, 200)}`), { answered: r.status < 500 });
          return text ? JSON.parse(text.replace(/:(\d{17,})\b/g, ':"$1"')) : undefined;
        } catch (e) {
          if (e.answered || i > 50) throw e;
          await sleep(50);
        }
      }
    };
    const source = async () => {
      const all = new Map();
      for (const table of TABLES) for (const d of await call(c.nodes[0].url, "query", "streaming:everything", { table })) all.set(d._id, `${table} ${plain(d)}`);
      return all;
    };
    const differ = (copy, real) => [...new Set([...copy.keys(), ...real.keys()])].filter((id) => copy.get(id) !== real.get(id));

    for (let i = 0; i < 12; i++) await call(c.url, "mutation", "streaming:churn", { n: 300, grow: 1 });
    let commits = 0;
    const writers = Array.from({ length: 6 }, async (_, w) => {
      while (running) {
        const n = Math.random() < 0.05 ? 200 : 1 + Math.floor(Math.random() * 6);
        await call(c.nodes[Math.floor(Math.random() * 3)].url, "mutation", "streaming:churn", { n, grow: 0.4 }).then(() => commits++, () => sleep(50));
        await sleep(w * 3);
      }
    });

    // The first consumer: a snapshot, then what has changed since.
    const deltas = { copy: new Map(), seen: new Set(), pages: 0, trouble: [] };
    const follow = async () => {
      const s = deltas;
      let at, cursor = null;
      do {
        const r = await ask("POST", "/api/list_snapshot", `{"snapshot":${at ?? null},"cursor":${JSON.stringify(cursor)}}`);
        if (at && at !== r.snapshot) s.trouble.push("the snapshot moved");
        for (const { _component, _table, _ts, ...d } of r.values) {
          if (s.copy.has(d._id)) s.trouble.push("a document came twice in a snapshot");
          if (BigInt(_ts) > BigInt(r.snapshot)) s.trouble.push("a document is younger than the snapshot");
          s.copy.set(d._id, `${_table} ${plain(d)}`);
        }
        [at, cursor] = [r.snapshot, r.cursor];
        s.pages++;
        await sleep(100);
      } while (cursor);
      s.at = at;
      for (;;) {
        const last = written;
        for (let more = true; more; ) {
          const r = await ask("POST", "/api/document_deltas", `{"cursor":${s.at}}`);
          for (const { _component, _table, _ts, _deleted, ...d } of r.values) {
            if (BigInt(_ts) <= BigInt(s.at) || BigInt(_ts) > BigInt(r.cursor)) s.trouble.push("a change outside of its page");
            if (s.seen.has(d._id + _ts)) s.trouble.push("a change came twice");
            s.seen.add(d._id + _ts);
            _deleted ? s.copy.delete(d._id) : s.copy.set(d._id, `${_table} ${plain(d)}`);
          }
          if (BigInt(r.cursor) < BigInt(s.at)) s.trouble.push("the cursor went back");
          [s.at, more] = [r.cursor, r.hasMore];
          s.pages++;
        }
        if (last) return;
        await sleep(20);
      }
    };
    // The second: a data sync.
    const sync = { copy: new Map(), pages: 0, truncates: 0, cursor: null };
    const take = async (settle) => {
      for (;;) {
        const r = await ask("POST", "/api/v1/data/sync", JSON.stringify({ cursor: sync.cursor }));
        for (const x of r.truncates) { sync.truncates++; for (const [id, v] of sync.copy) if (v.startsWith(`${x.table} `)) sync.copy.delete(id); }
        for (const v of r.values) v.deleted ? sync.copy.delete(v.value._id) : sync.copy.set(v.value._id, `${v.table} ${plain(v.value)}`);
        [sync.cursor, sync.status] = [r.pagination.nextCursor, r.status.type];
        sync.pages++;
        if (!settle || r.status.type === "upToDate") return;
      }
    };
    const both = Promise.all([follow(), (async () => { while (running) await take(false), await sleep(30); })()]);
    await sleep(5000);
    await c.nodes[2].kill();
    await sleep(3000);
    await c.nodes[2].start();
    await sleep(5000);
    running = false;
    await Promise.all(writers);
    written = true;
    await both;
    await take(true);
    let real = await source();
    t.check("a snapshot and the changes after it make a copy", differ(deltas.copy, real).length === 0, `(${differ(deltas.copy, real).length} of ${real.size} differ, ${commits} commits, ${deltas.seen.size} changes in ${deltas.pages} pages, load ${load()})`);
    t.check("no change was told twice or in the wrong place", deltas.trouble.length === 0, deltas.trouble[0] ?? "");
    t.check("a data sync makes a copy", differ(sync.copy, real).length === 0, `(${differ(sync.copy, real).length} of ${real.size} differ, ${sync.pages} pages)`);

    // A table is replaced while somebody writes to it.
    running = true;
    const before = sync.truncates;
    const more = Array.from({ length: 3 }, async () => { while (running) await call(c.url, "mutation", "streaming:churn", { n: 3, grow: 0.7 }).catch(() => sleep(50)); });
    for (let i = 0; i < 3; i++) {
      await sleep(400);
      await ask("PUT", "/api/streaming_import/clear_tables", '{"tableNames":["streamingLoose"]}');
      await take(false);
    }
    running = false;
    await Promise.all(more);
    await take(true);
    real = await source();
    t.check("and stays one when a table is replaced", differ(sync.copy, real).length === 0 && sync.truncates >= before + 1, `(${differ(sync.copy, real).length} of ${real.size} differ, ${sync.truncates - before} truncates)`);
  } finally {
    running = false, written = true;
    await c.stop();
  }
};

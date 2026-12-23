// Consumers whose every step is checked: after each page their copy must be what the tables were at that very
// cursor. Two nodes write, consumers go from one to the other, and tables are replaced under them.
// SEEDS=1,2,3 picks what the consumers and the troublemaker do; what the writers do is chance.
import { startCluster, deploy, call, sleep } from "../lib/cluster.mjs";

const TABLES = ["notes", "streamingLoose"];
const plain = ({ _component, _table, _ts, _deleted, ...d }) => JSON.stringify(Object.fromEntries(Object.entries(d).sort(([a], [b]) => (a < b ? -1 : 1))));
const random = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32; };

export default async (t) => {
  const c = await startCluster({ nodes: 2 });
  let running = false;
  try {
    await deploy(c.url, c.keys.main);
    const send = async (node, method, path, body, type = "application/json") => {
      const r = await fetch(`${c.nodes[node].url}${path}`, { method, headers: { authorization: `Convex ${c.keys.main}`, "content-type": type }, body, signal: AbortSignal.timeout(30000) });
      const text = await r.text();
      if (r.status !== 200) throw new Error(`${path}: ${r.status} ${text.slice(0, 200)}`);
      // Commit timestamps do not fit a double.
      return text ? JSON.parse(text.replace(/:(\d{17,})\b/g, ':"$1"')) : undefined;
    };
    const tables = (names) => ({ _other: "excluded", "": { _other: "excluded", ...Object.fromEntries(names.map((n) => [n, { _other: "included" }])) } });
    // The tables at `at`, or now.
    const picture = async (node, names, at) => {
      const copy = new Map();
      for (let cursor = null; ; ) {
        const r = await send(node, "POST", "/api/list_snapshot", `{"snapshot":${at ?? null},"cursor":${JSON.stringify(cursor)},"selection":${JSON.stringify(tables(names))}}`);
        for (const d of r.values) {
          if (copy.has(d._id)) throw new Error("a document came twice in a snapshot");
          copy.set(d._id, `${d._table} ${plain(d)}`);
        }
        [at, cursor] = [r.snapshot, r.cursor];
        if (!cursor) return { at, copy };
        node ^= 1;
      }
    };
    const differ = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((id) => a.get(id) !== b.get(id)).length;

    const total = { pages: 0, checks: 0, changes: 0, replaced: 0, syncs: 0 }, wrong = [];
    for (let i = 0; i < 5; i++) await call(c.url, "mutation", "streaming:churn", { n: 300, grow: 1 });
    for (const seed of (process.env.SEEDS ?? "1,2,3,4").split(",").map(Number)) {
      const roll = random(seed), note = (what) => wrong.push(`seed ${seed}: ${what}`);
      running = true;
      const writers = [0, 1, 0, 1].map(async (node, w) => {
        while (running) await call(c.nodes[node].url, "mutation", "streaming:churn", { n: Math.random() < 0.1 ? 150 : 1 + Math.floor(Math.random() * 5), grow: 0.35 }).catch(() => sleep(20)), await sleep(w * 4);
      });
      const trouble = (async () => {
        const roll = random(seed + 1000);
        while (running) {
          await sleep(300 + roll() * 900);
          const what = roll();
          if (what < 0.4) await send(+(roll() < 0.5), "PUT", "/api/streaming_import/clear_tables", '{"tableNames":["streamingLoose"]}');
          else if (what < 0.7) await send(+(roll() < 0.5), "POST", "/api/import?tableName=streamingLoose&format=jsonLines&mode=replace", Array.from({ length: 700 }, (_, n) => `{"box":"streaming","body":${n}}\n`).join(""), "text/plain");
          else {
            // A document goes and comes back with its ID.
            const { copy } = await picture(0, ["notes"]);
            const [id, row] = [...copy][Math.floor(roll() * copy.size)] ?? [];
            if (!id) continue;
            const doc = JSON.parse(row.slice(6));
            await call(c.url, "mutation", "streaming:drop", { id }).catch(() => {});
            await send(1, "POST", "/api/import?tableName=notes&format=jsonLines&mode=append", `${JSON.stringify({ ...doc, body: -1 })}\n`, "text/plain").catch((e) => { if (!/already exists|was deleted/.test(e.message)) throw e; });
          }
          total.replaced++;
        }
      })();
      // Follows the log of the table that is never replaced.
      const follow = (async () => {
        let { at, copy } = await picture(0, ["notes"]);
        for (let last = false; ; ) {
          const node = +(roll() < 0.5), ask = `{"cursor":${at},"selection":${JSON.stringify(tables(["notes"]))}}`;
          const r = await send(node, "POST", "/api/document_deltas", ask);
          if (roll() < 0.2) {
            // The other node says the same, as far as both go.
            const o = await send(node ^ 1, "POST", "/api/document_deltas", ask), end = BigInt(o.cursor) < BigInt(r.cursor) ? BigInt(o.cursor) : BigInt(r.cursor);
            const upto = (x) => JSON.stringify(x.values.filter((v) => BigInt(v._ts) <= end));
            if (upto(o) !== upto(r)) note("two nodes tell different changes");
          }
          for (const v of r.values) {
            if (BigInt(v._ts) <= BigInt(at) || BigInt(v._ts) > BigInt(r.cursor)) note("a change outside of its page");
            v._deleted ? copy.delete(v._id) : copy.set(v._id, `${v._table} ${plain(v)}`);
          }
          total.changes += r.values.length, total.pages++;
          at = r.cursor;
          if (roll() < 0.4 || last) {
            const n = differ(copy, (await picture(node ^ 1, ["notes"], at)).copy);
            total.checks++;
            if (n) return note(`${n} documents differ after a page of changes`);
          }
          if (last) return;
          last = !running && !r.hasMore;
          await sleep(roll() * 80);
        }
      })();
      const sync = (async () => {
        const copy = new Map();
        for (let cursor = null, last = false; ; ) {
          const node = +(roll() < 0.5);
          const r = await send(node, "POST", "/api/v1/data/sync", JSON.stringify({ cursor, selection: tables(TABLES) }));
          for (const x of r.truncates) for (const [id, v] of copy) if (v.startsWith(`${x.table} `)) copy.delete(id);
          for (const v of r.values) v.deleted ? copy.delete(v.value._id) : copy.set(v.value._id, `${v.table} ${plain(v.value)}`);
          cursor = r.pagination.nextCursor;
          total.pages++;
          if (r.status.snapshotTs) {
            const n = differ(copy, (await picture(node ^ 1, TABLES, r.status.snapshotTs)).copy);
            total.syncs++;
            if (n) return note(`${n} documents differ after a page of a sync`);
            if (last) return;
          }
          last = !running;
          await sleep(roll() * 100);
        }
      })();
      const watched = Promise.all([follow, sync, trouble]);
      await Promise.race([sleep(11000), watched]);
      running = false;
      await Promise.all([...writers, watched]);
    }
    t.check("every page leads to what the tables were at its cursor", wrong.length === 0, `(${wrong[0] ?? ""} ${JSON.stringify(total)})`);
    t.check("enough happened", total.checks > 40 && total.syncs > 20 && total.replaced > 10);
  } finally {
    running = false;
    await c.stop();
  }
};

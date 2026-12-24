// Randomized histories on all nodes while nodes die and freeze and connections break.
import { Client } from "../lib/client.mjs";
import { chaos } from "../lib/chaos.mjs";
import { check } from "../lib/checker.mjs";
import { startCluster, deploy, call, sleep, until } from "../lib/cluster.mjs";

const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];
const some = (xs, n) => [...xs].sort(() => Math.random() - 0.5).slice(0, n);
const now = () => performance.now();

export default async (t, flag) => {
  const c = await startCluster({ nodes: 3 });
  try {
    await deploy(c.url, c.keys.main);
    await histories(t, c, { seconds: +flag("seconds", 25), storm: flag("calm", false) ? null : () => chaos(c) });
  } finally {
    await c.stop();
  }
};

/// Works on `c.url`, whose app is new, for so long and judges what everybody saw. `answered` is told of each acknowledged
/// mutation; `storm` begins to do harm, and what it returns can be stopped.
export async function histories(t, c, { seconds, storm, answered = () => {} }) {
  const lists = ["a", "b", "c", "d1", "d2", "d3"], accounts = 8, pairs = 4;
  await call(c.url, "mutation", "history:openAccounts", { n: accounts });
  await call(c.url, "mutation", "history:hire", { pairs });
  const history = [], wrong = [];
  let item = 0, on = true, acked = 0, unsure = 0;
  const names = new Map();
  const claim = (name, by, got) => { const had = names.get(name); if (had && had !== got) wrong.push(`the name ${name} went to ${had} and to ${got}`); names.set(name, got); };
  const total = (m) => { if (m.reduce((a, b) => a + b, 0) !== accounts * 100 || m.some((x) => x < 0)) wrong.push(`money appeared or vanished: ${m}`); };
  const duty = (d) => { for (const [p, n] of Object.entries(d)) if (n < 1) wrong.push(`nobody is on duty in ${p}`); };

  // One request of a random kind. `run` calls a function and may fail in between.
  const step = async (who, run) => {
    const dice = Math.random();
    if (dice < 0.45) {
      const h = { type: "txn", add: some(lists, 1 + Math.floor(Math.random() * 2)), item: `${who}-${item++}`, start: now() };
      const args = { read: some(lists, Math.floor(Math.random() * 3)), add: h.add, item: h.item };
      try {
        const r = await run("mutation", "history:txn", args);
        Object.assign(h, { end: now(), seen: r.seen, ts: BigInt(r.ts?.$integer ? Buffer.from(r.ts.$integer, "base64").readBigInt64LE() : r.ts) });
        acked++;
        answered();
      } catch (e) {
        h.type = e.failed ? "no" : "lost";
        h.why = e.message;
        e.failed || unsure++;
      }
      history.push(h);
    } else if (dice < 0.65) {
      const h = { type: "look", start: now() };
      h.seen = await run("query", "history:look", { read: some(lists, 1 + Math.floor(Math.random() * 3)) });
      h.end = now();
      history.push(h);
    } else if (dice < 0.75) await run("mutation", "history:transfer", { from: Math.floor(Math.random() * accounts), to: Math.floor(Math.random() * accounts), amount: Math.floor(Math.random() * 60) });
    else if (dice < 0.8) total(await run("query", "history:balances", {}));
    else if (dice < 0.88) { const name = `n${Math.floor(item / 10)}`; claim(name, who, await run("mutation", "history:claim", { name, by: who })); }
    else if (dice < 0.94) await run("mutation", "history:leave", { pair: Math.floor(Math.random() * pairs), who: pick([0, 1]) });
    else if (dice < 0.96) await run("mutation", "history:back", { pair: Math.floor(Math.random() * pairs) });
    else duty(await run("query", "history:duty", {}));
  };

  const refusals = new Map();
  const note = (e) => refusals.set(e.message.slice(0, 160), (refusals.get(e.message.slice(0, 160)) ?? 0) + 1);
  const http = Array.from({ length: 8 }, async (_, i) => {
    while (on) try { await step(`h${i}`, (kind, path, args) => call(c.url, kind, path, args, { ms: 12000 })); } catch (e) { note(e); await sleep(50); }
  });
  // These wait for an answer however long it takes, because a session's mutations happen exactly once.
  const views = [];
  const sessions = Array.from({ length: 6 }, (_, i) => {
    const s = new Client(c.url, { onTransition: (s, m) => views.push([i, m.endVersion.ts, { ...s.state }, new Map(s.queries)]) });
    s.patience = 6000;
    for (const k of lists) s.watch("history:look", { read: [k] });
    return s;
  });
  const socket = sessions.map(async (s, i) => {
    while (on) try {
      await step(`s${i}`, async (kind, path, args) => kind === "query" ? call(c.url, kind, path, args, { ms: 12000 }) : (await s.mutation(path, args)).value);
    } catch (e) { note(e); await sleep(50); }
  });
  const begun = now(), harm = storm?.();
  await sleep(seconds * 1000);
  const storms = await harm?.stop();
  on = false;
  const stuck = await Promise.race([Promise.all([...http, ...socket]).then(() => false), sleep(40000).then(() => true)]);
  t.check("everything that was asked is answered in the end", !stuck, stuck ? JSON.stringify(sessions.map((s) => ({ open: s.open.size, codes: s.codes.slice(-3), fatal: s.fatal }))) : "");

  const final = {};
  for (const k of lists) final[k] = await call(c.url, "query", "history:whole", { k });
  const newest = JSON.stringify(lists.map((k) => final[k].map((x) => x.v)));
  const shown = (s) => JSON.stringify(lists.map((k) => { for (const [id, [, a]] of s.queries) if (a.read[0] === k) return s.state[id]?.[k]; }));
  t.check("every subscription ends at the final state", await until(() => sessions.every((s) => shown(s) === newest), 15000), `(${sessions.filter((s) => shown(s) !== newest).length} of ${sessions.length} did not)`);
  for (const [i, at, state, queries] of views) {
    const seen = {};
    for (const id of queries.keys()) Object.assign(seen, state[id]);
    history.push({ type: "view", session: i, at: Buffer.from(at, "base64").readBigUInt64LE(), seen });
  }
  for (const s of sessions) { if (s.gap) wrong.push(`a transition does not follow the one before: ${s.gap}`); if (s.fatal) wrong.push(`fatal: ${s.fatal}`); if (s.failure) wrong.push(`a query failed: ${s.failure}`); s.close(); }
  total(await call(c.url, "query", "history:balances"));
  duty(await call(c.url, "query", "history:duty"));
  for (const [name, by] of await call(c.url, "query", "history:names")) { claim(name, "", by); }
  wrong.push(...check(history, final));
  t.say(`${acked} list mutations acknowledged, ${unsure} without an answer, ${history.filter((h) => h.type === "look").length} queries, ${views.length} transitions; ${storms ?? "calm"}`);
  const waits = history.filter((h) => h.type === "txn").map((h) => [h.end - h.start, h]).sort((a, b) => b[0] - a[0]);
  t.say(`the longest that a client waited for its mutation: ${waits.slice(0, 3).map(([ms, h]) => `${(ms / 1000).toFixed(1)} s (${h.item[0] === "s" ? "WebSocket" : "HTTP"}, from second ${((h.start - begun) / 1000).toFixed(0)})`).join(", ")}`);
  for (const [why, n] of refusals) t.say(`${n} x ${why}`);
  t.check("the history is serializable, in real time, and nothing is lost or doubled", wrong.length === 0, wrong.length ? `(${wrong.length} faults)\n       ${wrong.slice(0, 8).join("\n       ")}` : "");
}

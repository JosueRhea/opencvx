// Things that go wrong, one after another, until stopped.
import { sleep } from "./cluster.mjs";

const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];

/// `kinds` are among kill, freeze, cut, backends. One node is always left alone, so that there is somebody to ask.
export function chaos(cluster, kinds = ["kill", "freeze", "cut", "backends"], pause = 700) {
  let on = true;
  const done = {};
  const busy = new Set();
  const spare = () => pick(cluster.nodes.filter((n) => !busy.has(n)));
  const acts = {
    async kill() {
      const n = spare();
      busy.add(n);
      await n.kill();
      await sleep(Math.random() * 1500);
      await n.start();
      busy.delete(n);
    },
    // Longer than Postgres lets a transaction sit idle, or shorter. The balancer does not know.
    async freeze() {
      const n = spare();
      busy.add(n);
      n.signal("SIGSTOP");
      await sleep(pick([300, 1500, 7000]));
      n.signal("SIGCONT");
      busy.delete(n);
    },
    async cut() { cluster.lb.cutAll(); },
    async backends() {
      await cluster.sql("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND random() < 0.5");
    },
  };
  const going = new Set();
  const loop = (async () => {
    while (on) {
      const kind = pick(kinds);
      if ((kind === "kill" || kind === "freeze") && busy.size >= cluster.nodes.length - 1) { await sleep(100); continue; }
      done[kind] = (done[kind] ?? 0) + 1;
      const p = acts[kind]().finally(() => going.delete(p));
      going.add(p);
      await sleep(pause * (0.5 + Math.random()));
    }
    await Promise.all(going);
  })();
  return { async stop() { on = false; await loop; return Object.entries(done).map(([k, n]) => `${n} ${k}`).join(", "); } };
}

// A node that was paused while it held a job, and goes on after another node has taken the job over.
import { startCluster, deploy, call, sleep, until } from "../lib/cluster.mjs";

export default async (t) => {
  const c = await startCluster({ nodes: 2, workers: 2 });
  const [a, b] = c.nodes;
  try {
    await deploy(a.url, c.keys.main);
    const state = async (n = a) => (await call(n.url, "query", "work:jobs"))[0];
    const leased = () => c.sql("SELECT 1 FROM jobs WHERE pool = 0 AND lease_until > 0");
    await sleep(500);
    b.signal("SIGSTOP");
    // All threads for actions are busy, so the job that `a` takes waits there.
    const busy = Array.from({ length: 12 }, () => call(a.url, "action", "work:burnAction", { ms: 5000 }).catch((e) => t.say(e.message)));
    await sleep(500);
    await call(a.url, "mutation", "work:later", { ms: 25000, box: "slow", after: 100 });
    t.check("a job was taken", await until(async () => (await leased()).length === 1));
    a.signal("SIGSTOP"), b.signal("SIGCONT");
    t.check("and waits", (await state(b)).state.kind === "pending");
    // The lease runs out, and the other node begins the action.
    const began = await until(async () => (await call(b.url, "query", "work:jobs"))[0].state.kind === "inProgress", 40000, 100);
    t.check("the other node began it", began);
    a.signal("SIGCONT");
    await Promise.all(busy);
    let last;
    await until(async () => (last = (await state()).state).kind !== "inProgress", 40000, 100);
    t.check("it ends as it went", last.kind === "success", JSON.stringify(last));
    t.check("and happened once", (await call(a.url, "query", "work:list", { box: "slow" })).length === 1);
  } finally { await c.stop(); }
};

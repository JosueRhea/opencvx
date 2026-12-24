// A function has a second of its own time. That the machine was busy with others does not count.
import { startCluster, deploy, call, sleep } from "../lib/cluster.mjs";

export default async (t) => {
  const c = await startCluster({ nodes: 1, workers: 2 });
  const [n] = c.nodes, burn = (ms) => call(n.url, "query", "work:burn", { ms, salt: Math.random() }).then(() => "", (e) => e.message);
  try {
    await deploy(n.url, c.keys.main);
    await burn(100);
    const t0 = performance.now();
    await burn(300);
    const scale = 300 / (performance.now() - t0);
    const going = burn(500 * scale);
    await sleep(150);
    n.signal("SIGSTOP");
    await sleep(1500);
    n.signal("SIGCONT");
    const said = await going;
    t.check("a run that could not go on for a while still ends well", said === "", said);
    // Ten times what is needed: the machine may have been slower while it was measured. It ends after its second anyway.
    t.check("one that takes too long itself does not", /timed out/.test(await burn(30_000 * scale)));
  } finally { await c.stop(); }
};

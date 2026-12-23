// A large value is held against every member of a union without being written out for each.
import { startCluster, deploy, call } from "../lib/cluster.mjs";

export default async (t) => {
  const c = await startCluster({ nodes: 1, workers: 1 });
  try {
    await deploy(c.url, c.keys.main);
    const a = Array.from({ length: 8000 }, (_, i) => Array.from({ length: 40 }, (_, j) => i * j));
    const time = async (f, x) => { const t0 = Date.now(); const said = await call(c.url, "query", `hostile:${f}`, { x }).catch((e) => e.message); return { ms: Date.now() - t0, said }; };
    await time("anything", {});
    const plain = await time("anything", { kind: "k199", b: a }), fits = await time("member", { kind: "k199", a }), not = await time("member", { kind: "k199", b: a });
    t.check("a member that fits is found", fits.said === 1, `${fits.said}`.slice(0, 200));
    t.check("a value that fits none is refused with a text", /does not match validator/.test(not.said), `${not.said}`.slice(0, 200));
    // Once for the error, not once for each of the 200 members.
    t.check("and in little more time than any value takes", not.ms < 20 * plain.ms + 500, `${not.ms} ms, any value ${plain.ms} ms`);
  } finally { await c.stop(); }
};

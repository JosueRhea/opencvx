// An action that keeps many large requests open cannot take the memory of the node.
import http from "node:http";
import { startCluster, deploy, call, sleep } from "../lib/cluster.mjs";

export default async (t) => {
  // Answers with the start of a body that never ends.
  const server = http.createServer((q, r) => { q.resume(); q.on("end", () => { r.writeHead(200); r.write("x"); }); });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const c = await startCluster({ nodes: 1 });
  try {
    await deploy(c.nodes[0].url, c.keys.main);
    const before = c.nodes[0].usage().mb;
    let most = 0, done = false;
    const end = call(c.nodes[0].url, "action", "work:hoard", { url: `http://127.0.0.1:${server.address().port}/`, times: 40, mb: 30 }).then(String, (e) => e.message).finally(() => (done = true));
    while (!done) most = Math.max(most, c.nodes[0].usage().mb), await sleep(50);
    t.say(await end);
    t.check("what it sends counts against its memory", most - before < 600, `${most - before} MB`);
    t.check("the node goes on", (await call(c.nodes[0].url, "query", "work:one")) === 1);
  } finally { await c.stop(); server.closeAllConnections(); server.close(); }
};

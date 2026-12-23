// A client that lost its connection repeats a mutation on another node while the first attempt still runs.
import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { startCluster, deploy, call } from "../lib/cluster.mjs";

/// Sends one mutation as request 0 of `session` and returns the answer.
const send = (node, session, udfPath, args) => new Promise((ok, no) => {
  const ws = new WebSocket(`${node.url.replace("http", "ws")}/api/1.52.0/sync`, { perMessageDeflate: false });
  ws.on("error", no);
  ws.on("open", () => {
    ws.send(JSON.stringify({ type: "Connect", sessionId: session, connectionCount: 0, lastCloseReason: null, clientTs: Date.now() }));
    ws.send(JSON.stringify({ type: "Mutation", requestId: 0, udfPath, args: [args] }));
  });
  ws.on("message", (raw) => { const m = JSON.parse(raw); if (m.type === "MutationResponse") ws.close(), ok(m); });
});

export default async (t) => {
  const c = await startCluster({ nodes: 2, workers: 3 });
  try {
    const [a, b] = c.nodes;
    await deploy(a.url, c.keys.main);
    let twice = 0, differ = 0;
    for (let i = 0; i < 10; i++) {
      const box = `b${i}`, session = randomUUID();
      const said = await Promise.all([a, b].map((n) => send(n, session, "work:burnThenPut", { ms: 100, box })));
      if (said[0].ts !== said[1].ts) differ++;
      if ((await call(a.url, "query", "work:list", { box })).length !== 1) twice++;
    }
    t.check("a mutation that two nodes run at once happens once", twice === 0, `${twice} of 10 happened twice`);
    t.check("and both give the same answer", differ === 0, `${differ} of 10`);
  } finally { await c.stop(); }
};

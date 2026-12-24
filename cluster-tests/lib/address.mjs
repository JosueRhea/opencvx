// The one address of a database that moves between machines, as a virtual IP or a DNS name would be. It is a
// process of its own, because tests start programs and wait for them.
import { fork } from "node:child_process";
import net from "node:net";

if (process.send) {
  const live = new Set();
  let to = 0;
  const s = net.createServer((a) => {
    const b = net.connect(to || 1, "127.0.0.1");
    const end = () => (a.destroy(), b.destroy(), live.delete(a));
    live.add(a);
    for (const x of [a, b]) x.setNoDelay(true).on("error", end).on("close", end);
    a.pipe(b), b.pipe(a);
  }).listen(0, "127.0.0.1", () => process.send(s.address().port));
  process.on("message", (port) => { to = port; for (const x of live) x.destroy(); process.send("moved"); });
  process.on("disconnect", () => process.exit(0));
}

/// `move(0)`: nobody is there.
export async function address(port) {
  const p = fork(import.meta.filename);
  const answer = () => new Promise((r) => p.once("message", r));
  const it = { url: `postgres://opencvx@127.0.0.1:${await answer()}`, async move(port) { const a = answer(); p.send(port); await a; }, stop: () => p.kill() };
  await it.move(port);
  return it;
}

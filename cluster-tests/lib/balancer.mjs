// A load balancer that can misbehave. Every request goes to the next node, also when the client
// keeps its connection; bytes are passed on as they are, so WebSockets and odd HTTP work too.
import net from "node:net";

const REQUEST = /^[A-Z]+ \S+ HTTP\/1\.[01]\r\n/;

// `targets` are ports. `faults` may be changed at any time: `delay` holds back every chunk for so many
// milliseconds, `cut` is the chance that a chunk ends its connection instead of arriving.
export async function balancer(targets, port = 0) {
  const live = new Set();
  const out = new Set();
  const faults = { delay: 0, cut: 0 };
  let turn = 0;
  const next = (tried) => {
    for (let i = 0; i < targets.length; i++) {
      const at = turn++ % targets.length;
      if (!tried.has(at) && !out.has(at)) return at;
    }
    return -1;
  };
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    live.add(client);
    client.setNoDelay(true);
    let up = null, answered = false, upgraded = false;
    const end = () => (live.delete(client), client.destroy(), up?.destroy());
    client.on("error", end);
    client.on("close", end);
    const pass = (to, chunk) => {
      if (faults.cut && Math.random() < faults.cut) return end();
      const write = () => to.destroyed || to.write(chunk);
      faults.delay ? setTimeout(write, faults.delay) : write();
    };
    const connect = (first, tried = new Set()) => {
      const at = next(tried);
      if (at < 0) return end();
      const s = net.connect({ port: targets[at], host: "127.0.0.1", allowHalfOpen: true });
      let open = false;
      s.setNoDelay(true).setMaxListeners(0);
      s.on("connect", () => ((open = true), (s.node = at), pass(s, first)));
      s.on("data", (d) => {
        if (s !== up) return;
        if (!answered && /^HTTP\/1\.1 101/.test(d.toString("latin1", 0, 12))) upgraded = true;
        answered = true;
        pass(client, d);
      });
      s.on("end", () => s === up && client.end());
      s.on("error", () => {
        if (s !== up) return;
        // Nobody has seen the request yet, so another node may have it.
        if (!open) return connect(first, tried.add(at));
        end();
      });
      s.on("close", () => s === up && open && client.end());
      up = s;
      answered = false;
    };
    client.on("data", (d) => {
      if (!up) return connect(d);
      if (!upgraded && answered && REQUEST.test(d.toString("latin1", 0, 2000))) {
        const old = up;
        connect(d);
        return old.destroy();
      }
      if (up.connecting) return up.once("connect", () => pass(up, d));
      pass(up, d);
    });
    client.on("end", () => up?.end());
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return {
    port: server.address().port,
    faults,
    // Takes a node out of rotation, as a health check would, or puts it back.
    out: (i, is = true) => (is ? out.add(i) : out.delete(i)),
    cutAll: () => live.forEach((c) => c.destroy()),
    stop: () => (server.close(), live.forEach((c) => c.destroy())),
  };
}

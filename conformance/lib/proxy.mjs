// A recording proxy between the official client or CLI and the backend. It is how coverage is
// measured: every route and every sync message that really crossed the wire is counted.
import http from "node:http";
import net from "node:net";
import { WebSocketServer, WebSocket } from "ws";

// `tamper(text)` lets the sabotage check rewrite what the backend answered.
export async function recordingProxy(target, port, seen, tamper) {
  const to = new URL(target);
  const route = (method, url) => `${method} ${url.split("?")[0]}`;
  // Function logs carry one "@@syscall NAME" line per syscall used (see apps/main/convex/trace.ts).
  const scan = (text) => {
    for (const m of text.matchAll(/@@syscall ([\w./]+)/g)) seen.add(`syscall ${m[1]}`);
    for (const m of text.matchAll(/"(?:path|udfPath)":\s*"(_system\/[\w/]+)(?:\.js)?(?::(\w+))?"/g)) seen.add(`system ${m[1]}:${m[2] ?? "default"}`);
  };
  const spy = (stream) => {
    let text = "";
    stream.on("data", (d) => text.length < 4e6 && (text += d.toString("latin1")));
    stream.on("end", () => scan(text));
  };
  const server = http.createServer((req, res) => {
    spy(req);
    seen.add("route " + route(req.method, req.url));
    const up = http.request(
      { host: to.hostname, port: to.port, path: req.url, method: req.method, headers: req.headers },
      (r) => {
        spy(r);
        if (tamper && /json/.test(r.headers["content-type"] ?? "")) {
          const parts = [];
          r.on("data", (d) => parts.push(d));
          r.on("end", () => {
            const { "content-length": _, "transfer-encoding": __, ...h } = r.headers;
            res.writeHead(r.statusCode, r.statusMessage, h);
            res.end(tamper(Buffer.concat(parts).toString("utf8")));
          });
          return;
        }
        res.writeHead(r.statusCode, r.statusMessage, r.headers);
        r.pipe(res);
      },
    );
    up.on("error", (e) => {
      res.writeHead(502);
      res.end(`proxy: ${e.message}`);
    });
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, sock, head) => {
    seen.add("route " + route("GET", req.url));
    wss.handleUpgrade(req, sock, head, (client) => {
      const up = new WebSocket(`ws://${to.host}${req.url}`);
      const queue = [];
      client.on("message", (m, bin) => {
        scan(m.toString());
        try {
          const j = JSON.parse(m.toString());
          seen.add(`sync client ${j.type}`);
          for (const x of j.modifications ?? []) seen.add(`sync client ${j.type}.${x.type}`);
          if (j.type === "Authenticate") seen.add(`sync client Authenticate.${j.tokenType}`);
        } catch {}
        up.readyState === 1 ? up.send(m, { binary: bin }) : queue.push([m, bin]);
      });
      up.on("open", () => queue.splice(0).forEach(([m, bin]) => up.send(m, { binary: bin })));
      up.on("message", (m, bin) => {
        scan(m.toString());
        try {
          const j = JSON.parse(m.toString());
          seen.add(`sync server ${j.type}`);
          for (const x of j.modifications ?? []) seen.add(`sync server ${j.type}.${x.type}`);
        } catch {}
        client.send(m, { binary: bin });
      });
      const ok = (c) => (c >= 1000 && c < 5000 && ![1004, 1005, 1006, 1015].includes(c) ? c : 1000);
      client.on("close", (c, r) => up.close(ok(c), r.toString().slice(0, 120)));
      up.on("close", (c, r) => client.close(ok(c), r.toString().slice(0, 120)));
      client.on("error", () => up.terminate());
      up.on("error", () => client.terminate());
    });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${port}`,
    stop: () => {
      server.close();
      server.closeAllConnections();
      for (const c of wss.clients) c.terminate();
    },
  };
}

// All held at once, so no two callers are ever handed the same port.
export async function freePorts(n) {
  const held = [];
  for (let i = 0; i < n; i++) {
    const s = net.createServer();
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    held.push(s);
  }
  const ports = held.map((s) => s.address().port);
  await Promise.all(held.map((s) => new Promise((r) => s.close(r))));
  return ports;
}

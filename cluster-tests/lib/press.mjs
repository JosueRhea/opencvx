// As many calls as a node takes: `node press.mjs PORTS CONNECTIONS SECONDS KIND PATH HOSTS ARGS`. Plain sockets with one
// request at a time each, because `fetch` would be the slowest part. `#` in ARGS becomes a new number each time.
import net from "node:net";

const [ports, connections, seconds, kind, path, hosts, args] = process.argv.slice(2);
const P = ports.split(","), H = hosts.split(",");
let done = 0, failed = 0, first = "", on = false, serial = process.pid * 1e7;
const took = [];
const one = (i) => new Promise((ready) => {
  const s = net.connect(+P[i % P.length], "127.0.0.1", ready).setNoDelay(true);
  let t0 = 0, had = "";
  const ask = () => {
    const body = `{"path":"${path}","args":${args.replaceAll("#", () => serial++)},"format":"json"}`;
    t0 = performance.now();
    s.write(`POST /api/${kind} HTTP/1.1\r\nhost: ${H[i % H.length]}.localhost\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
  };
  s.on("data", (d) => {
    had += d.toString("latin1");
    const at = had.indexOf("\r\n\r\n");
    if (at < 0 || had.length < at + 4 + +/content-length: (\d+)/i.exec(had)[1]) return;
    if (on) had.includes('"status":"success"') ? (done++, took.push(performance.now() - t0)) : (failed++, first ||= had.slice(0, 600));
    had = "";
    ask();
  });
  s.on("close", () => { if (on) failed++, first ||= "connection closed"; });
  ask();
});
await Promise.all(Array.from({ length: +connections }, (_, i) => one(i)));
setTimeout(() => {
  on = true;
  const t0 = performance.now();
  setTimeout(() => {
    on = false;
    took.sort((a, b) => a - b);
    console.log(JSON.stringify({ rate: done / ((performance.now() - t0) / 1000), failed, first, p50: took[took.length >> 1], p99: took[Math.floor(took.length * 0.99)] }));
    process.exit(0);
  }, seconds * 1000);
}, 700);

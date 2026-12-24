// What strangers can make a node hold or do: small requests that unpack into huge ones, and messages that never end.
import crypto from "node:crypto";
import net from "node:net";
import zlib from "node:zlib";
import { startCluster, sleep, until } from "../lib/cluster.mjs";

/// A raw WebSocket, for frames that no proper client sends.
const socket = (port, deflate) => new Promise((resolve, reject) => {
  const s = net.connect(port, "127.0.0.1", () => s.write(`GET /api/1.31.0/sync HTTP/1.1\r\nHost: main.localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString("base64")}\r\n${deflate ? "Sec-WebSocket-Extensions: permessage-deflate\r\n" : ""}\r\n`));
  s.heard = "";
  s.on("error", () => {});
  s.on("data", (d) => { s.heard += d.toString("latin1"); if (s.heard.includes("\r\n\r\n")) resolve(s); });
  s.on("close", () => { s.over = true; reject(new Error(`closed: ${s.heard}`)); });
});
// The mask is zero, so the data goes as it is.
const frame = (op, fin, packed, data) => { const h = Buffer.alloc(14); h[0] = (fin ? 128 : 0) | (packed ? 64 : 0) | op; h[1] = 255; h.writeBigUInt64BE(BigInt(data.length), 2); return Buffer.concat([h, data]); };

export default async (t) => {
  const c = await startCluster({ nodes: 1, workers: 4, deployments: ["main", "other"] });
  const [node] = c.nodes;
  let peak = 0;
  const timer = setInterval(() => { try { peak = Math.max(peak, node.usage().mb); } catch {} }, 50);
  const post = (path, body, headers = {}) => fetch(node.url + path, { method: "POST", headers: { "content-encoding": "br", ...headers }, body }).then(async (r) => `${r.status} ${await r.text()}`);
  try {
    const bomb = zlib.brotliCompressSync(Buffer.alloc(400e6, "a"), { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
    for (const path of ["/api/get_config", "/api/deploy2/start_push"]) {
      peak = 0;
      const said = await Promise.all([1, 2].map(() => post(path, bomb)));
      await sleep(100);
      t.check(`${bomb.length} bytes from a stranger to ${path} do not become a lot`, peak < 300, `${peak} MB, ${said[0].slice(0, 200)}`);
    }
    // An administrator's push may be large.
    const config = (key, n) => zlib.brotliCompressSync(JSON.stringify({ adminKey: key, more: "x".repeat(n) }));
    const wrong = await post("/api/get_config_hashes", config("main|00", 1e6)), right = await post("/api/get_config_hashes", config(c.keys.main, 1e6));
    t.check("a key in the body is enough for an ordinary size", wrong.startsWith("401") && right.startsWith("200"), `${wrong.slice(0, 100)} ${right.slice(0, 100)}`);
    const large = await post("/api/deploy2/start_push", config(c.keys.main, 60e6), { authorization: `Convex ${c.keys.main}` });
    t.check("a push may be larger than that", !large.includes("larger than"), large.slice(0, 200));
    const stranger = await post("/api/deploy2/start_push", config(c.keys.main, 60e6), { authorization: `Convex main|${"0".repeat(64)}` });
    t.check("but not with a wrong key", stranger.includes("larger than"), stranger.slice(0, 200));

    // Messages without an end.
    await sleep(500);
    const part = Buffer.alloc(16e6, 97), before = node.usage().mb;
    const open = await Promise.all(Array.from({ length: 12 }, () => socket(node.port, false)));
    for (const s of open) { s.write(frame(1, false, false, part)); for (let i = 0; i < 2; i++) s.write(frame(0, false, false, part)); }
    await sleep(3000);
    const held = node.usage().mb - before;
    t.check("unfinished messages have a common limit", held < 330 && open.some((s) => s.over) && open.some((s) => !s.over), `${held} MB, ${open.filter((s) => s.over).length} closed`);
    for (const s of open) s.destroy();
    t.check("and make room when they are gone", await until(async () => { const s = await socket(node.port, false); s.write(frame(1, false, false, part)); s.write(frame(0, true, false, part)); await sleep(300); const ok = s.heard.includes("Invalid JSON"); s.destroy(); return ok; }, 5000, 200));

    // Strangers send most of a large body and then almost nothing, under several host names.
    const slow = [];
    for (const [n, size] of [[34, 16e6], [10, 2e6], [20, 2e5], [20, 3e4]]) for (let i = 0; i < n; i++) {
      // One after the other, or those that are refused together leave a gap.
      slow.push(await new Promise((resolve) => {
        const s = net.connect(node.port, "127.0.0.1", () => s.write(Buffer.concat([Buffer.from(`POST /api/query HTTP/1.1\r\nHost: h${i % 3}\r\nContent-Length: ${size}\r\n\r\n`), Buffer.alloc(size - 100, 97)]), () => resolve(s)));
        s.on("error", () => resolve(s));
      }));
      await sleep(10);
    }
    await sleep(500);
    const usual = await fetch(`${node.url}/api/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "work:one", args: { x: "x".repeat(6e4) }, format: "json" }) }).then((r) => r.text());
    t.check("strangers with large bodies do not stop ordinary requests", /Could not find/.test(usual), usual.slice(0, 200));
    for (const s of slow) s.destroy();

    // One message of 58 KB unpacks to 60 MB. The thread that owns the sockets has better things to do.
    const packed = frame(1, true, true, zlib.deflateRawSync(Buffer.alloc(60e6, "a"), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).subarray(0, -4));
    const calm = [], busy = [];
    const ping = async (into) => { const t0 = performance.now(); await (await fetch(`${node.url}/version`)).text(); into.push(performance.now() - t0); };
    for (let i = 0; i < 20; i++) await ping(calm);
    const bombs = await Promise.all(Array.from({ length: 12 }, () => socket(node.port, true)));
    const spent = node.usage().cpu;
    for (const s of bombs) s.write(packed);
    // Health is answered without a worker.
    const t0 = performance.now();
    let worst = 0;
    while (performance.now() - t0 < 1500) { const a = performance.now(); await (await fetch(`${node.url}/_opencvx/health`)).text(); worst = Math.max(worst, performance.now() - a); }
    t.check("messages are unpacked away from the sockets", worst < 100, `the slowest answer took ${worst.toFixed(0)} ms; ${(node.usage().cpu - spent).toFixed(1)} s of work`);
    t.check("and are understood", bombs.every((s) => s.heard.includes("Invalid JSON")), bombs.map((s) => s.heard.slice(-80)).join("\n").slice(0, 400));
    for (const s of bombs) s.destroy();
    t.check("the node lives", node.status() === null, node.status());
  } finally { clearInterval(timer); await c.stop(); }
};

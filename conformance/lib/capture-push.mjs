// node lib/capture-push.mjs OUT_DIR: pushes the test app to the reference and saves every request
// and response, so the push protocol can be read instead of guessed.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync, spawn } from "node:child_process";
import { ROOT, startOracle } from "./targets.mjs";
import { freePorts } from "./proxy.mjs";
const out = process.argv[2];
fs.mkdirSync(out, { recursive: true });
const [port, sitePort, proxy] = await freePorts(3);
const o = await startOracle({ port, sitePort, log: "capture" });
let n = 0;
const srv = http.createServer(async (req, res) => {
  const parts = [];
  for await (const c of req) parts.push(c);
  const body = Buffer.concat(parts);
  const r = await fetch(o.url + req.url, { method: req.method, headers: req.headers, body: body.length ? body : undefined });
  const reply = Buffer.from(await r.arrayBuffer());
  const plain = req.headers["content-encoding"] === "br" ? zlib.brotliDecompressSync(body) : body;
  const pretty = (b) => { try { return JSON.stringify(JSON.parse(b), null, 1); } catch { return b.toString(); } };
  fs.writeFileSync(path.join(out, `${++n}${req.url.split("?")[0].replaceAll("/", "_")}.txt`), `${req.method} ${req.url}\n${JSON.stringify(req.headers, null, 1)}\n\n${pretty(plain)}\n\n==== ${r.status} ${r.headers.get("content-type")}\n${pretty(reply)}\n`);
  res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "text/plain" }).end(reply);
});
srv.listen(proxy, "127.0.0.1");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cap-"));
fs.cpSync(path.join(ROOT, "apps/main"), dir, { recursive: true });
fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
const run = (args) => new Promise((ok) => spawn(path.join(ROOT, "node_modules/.bin/convex"), args, { cwd: dir, stdio: "inherit", env: { ...process.env, CONVEX_SELF_HOSTED_URL: `http://127.0.0.1:${proxy}`, CONVEX_SELF_HOSTED_ADMIN_KEY: o.adminKey, CI: "1" } }).on("close", ok));
await run(["deploy", "--typecheck", "disable", "-y"]);
await run(["env", "set", "A", "b"]);
o.stop();
srv.close();
process.exit(0);

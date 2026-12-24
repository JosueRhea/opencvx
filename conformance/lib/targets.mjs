// Starts the two systems under comparison: the official backend ("oracle") and opencvx.
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORACLE_TAG = "precompiled-2026-12-23-0de5c98";
const ORACLE_SHA = {
  "aarch64-apple-darwin": "5dfb7e9d7127161fc5529be0dd72d8203092b207b10072cd3871cf12b0a77958",
  "aarch64-unknown-linux-gnu": "ec17c8004b06b2406d761a4d8444c2ad1cca41154f7a67e6a4c0163a0f0c41fc",
  "x86_64-unknown-linux-gnu": "550c44de36b5805f1d9669cbad680ab7415dc1d48ddaa22dce8299f281c7c561",
};
const SECRET = createHash("sha256").update("opencvx conformance").digest("hex");

// `dead` tells why the server is gone, so that a crash is reported at once.
export async function waitFor(url, ms = 20000, dead = () => null) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    if (dead()) throw new Error(`${url}: the server ${dead()}`);
    if (Date.now() > end) throw new Error(`${url} did not come up in ${ms} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function oracleBinary() {
  const bin = path.join(ROOT, ".oracle/convex-local-backend");
  if (fs.existsSync(bin)) return bin;
  const triple = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-${process.platform === "darwin" ? "apple-darwin" : "unknown-linux-gnu"}`;
  const url = `https://github.com/get-convex/convex-backend/releases/download/${ORACLE_TAG}/convex-local-backend-${triple}.zip`;
  const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
  const sha = createHash("sha256").update(buf).digest("hex");
  if (ORACLE_SHA[triple] && ORACLE_SHA[triple] !== sha) throw new Error(`oracle checksum mismatch: ${sha}`);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin + ".zip", buf);
  execFileSync("unzip", ["-o", "-q", bin + ".zip", "-d", path.dirname(bin)]);
  return bin;
}

// The reference starts processes of its own, which outlive it. Whoever ends a server ends those too,
// also when this process is interrupted.
const running = new Set();
const below = (pid) => { try { return execFileSync("pgrep", ["-P", `${pid}`]).toString().split("\n").filter(Boolean).flatMap((p) => [+p, ...below(p)]); } catch { return []; } };
export function end(child) {
  running.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const all = below(child.pid);
  child.kill("SIGKILL");
  for (const pid of all) try { process.kill(pid, "SIGKILL"); } catch {}
}
process.on("exit", () => { for (const c of [...running]) end(c); });
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => process.exit(1));

export function track(child, log) {
  running.add(child);
  const out = fs.createWriteStream(log);
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  let dead = null;
  child.on("exit", (code, sig) => (dead = `exited with ${code ?? sig}`));
  return { child, log, status: () => dead };
}

export async function startOracle({ port, sitePort, log = "oracle" }) {
  const bin = await oracleBinary();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oracle-"));
  const name = "conformance";
  const adminKey = execFileSync(bin, ["keygen", "admin-key", "--instance-name", name, "--instance-secret", SECRET])
    .toString()
    .trim();
  const args = [
    path.join(dir, "db.sqlite3"),
    ...["--interface", "127.0.0.1", "--port", `${port}`, "--site-proxy-port", `${sitePort}`],
    ...["--instance-name", name, "--instance-secret", SECRET, "--local-storage", path.join(dir, "storage")],
    "--disable-beacon",
  ];
  const p = track(spawn(bin, args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] }), path.join(ROOT, `.oracle/${log}.log`));
  await waitFor(`http://127.0.0.1:${port}/version`, 20000, p.status);
  return {
    name: "oracle",
    url: `http://127.0.0.1:${port}`,
    siteUrl: `http://127.0.0.1:${sitePort}`,
    adminKey,
    log: p.log,
    status: p.status,
    stop() {
      end(p.child);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

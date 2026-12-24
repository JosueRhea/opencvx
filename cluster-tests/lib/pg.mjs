// Postgres instances of these tests. Many nodes need many connections, and some tests stop their database,
// so none of this happens to the one that everybody shares.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const packages = path.resolve(import.meta.dirname, "../../conformance/node_modules/@embedded-postgres");
const bin = (name) => path.join(packages, fs.readdirSync(packages)[0], "native/bin", name);
const run = (name, ...args) => execFileSync(bin(name), args, { stdio: "ignore" });

/// An instance with its data in `data`. Everything it writes is synced to disk.
export function postgres(data, port) {
  const running = () => { try { run("pg_ctl", "-D", data, "status"); return true; } catch { return false; } };
  return {
    url: `postgres://opencvx@127.0.0.1:${port}`,
    data,
    start(options = "") {
      if (!fs.existsSync(path.join(data, "PG_VERSION"))) {
        fs.mkdirSync(data, { recursive: true });
        run("initdb", "-D", data, "-U", "opencvx", "-A", "trust", "-E", "UTF8", "--locale=C");
      }
      if (running()) {
        // Its programs belong to the worktree that started it. Without them it answers, but can no longer load anything.
        const pid = fs.readFileSync(path.join(data, "postmaster.pid"), "utf8").split("\n")[0];
        if (fs.existsSync(execFileSync("ps", ["-o", "args=", "-p", pid]).toString().split(" ")[0])) return;
        run("pg_ctl", "-D", data, "-w", "-m", "fast", "stop");
      }
      try { run("pg_ctl", "-D", data, "-w", "-l", path.join(data, "server.log"), "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c max_connections=1000 ${options}`, "start"); }
      // Another test may have started it at the same moment.
      catch (e) { for (let i = 0; !running(); i++) { if (i === 20) throw e; execFileSync("sleep", ["0.5"]); } }
    },
    stop() { if (running()) run("pg_ctl", "-D", data, "-w", "-m", "fast", "stop"); },
    /// Makes a standby the one that takes writes.
    promote() { run("pg_ctl", "-D", data, "-w", "promote"); },
    remove() { this.stop(); fs.rmSync(data, { recursive: true, force: true }); },
  };
}

/// The one that all of these tests share. It keeps running: another test may be using it.
export const ours = () => postgres(path.join(os.homedir(), ".cache/opencvx/pg-cluster"), 54331);

/// One for a test that stops it.
export async function own() {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });
  return postgres(fs.mkdtempSync(path.join(os.tmpdir(), "opencvx-cluster-pg-")), port);
}

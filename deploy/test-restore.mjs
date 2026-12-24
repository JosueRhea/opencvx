// node deploy/test-restore.mjs: takes backups of the running cluster of compose.yaml while it is being written to,
// restores them into a second one, and checks that what is there is one moment of the first, whole and in order.
// The second cluster is a project called opencvx-restored on ports 8180 and 8543, and is removed at the end.
import { execFileSync, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { call, deploy, sleep, until } from "../cluster-tests/lib/cluster.mjs";

const here = import.meta.dirname, run = promisify(execFile);
const second = { ...process.env, COMPOSE_PROJECT_NAME: "opencvx-restored", HTTP_PORT: "8180", HTTPS_PORT: "8543" };
const sh = async (cmd, args, env = process.env) => { const { stdout, stderr } = await run(cmd, args, { cwd: here, env, maxBuffer: 1e8 }); return (stdout + stderr).trim(); };
const compose = (env, ...a) => execFileSync("docker", ["compose", ...a], { cwd: here, env, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
let wrong = 0;
const check = (what, ok, more = "") => { console.log(`${ok ? "ok  " : "BAD "} ${what} ${more}`); if (!ok) wrong++; };

const url = "http://restore.localhost", there = "http://restore.localhost:8180";
const key = compose(process.env, "exec", "-T", "opencvx-1", "opencvx", "deployment", "create", "restore");
await deploy(url, key);
const WRITERS = 6, ROWS = 5, tag = `w${Date.now()}`;
let on = true;
const acked = Array.from({ length: WRITERS }, () => []); // when the n-th mutation of each writer was sent and answered
const writers = acked.map(async (mine, w) => {
  for (let n = 0; on; n++) {
    const sent = Date.now();
    await call(url, "mutation", "work:flood", { box: `${tag}-${w}-${n}`, rows: ROWS, size: 200 });
    mine.push([sent, Date.now()]);
  }
});
await sleep(5000);
console.log(`backup 1: ${await sh("./backup.sh", [])}`);
await sleep(5000);
const clock = async () => Date.parse(compose(process.env, "exec", "-T", "postgres", "psql", "-U", "opencvx", "-Atc", "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"));
const skew = (await clock()) - Date.now();
const moment = Date.now(), text = new Date(moment + skew).toISOString().replace("T", " ").replace("Z", "+00");
await sleep(5000);
console.log(`backup 2: ${await sh("./backup.sh", [])}`);
await sleep(3000);
on = false;
await Promise.all(writers);
// What is not archived yet is what a lost disk would take. Here we look at what was.
compose(process.env, "exec", "-T", "postgres", "psql", "-U", "opencvx", "-Atc", "SELECT pg_switch_wal()");
await sleep(3000);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencvx-restore-"));
try {
  compose(process.env, "cp", "postgres:/backup/.", dir);
  for (const [what, args, upto] of [["everything", [dir], Infinity], ["a moment between the backups", [dir, text], moment]]) {
    compose(second, "down", "-v");
    const t0 = Date.now();
    console.log(`${what}: ${await sh("./restore.sh", args, second)}`);
    compose(second, "up", "-d", "--wait");
    check(`${what}: the restored cluster is up`, await until(async () => { try { return (await call(there, "query", "work:one", {})) === 1; } catch { return false; } }, 60000, 200), `after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    const sql = (text) => compose(second, "exec", "-T", "postgres", "psql", "-U", "opencvx", "-Atc", text);
    // The documents by the table and by its index, and the log.
    const boxes = Object.fromEntries(sql(`SELECT substring(body from '"box":"(${tag}[^"]*)"') AS b, count(*) FROM docs JOIN deployments d ON d.id = docs.dep WHERE d.name = 'restore' AND body LIKE '%${tag}%' GROUP BY 1`).split("\n").filter(Boolean).map((l) => l.split("|")).map(([b, n]) => [b, +n]));
    let whole = true, gap = false, lost = 0, early = 0, total = 0;
    for (const [w, mine] of acked.entries()) {
      const have = Object.keys(boxes).filter((b) => b.startsWith(`${tag}-${w}-`)).map((b) => +b.split("-").at(-1)).sort((a, b) => a - b);
      total += have.length;
      if (have.some((n, i) => n !== i)) gap = true;
      lost += mine.filter(([, done], n) => done < upto && n >= have.length).length;
      early += have.filter((n) => mine[n]?.[0] > upto).length;
    }
    for (const n of Object.values(boxes)) if (n !== ROWS) whole = false;
    check(`${what}: every mutation is there with all its documents or not at all`, whole && total > 0, `${total} of ${acked.reduce((a, m) => a + m.length, 0)} mutations`);
    check(`${what}: nothing is missing before something that is there`, !gap);
    check(`${what}: everything acknowledged by then is there, and nothing that began later`, lost === 0 && early === 0, `${lost} missing, ${early} too many`);
    const probe = `${tag}-0-${acked[0].length >> 2}`;
    check(`${what}: the index agrees`, (await call(there, "query", "work:list", { box: probe })).length === ROWS);
    check(`${what}: the log ends where the clock does`, sql("SELECT count(*) FROM deployments d WHERE last_ts <> (SELECT max(ts) FROM commits c WHERE c.dep = d.id)") === "0");
    await call(there, "mutation", "work:put", { box: "after", body: 1 });
    check(`${what}: and it goes on`, (await call(there, "query", "work:list", { box: "after" })).length === 1);
  }
} finally {
  compose(second, "down", "-v");
  fs.rmSync(dir, { recursive: true, force: true });
  compose(process.env, "exec", "-T", "opencvx-1", "opencvx", "deployment", "delete", "restore");
}
process.exit(wrong ? 1 : 0);

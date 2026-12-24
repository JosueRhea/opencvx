// node deploy/machines/test-restore.mjs MACHINES.json: takes backups of the test cluster of test.mjs while clients write, DESTROYS both of
// its databases, restores them, once to the end and once to a moment, and checks that nothing is missing. Runs where test.mjs runs.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { call, deploy, sleep, until } from "../../cluster-tests/lib/cluster.mjs";

const at = JSON.parse(fs.readFileSync(process.argv[2], "utf8")), run = promisify(execFile), here = import.meta.dirname;
const sh = async (cmd, env = {}) => { const r = await run("sh", ["-c", cmd], { cwd: here, env: { ...process.env, ...env }, maxBuffer: 1e8 }); return (r.stdout + r.stderr).trim(); };
const on = (host, cmd) => sh(`ssh ${host} ${JSON.stringify(cmd).replaceAll("$", "\\$")}`);
const well = async (url) => { try { return (await fetch(url, { signal: AbortSignal.timeout(2000) })).status === 200; } catch { return false; } };
const secs = (t0) => `${((Date.now() - t0) / 1000).toFixed(0)} s`;
let wrong = 0;
const check = (what, ok, more = "") => { console.log(`${ok ? "ok  " : "BAD "} ${what} ${more}`); if (!ok) wrong++; };
const [first, second] = at.databases, copy = "/srv/backup-copy";

const dep = `r${Date.now().toString(36)}`, url = `http://${dep}.${at.domain}`;
fs.appendFileSync("/etc/hosts", `127.0.0.1 ${dep}.${at.domain}\n`);
await deploy(url, await on(at.nodes[0], `docker exec opencvx opencvx deployment create ${dep}`));
let going = true;
const acked = []; // [number, sent, answered]
const writers = Array.from({ length: 6 }, async (_, w) => { for (let n = w; going; n += 6) { const sent = Date.now(); await call(url, "mutation", "work:put", { box: "b", body: n }); acked.push([n, sent, Date.now()]); await sleep(15); } });
await sleep(3000);
let t0 = Date.now();
console.log(`backup: ${await sh(`BASE=1 ./backup.sh ${copy} ${first} ${second}`)}, in ${secs(t0)}`);
await sleep(8000);
// The moment is one of the database's clock, which may differ from ours. What was under way within that is not judged.
let lead, main;
for (const d of at.databases) if (await well(`http://${d}:8008/primary`)) main = d;
{ const a = Date.now(), theirs = +(await on(main, "date +%s%3N")), b = Date.now(); lead = [theirs - b, theirs - a]; }
const moment = Date.now(), text = new Date(moment + lead[0]).toISOString().replace("T", " ").replace("Z", "+00");
await sleep(8000);
going = false;
await Promise.all(writers);
// Without this the last minute could be missing: that is what losing both machines at once costs.
for (const d of at.databases) if (await well(`http://${d}:8008/primary`)) await on(d, "docker exec postgres psql -U postgres -Atc 'SELECT pg_switch_wal()'");
await sleep(3000);
console.log(`copy of the log: ${await sh(`./backup.sh ${copy} ${first} ${second}`)}`);

for (const [what, time] of [["everything", ""], ["a moment", text]]) {
  t0 = Date.now();
  await Promise.all(at.databases.map((d) => on(d, "docker rm -f postgres; rm -rf /srv/data/data /srv/backup/wal/* /srv/backup/base/*")));
  await on(at.nodes[0], `docker exec etcd etcdctl --endpoints http://${at.nodes[0]}:2379 del --prefix /service/opencvx`);
  check(`${what}: with both databases gone no node is well`, await until(async () => !(await Promise.all(at.nodes.map((n) => well(`http://${n}:3210/_opencvx/health`)))).some(Boolean), 20000, 200));
  await sh(`rsync -a --delete ${copy}/ ${first}:/srv/from/`);
  console.log(`     ${(await on(first, `/srv/pg/restore.sh /srv/from ${time && `'${time}'`}`)).split("\n").join("\n     ")}`);
  for (const d of at.databases) await on(d, "docker run -d --name postgres --restart unless-stopped --stop-timeout 60 --network host --shm-size 1g --env-file /etc/patroni.env -v /srv/data:/var/lib/postgresql -v /srv/backup:/backup opencvx-postgres"), await until(() => well(`http://${d}:8008/health`), 60000, 200);
  check(`${what}: there is a primary`, await until(() => well(`http://${first}:8008/primary`), 60000, 200));
  await Promise.all(at.nodes.map((n) => on(n, "docker restart -t 1 opencvx")));
  let have;
  check(`${what}: the cluster serves`, await until(async () => { try { return (have = await call(url, "query", "work:list", { box: "b" })); } catch { return false; } }, 60000, 200), `${secs(t0)} after the loss`);
  const is = new Set(have), upto = time ? moment : Infinity;
  const lost = acked.filter(([n, , end]) => end < upto - (lead[1] - lead[0]) && !is.has(n)), early = acked.filter(([n, sent]) => sent > upto + (lead[1] - lead[0]) && is.has(n));
  check(`${what}: every write that was answered by then is there, once`, !lost.length && is.size === have.length, `${is.size} of ${acked.length}, ${lost.length} missing`);
  if (time) check(`${what}: nothing later is there`, !early.length, `${early.length}`);
  await call(url, "mutation", "work:put", { box: "b", body: -1 });
  check(`${what}: it can be written to, and has a standby again`, await until(() => well(`http://${second}:8008/sync`), 120000, 500), `${secs(t0)} after the loss`);
}
console.log(wrong ? `${wrong} faults` : "all well");
process.exit(wrong ? 1 : 0);

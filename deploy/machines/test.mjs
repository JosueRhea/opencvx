// node deploy/machines/test.mjs MACHINES.json [NAMES]: breaks the machines of a test cluster set up as docs/machines.md says,
// one failure after another, while clients write and read, and checks what they saw and which alerts came. It cuts networks
// and power, so never point it at a cluster that anybody uses. Runs on the machine of the load balancer, as root.
//   { "domain": "opencvx.test", "nodes": ["10.0.0.11", …], "databases": ["10.0.0.21", "10.0.0.22"], "balancer": "10.0.0.2" }
import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { Report } from "../../cluster-tests/lib/report.mjs";
import { deploy, sleep, until } from "../../cluster-tests/lib/cluster.mjs";
import { histories } from "../../cluster-tests/tests/serializable.mjs";

const at = JSON.parse(fs.readFileSync(process.argv[2], "utf8")), asked = process.argv.slice(3), run = promisify(execFile);
const on = async (host, cmd) => (await run("ssh", ["-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=2", host, cmd])).stdout.trim();
const json = async (url) => { try { return await (await fetch(url, { signal: AbortSignal.timeout(2000) })).json(); } catch { return null; } };
const well = async (url) => { try { return (await fetch(url, { signal: AbortSignal.timeout(2000) })).status === 200; } catch { return false; } };
const primary = async () => { for (const d of at.databases) if (await well(`http://${d}:8008/primary`)) return d; };
const standby = async () => { for (const d of at.databases) if (await well(`http://${d}:8008/sync`)) return d; };
const alerts = async () => ((await json("http://127.0.0.1:9090/api/v1/alerts"))?.data.alerts ?? []).filter((a) => a.state === "firing").map((a) => a.labels.alertname).filter((a) => a !== "Alive");
const whole = async () => (await Promise.all(at.nodes.map((n) => well(`http://${n}:3210/_opencvx/health`)))).every(Boolean) && (await primary()) && (await standby()) && !(await alerts()).length;

// Everything to and from `others` is lost for so long. The machine heals itself, because then nobody may reach it.
const cut = (host, others, seconds) => {
  const rules = (how) => others.map((o) => `iptables -t mangle ${how} PREROUTING -s ${o} -j DROP; iptables -t mangle ${how} POSTROUTING -d ${o} -j DROP`).join("; ");
  return on(host, `nohup sh -c '${rules("-I")}; sleep ${seconds}; ${rules("-D")}' >/dev/null 2>&1 </dev/null &`);
};
// As when the plug is pulled and put back: nothing is written to the disk any more.
const power = (host) => on(host, "nohup sh -c 'sleep 0.2; echo b > /proc/sysrq-trigger' >/dev/null 2>&1 </dev/null &");
const [n1, n2, n3] = at.nodes;
const renew = async (n) => { await on(n, "docker stop opencvx && /srv/node.sh opencvx:next"); if (!(await until(() => well(`http://${n}:3210/_opencvx/health`), 60000, 200))) throw new Error(`${n} did not come up`); await sleep(3000); };

// What is done 10 seconds after the clients have begun, which alerts must come, and for how long at most nobody's write may be answered.
const FAILURES = {
  calm: { act: async () => {}, alerts: [], gap: 2 },
  "a node is killed": { act: async () => { await on(n1, "docker kill -s KILL opencvx"); await sleep(25000); await on(n1, "docker start opencvx"); }, alerts: ["NodeDown"], gap: 5 },
  "a node's machine loses power": { act: () => power(n2), alerts: [], gap: 8 },
  "a node freezes": { act: async () => { await on(n3, "docker pause opencvx"); await sleep(25000); await on(n3, "docker unpause opencvx"); }, alerts: ["NodeDown"], gap: 8 },
  "a node is cut off from the load balancer": { act: () => cut(n1, [at.balancer], 30), alerts: ["NodeDown"], gap: 8 },
  "a node is cut off from the database": { act: () => cut(n2, at.databases, 40), alerts: ["NodeWithoutDatabase"], gap: 8 },
  "packets are lost everywhere": { act: async () => { for (const h of [...at.nodes, ...at.databases]) await on(h, `nohup sh -c 'd=$(ip -4 route get ${at.balancer} | sed -n "s/.* dev \\([^ ]*\\).*/\\1/p"); tc qdisc add dev $d root netem loss 5% delay 10ms 5ms; sleep 35; tc qdisc del dev $d root' >/dev/null 2>&1 </dev/null &`); }, alerts: [], gap: 8 },
  "the standby loses power": { act: async () => power(await standby()), alerts: [], gap: 15 },
  "the standby stays away": { act: async () => { const s = await standby(); await on(s, "docker kill -s KILL postgres"); await sleep(50000); await on(s, "docker start postgres"); }, alerts: ["PostgresMachineDown", "NoStandby"], gap: 15 },
  "the primary moves on purpose": { act: async () => on(await primary(), "docker exec postgres patronictl -c /etc/patroni/patroni.yml switchover opencvx --force"), alerts: [], gap: 15 },
  "the primary's machine loses power": { act: async () => power(await primary()), alerts: ["NoPrimary"], gap: 45 },
  "the primary is cut off from everything": { act: async () => { const p = await primary(); await cut(p, [...at.nodes, ...at.databases.filter((d) => d !== p), at.balancer], 60); }, alerts: ["NoPrimary", "PostgresMachineDown"], gap: 45 },
  "the primary's disk is full": { act: async () => { const p = await primary(); await on(p, "fallocate -l $(df --output=avail -B1 /srv | tail -1) /srv/full"); await sleep(40000); await on(p, "rm /srv/full"); }, alerts: ["DiskFillsUp"], gap: 45 },
  "all nodes are renewed": { act: async () => { for (const n of at.nodes) await renew(n); }, alerts: [], gap: 3 },
};
for (const a of asked) if (!FAILURES[a]) { console.error(`no failure "${a}"; there are:\n${Object.keys(FAILURES).join("\n")}`); process.exit(2); }

let wrong = 0;
process.on("unhandledRejection", (e) => { console.log(`BAD  no stray failure: ${e?.stack ?? e}`); wrong++; });
for (const name of asked.length ? asked : Object.keys(FAILURES)) {
  const f = FAILURES[name], t = new Report(name), dep = `t${Date.now().toString(36)}`;
  if (!(await until(whole, 120000, 1000))) { t.check("the cluster is whole before", false, `alerts: ${await alerts()}`); wrong++; continue; }
  fs.appendFileSync("/etc/hosts", `127.0.0.1 ${dep}.${at.domain}\n`);
  const url = `http://${dep}.${at.domain}`;
  await deploy(url, await on(n3, `docker exec opencvx opencvx deployment create ${dep}`));
  const answers = [], fired = new Map();
  let began, failed;
  try {
    await histories(t, { url }, { seconds: 75, answered: () => answers.push(Date.now()), storm: () => {
      let going = true;
      const act = sleep(10000).then(() => { began = Date.now(); return f.act(); }).catch((e) => (failed = e));
      const watch = (async () => { for (; going; await sleep(1000)) for (const a of await alerts()) if (began && !fired.has(a)) fired.set(a, Math.round((Date.now() - began) / 1000)); })();
      return { async stop() { await act; going = false; await watch; return name; } };
    } });
  } catch (e) { failed = e; }
  t.check("the failure happened and the clients went on", !failed, failed ? String(failed.stack).slice(0, 600) : "");
  let gap = 0, when = 0;
  answers.forEach((x, i) => { if (i && x - answers[i - 1] > gap) gap = x - answers[i - 1], when = answers[i - 1]; });
  t.check(`somebody's write is answered at least every ${f.gap} s`, gap <= f.gap * 1000, `the longest gap was ${(gap / 1000).toFixed(1)} s, ${((when - began) / 1000).toFixed(1)} s after the failure`);
  t.check(`these alerts came: ${f.alerts.join(", ") || "none needed"}`, f.alerts.every((a) => fired.has(a)), [...fired].map(([a, s]) => `${a} after ${s} s`).join(", "));
  t.check("the cluster heals by itself", await until(whole, 120000, 1000), `${began ? Math.round((Date.now() - began) / 1000) : "?"} s after the failure; ${await alerts()}`);
  wrong += t.wrong ? 1 : 0;
}
console.log(wrong ? `${wrong} failures were not survived as they should` : "all survived");
process.exit(wrong ? 1 : 0);

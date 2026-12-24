// node deploy/test-install.mjs DIRECTORY [debian|ubuntu] [PART]: installs the release in DIRECTORY (deploy/Dockerfile, target
// `release`) as docs/install.md says, on a new machine: a privileged container with systemd. Then, as PART or one after the other:
//   watch    what actions may not reach, the monitoring, and a node that hangs
//   upgrade  to a good version and to a broken one, under load
//   restore  a backup elsewhere and back again, crashes, and a restart
// Removes the machine afterwards. Parts can run at the same time.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepare, walls } from "./walls.mjs";
const { call, sleep, until } = await import("../cluster-tests/lib/cluster.mjs");

const [from, system = "debian", part = ""] = process.argv.slice(2), here = import.meta.dirname, parts = ["", "watch", "upgrade", "restore"];
if (!parts.includes(part)) throw new Error(`no part is called ${part}`);
const does = (p) => part === "" || part === p;
const machine = `opencvx-test-install-${system}${part && "-"}${part}`, store = `${machine}-store`, port = { debian: 8190, ubuntu: 8195 }[system] + parts.indexOf(part), url = `http://one.localhost:${port}`;
const archive = fs.readdirSync(from).find((f) => f.endsWith(`-${process.arch === "arm64" ? "arm64" : "amd64"}.tar.gz`)), [, first, arch] = /^opencvx-(.*)-linux-(\w+)\.tar\.gz$/.exec(archive);
// Of the same length, because they are written into the program.
const good = first.replace(/\d$/, (d) => (+d + 1) % 10), bad = first.replace(/\d$/, (d) => (+d + 2) % 10);
const docker = (args, input) => execFileSync("docker", args, { input, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 1e9 }).toString().trim();
const sh = (text) => docker(["exec", "-i", machine, "bash", "-eu"], text);
// Both outputs and the exit code, without waiting for it here.
const later = (text) => new Promise((ok) => { const p = spawn("docker", ["exec", "-i", machine, "bash", "-eu"]); let said = ""; for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (said += d)); p.on("close", (code) => ok([code, said.trim()])); p.stdin.end(text); });
let wrong = 0;
const t0 = Date.now();
const check = (what, ok, more = "") => { console.log(`${ok ? "ok  " : "BAD "} ${system} ${((Date.now() - t0) / 1000).toFixed(0).padStart(3)} s  ${what} ${ok ? "" : JSON.stringify(more)}`); if (!ok) wrong++; };
const answers = () => until(async () => { try { return (await call(url, "query", "plain:two", {}, { ms: 3000 })) === 2; } catch { return false; } }, 90000, 200);
const release = "OPENCVX_RELEASES=file:///srv/releases";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "install-"));
fs.writeFileSync(path.join(base, "Dockerfile"), `FROM ${{ debian: "debian:trixie-slim", ubuntu: "ubuntu:24.04" }[system]}
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates curl dbus iproute2 procps systemd systemd-sysv >/dev/null
RUN systemctl mask systemd-udevd systemd-logind getty.target console-getty
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
`);
try {
  docker(["build", "-q", "-t", machine, base]);
  docker(["run", "-d", "--name", machine, "--privileged", "--cgroupns=private", "--tmpfs", "/run", "-p", `127.0.0.1:${port}:80`, machine]);
  if (does("restore")) docker(["run", "-d", "--name", store, "chrislusf/seaweedfs:4.03", "server", "-s3", "-dir=/data"]);
  sh(`mkdir -p /srv/releases/download/v${first}`);
  docker(["cp", path.join(from, archive), `${machine}:/srv/releases/download/v${first}/`]);
  docker(["cp", path.join(here, "install.sh"), `${machine}:/srv/releases/install.sh`]);
  await until(() => { try { return sh("systemctl is-system-running || true") !== "starting"; } catch { return false; } }, 30000, 200);
  sh(`cd /srv/releases/download/v${first} && sha256sum *.gz >SHA256SUMS`);
  // Goes on while the first one is installed.
  const others = !does("upgrade") ? null : later(`make() { mkdir -p /srv/releases/download/v$1 && cd /srv/releases/download/v$1 && tar -xzf ../v${first}/${archive} && mv opencvx-${first} opencvx-$1 && sed -i 's/${first.replaceAll(".", "\\.")}/'$1/g opencvx-$1/bin/opencvx; }
    pack() { cd /srv/releases/download/v$1 && tar -c opencvx-$1 | gzip -1 >opencvx-$1-linux-${arch}.tar.gz && sha256sum *.gz >SHA256SUMS && rm -rf opencvx-$1; }
    make ${good}; pack ${good}; make ${bad}; printf '#!/bin/sh\\n[ "$1" = version ] && echo ${bad} || { echo broken; exit 1; }\\n' >opencvx-${bad}/bin/opencvx; pack ${bad}`);

  if (does("watch")) {
    const refused = await later(`${release} OPENCVX_VERSION=${first} sh /srv/releases/install.sh`);
    check("without a domain it says what is missing", refused[0] === 1 && /say the domain/.test(refused[1]), refused);
    const damaged = await later(`d=/tmp/r/download/v${good}; mkdir -p $d; cd $d; cp /srv/releases/download/v${first}/${archive} opencvx-${good}-linux-${arch}.tar.gz; sha256sum *.gz >SHA256SUMS; echo x >>opencvx-${good}-linux-${arch}.tar.gz
      OPENCVX_RELEASES=file:///tmp/r OPENCVX_VERSION=${good} sh /srv/releases/install.sh localhost && exit 0; ls -A /opt/opencvx; rm -r /tmp/r; exit 1`);
    check("a damaged download is refused", damaged[0] === 1 && /wrong checksum/.test(damaged[1]) && !damaged[1].split("\n").includes(good), damaged);
  }
  const [code, said] = await later(`${release} OPENCVX_VERSION=${first} sh /srv/releases/install.sh localhost ada@example.com`);
  check("it installs", code === 0 && /\nhttp:\/\/localhost\/welcome\/\S+$/.test(said), said);
  if (code !== 0) throw new Error("not installed");
  const page = await fetch(said.split("\n").at(-1).replace("localhost", `localhost:${port}`));
  const html = await page.text(), script = /src="(\/assets\/[^"]+)"/.exec(html)?.[1];
  const code2 = await fetch(`http://localhost:${port}${script}`);
  check("the link leads to the dashboard, packed", page.status === 200 && code2.status === 200 && code2.headers.get("content-encoding") === "gzip", [page.status, html.slice(0, 200), code2.status]);
  const [, password, dbPort] = /opencvx:(\w+)@127\.0\.0\.1:(\d+)/.exec(sh("cat /etc/opencvx/env"));
  check("only root can read the settings", sh("stat -c %a%U /etc/opencvx/env") === "600root");
  check("systemd understands every line, and limits the memory", sh("systemd-analyze verify /etc/systemd/system/opencvx* 2>&1 | grep opencvx || true") === "" && +sh("systemctl show -P MemoryMax opencvx@1") < 0.4 * 1024 * +sh("awk '/^MemTotal/ { print $2 }' /proc/meminfo"), sh("systemd-analyze verify /etc/systemd/system/opencvx* 2>&1; systemctl show -P MemoryMax opencvx@1"));
  let got;
  const meanwhile = async () => {
    // Without DNS here, the last step is done by hand.
    sh(`runuser -u postgres -- psql -qd opencvx -c "INSERT INTO domains SELECT id, 'api.friend.test', false, 0, 1 FROM deployments"`);
    const other = (host) => sh(`curl -s -o /dev/null -w '%{http_code}' -H 'Host: ${host}' http://127.0.0.1/instance_name`);
    check("a domain of somebody's own leads to the deployment", await until(() => other("api.friend.test") === "200", 5000, 200) && other("stranger.test") === "404", other("stranger.test"));

    // Whoever gets the alerts: it writes down what arrives.
    sh(`mkdir -p /srv/phone && cat >/srv/phone/phone.mjs <<'JS'
import fs from "node:fs";
import http from "node:http";
http.createServer((q, r) => { let body = ""; q.on("data", (d) => (body += d)); q.on("end", () => { fs.appendFileSync("/srv/phone/got", JSON.stringify({ url: decodeURIComponent(q.url), title: q.headers["x-title"], body }) + "\\n"); r.end("{}"); }); }).listen(9999);
JS
      systemd-run -q --unit phone /opt/opencvx/current/bin/node /srv/phone/phone.mjs`);
    got = () => sh("cat /srv/phone/got 2>/dev/null || true").split("\n").filter(Boolean).map((x) => JSON.parse(x));
    const watched = await later("sh /opt/opencvx/current/share/monitor.sh http://127.0.0.1:9999/topic http://127.0.0.1:9999/beat");
    check("the monitoring starts, and says so", watched[0] === 0 && got().some((x) => x.title === "opencvx is being watched"), [watched, got()]);
    check("it listens for nobody else", sh("ss -Hltn | awk '{ print $4 }' | grep -E ':(9090|9093|9100|9187)$' | sort | tr '\\n' ' '") === "127.0.0.1:9090 127.0.0.1:9093 127.0.0.1:9100 127.0.0.1:9187", sh("ss -Hltnp"));
    // The same way for an alert, but nobody waits for intervals that are meant for people.
    // What tells about the machine asks systemd, which can take longer than a second on a busy one: that stays as it is.
    // Nor for the minute after which Prometheus repeats what it could not deliver in its first seconds.
    sh(`cd /etc/opencvx/monitoring && sed -i 's/_interval: 5s/_interval: 1s/g; s/job_name: machine,/& scrape_interval: 5s,/' prometheus.yml && sed -i 's/group_wait: 10s/group_wait: 1s/; s/group_interval: 1m/group_interval: 2s/' alertmanager.yml && sed -i 's/--web/--rules.alert.resend-delay=2s --web/' prometheus.env
      [ "$(cat prometheus.yml alertmanager.yml | grep -oE 'interval: 1s|group_wait: 1s|group_interval: 2s' | wc -l)" = 4 ]
      systemctl restart prometheus-alertmanager prometheus`);
    sh("systemctl start opencvx-backup opencvx-alive");
    check("the outside gets its sign of life, and the message that waits is put off", await until(() => got().some((x) => x.url === "/beat") && got().some((x) => x.title === "The server is silent"), 15000, 500), got().map((x) => [x.url.slice(0, 20), x.title]));
    const rules = () => JSON.parse(sh("curl -s http://127.0.0.1:9090/api/v1/targets")).data.activeTargets.filter((x) => x.health !== "up");
    // Not how full the disk is: here it is a layer of a container, which the exporter leaves out.
    const value = (q) => JSON.parse(sh(`curl -s --data-urlencode 'query=${q}' http://127.0.0.1:9090/api/v1/query`)).data.result.length;
    const known = ["opencvx_memory_bytes / opencvx_memory_limit_bytes", "pg_stat_archiver_failed_count", "pg_up == 1", "node_memory_MemAvailable_bytes", "opencvx_backup_finished_seconds"];
    check("everything is measured", await until(() => rules().length === 0 && known.every((q) => value(q) > 0), 60000, 500), [rules(), known.map((q) => [q, value(q)]), sh("curl -s -m 20 http://127.0.0.1:9100/metrics | grep ^node_scrape_collector_duration | sort -gr -k2 | head -4 || true")]);
  };
  const key = sh("opencvx deployment create one");
  if (does("watch")) {
    await walls({ url, key, check, closed: [`127.0.0.1/${dbPort}`, "127.0.0.1/80", "169.254.169.254/80"], hidden: ["/etc/opencvx/env", "/etc/machine-id", "/srv/releases/install.sh"], secrets: [password, "127.0.0.1:" + dbPort], strays: () => +sh("pgrep -fc 's[l]eep 98765' || true"), meanwhile });

    // One node that hangs shows it all: it is told, it is restarted, and it is told that this is over. Nodes that have just
    // started get a minute before anybody calls them hung.
    await sleep(Math.max(0, 62000 - 1000 * +sh("echo $(($(awk '{ print int($1) }' /proc/uptime) - $(systemctl show -P ActiveEnterTimestampMonotonic opencvx@2) / 1000000))")));
    const about = (x, status) => x.url.startsWith("/topic?template=yes") && x.body.includes('"NodeDown"') && x.body.includes(`"status":"${status}"`);
    const frozen = sh("systemctl show -P MainPID opencvx@2");
    sh(`kill -STOP ${frozen}; systemctl start opencvx-heal`);
    check("a node that hangs is restarted", sh("systemctl show -P MainPID opencvx@2") !== frozen);
    check("a node that is down is told", await until(() => got().find((x) => about(x, "firing") && x.body.includes("opencvx@2")), 60000, 500), [got(), sh("curl -s http://127.0.0.1:9090/api/v1/alerts; journalctl -u prometheus-alertmanager -o cat --no-pager | tail -5")]);
    check("so is that it is over", await until(() => got().find((x) => about(x, "resolved")), 60000, 500), got());

  } else await prepare(url, key);

  const analytics = async (method, where, body) => { const r = await fetch(`${url}/api/v1/analytics${where}`, { method, headers: { authorization: `Convex ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  const counts = () => analytics("POST", "/query", { sql: "SELECT 40 + 2 AS n" });
  await analytics("PUT", "", { enabled: true });
  const engines = () => sh("pgrep -f lib/opencvx-analytics || true").split("\n").filter(Boolean);
  const both = await until(async () => { const r = await counts(); return r.rows?.[0][0] === 42 && engines().length === 2 && r; }, 20000, 200);
  check("both nodes answer SQL", both, [await counts(), sh("journalctl -u 'opencvx@*' -n 5 -o cat --no-pager")]);
  const states = engines().map((p) => sh(`cat /proc/${p}/status`));
  check("each in a process that may do nothing else", states.length === 2 && states.every((s) => /^Uid:\t23\d{8}\t/m.test(s) && /^Seccomp:\t2$/m.test(s) && /^CapEff:\t0+$/m.test(s)), states);
  const copies = () => sh("cd /var/cache/opencvx/analytics && stat -c '%n %W' */*/data/copy.db");
  const had = copies();

  if (does("upgrade")) {
    const made = await others;
    if (made[0] !== 0) throw new Error(made[1]);
    let on = true, asked = 0;
    const failed = [];
    const clients = Array.from({ length: 4 }, async () => { while (on) { asked++; try { await call(url, "query", "plain:two", {}, { ms: 20000 }); } catch (e) { failed.push(e.message); } await sleep(25); } });
    const up = await later(`${release} opencvx upgrade ${good}`);
    check("opencvx upgrade", up[0] === 0 && sh("opencvx version") === good && sh("ps -o args= -C opencvx | wc -l") === "2", up);
    const broken = await later(`${release} opencvx upgrade ${bad}`);
    check("a version that does not start is taken back", broken[0] === 1 && /Going back/.test(broken[1]) && sh("opencvx version") === good, broken);
    const back = await later(`${release} opencvx upgrade ${first}`);
    check("and so is a good one, by hand", back[0] === 0 && sh("opencvx version") === first, back);
    on = false;
    await Promise.all(clients);
    check("the copies for analytics are still there", (await until(async () => (await counts()).rows, 20000, 200)) && copies() === had, [had, copies()]);
    check(`nobody noticed (${asked} queries)`, asked > 100 && failed.length === 0, [failed.length, failed.slice(0, 3)]);

  }

  if (does("restore")) {
    // A store elsewhere. What comes back from it is all that a new server would have.
    const away = `http://${docker(["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", store])}:8333`;
    await until(() => { try { return sh(`curl -s -m 2 -o /dev/null -w '%{http_code}' -X PUT ${away}/backups`) === "200"; } catch { return false; } }, 60000, 500);
    sh("systemctl start opencvx-backup && runuser -u postgres -- psql -qAtc 'SELECT pg_switch_wal()' && sleep 2");
    check("the log is packed", sh("ls /var/backups/opencvx/wal | grep -vE '[.]gz$' | wc -l") === "0" && +sh("du -sm /var/backups/opencvx/wal | cut -f1") < 16 * +sh("ls /var/backups/opencvx/wal | wc -l"), sh("ls -la /var/backups/opencvx/wal; runuser -u postgres -- psql -xc 'SELECT * FROM pg_stat_archiver'"));
    const sent = await later(`OFFSITE_KEY=any OFFSITE_SECRET=any sh /opt/opencvx/current/share/offsite.sh ${away} backups`);
    check("the backups are copied elsewhere, and again by themselves", sent[0] === 0 && sh("systemctl is-active opencvx-offsite.timer") === "active" && sh("stat -c %a%U /etc/opencvx/offsite.env") === "600root" && /^opencvx_offsite_finished_seconds \d+$/.test(sh("cat /var/backups/opencvx/metrics/offsite.prom")), sent);
    const fetched = await later(`rm -rf /srv/copy; OFFSITE_KEY=any OFFSITE_SECRET=any sh /opt/opencvx/current/share/offsite.sh ${away} backups get /srv/copy; diff -r -x metrics -x 'server-*' /var/backups/opencvx /srv/copy`);
    check("and come back as they were", fetched[0] === 0, fetched);
    const mixed = await later(`cp /etc/machine-id /srv/id; cp /etc/opencvx/offsite.env /srv/env; umount /etc/machine-id 2>/dev/null; echo 0123456789abcdef0123456789abcdef >/etc/machine-id; OFFSITE_KEY=any OFFSITE_SECRET=any sh /opt/opencvx/current/share/offsite.sh ${away} backups; code=$?; cat /srv/id >/etc/machine-id; cmp /srv/env /etc/opencvx/offsite.env; exit $code`.replace(/^/, "set +e; "));
    check("another server may not mix its own into them", mixed[0] === 1 && /something else in it/.test(mixed[1]), mixed);
    sh("opencvx deployment create later");
    const restored = await later(`sh /opt/opencvx/current/share/restore.sh /srv/copy`);
    check("a backup comes back", restored[0] === 0 && (await answers()) && sh("opencvx deployment list") === "one", restored);

    sh("systemctl kill -s KILL opencvx@1 opencvx@2 opencvx-caddy postgresql@18-opencvx");
    check("everything that is killed starts again", await answers());
    // It answers before systemd has seen that it runs, and stopping it in that moment is a failed start.
    sh("until systemctl is-active -q postgresql@18-opencvx; do sleep 0.2; done; pg_ctlcluster 18 opencvx stop && sleep 3");
    check("Postgres stopped by hand stays stopped", sh("systemctl is-active postgresql@18-opencvx || true") !== "active");
    sh("systemctl start postgresql@18-opencvx");
    // Everything in it has to stop first. Docker would kill it after ten seconds, which a busy machine needs.
    docker(["restart", "-t", "90", machine]);
    check("after a restart of the machine it is back", await answers());
  }
  const journal = sh("journalctl -u 'opencvx@*' -u opencvx-caddy -u opencvx-heal -o cat --no-pager | grep -iE 'only a guard|turned off|no directory|panic|denied' || true");
  check("nothing complains", journal === "", journal.slice(0, 500));
} catch (e) {
  check("the test itself", false, (e.stderr?.toString() ?? "") + e.stack);
  try { console.log(sh("systemctl --failed --no-pager; journalctl -n 40 --no-pager -o cat")); } catch {}
} finally {
  if (!process.env.KEEP) docker(["rm", "-fv", machine, ...(does("restore") ? [store] : [])]);
  fs.rmSync(base, { recursive: true, force: true });
}
process.exit(wrong ? 1 : 0);

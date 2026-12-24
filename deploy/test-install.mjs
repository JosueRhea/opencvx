// node deploy/test-install.mjs DIRECTORY [debian|ubuntu]: installs the release in DIRECTORY (deploy/Dockerfile, target `release`) as
// docs/install.md says, on a new machine: a privileged container with systemd. Then it upgrades it under load, to a
// good version and to a broken one, lets it hang, crash and restart, and restores a backup. Removes the machine afterwards.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { walls } from "./walls.mjs";
const { call, sleep, until } = await import("../cluster-tests/lib/cluster.mjs");

const [from, system = "debian"] = process.argv.slice(2), here = import.meta.dirname;
const machine = `opencvx-test-install-${system}`, port = { debian: 8191, ubuntu: 8192 }[system], url = `http://one.localhost:${port}`;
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
  sh(`mkdir -p /srv/releases/download/v${first}`);
  docker(["cp", path.join(from, archive), `${machine}:/srv/releases/download/v${first}/`]);
  docker(["cp", path.join(here, "install.sh"), `${machine}:/srv/releases/install.sh`]);
  await until(() => { try { return sh("systemctl is-system-running || true") !== "starting"; } catch { return false; } }, 30000, 200);
  sh(`cd /srv/releases/download/v${first} && sha256sum *.gz >SHA256SUMS
    make() { mkdir -p /srv/releases/download/v$1 && cd /srv/releases/download/v$1 && tar -xzf ../v${first}/${archive} && mv opencvx-${first} opencvx-$1 && sed -i 's/${first.replaceAll(".", "\\.")}/'$1/g opencvx-$1/bin/opencvx; }
    pack() { cd /srv/releases/download/v$1 && tar -c opencvx-$1 | gzip -1 >opencvx-$1-linux-${arch}.tar.gz && sha256sum *.gz >SHA256SUMS && rm -rf opencvx-$1; }
    (make ${good}; pack ${good}) & (make ${bad}; printf '#!/bin/sh\\n[ "$1" = version ] && echo ${bad} || { echo broken; exit 1; }\\n' >opencvx-${bad}/bin/opencvx; pack ${bad}) & wait`);

  const refused = await later(`${release} OPENCVX_VERSION=${first} sh /srv/releases/install.sh`);
  check("without a domain it says what is missing", refused[0] === 1 && /say the domain/.test(refused[1]), refused);
  const damaged = await later(`cp -r /srv/releases /tmp/r; echo x >>/tmp/r/download/v${good}/opencvx-${good}-linux-${arch}.tar.gz
    OPENCVX_RELEASES=file:///tmp/r OPENCVX_VERSION=${good} sh /srv/releases/install.sh localhost && exit 0; ls -A /opt/opencvx; rm -r /tmp/r; exit 1`);
  check("a damaged download is refused", damaged[0] === 1 && /wrong checksum/.test(damaged[1]) && !damaged[1].split("\n").includes(good), damaged);
  const [code, said] = await later(`${release} OPENCVX_VERSION=${first} sh /srv/releases/install.sh localhost ada@example.com`);
  check("it installs", code === 0 && /\nhttp:\/\/localhost\/welcome\/\S+$/.test(said), said);
  if (code !== 0) throw new Error("not installed");
  const page = await fetch(said.split("\n").at(-1).replace("localhost", `localhost:${port}`));
  check("the link leads to a page", page.status === 200, page.status);
  const [, password, dbPort] = /opencvx:(\w+)@127\.0\.0\.1:(\d+)/.exec(sh("cat /etc/opencvx/env"));
  check("only root can read the settings", sh("stat -c %a%U /etc/opencvx/env") === "600root");
  check("systemd understands every line, and limits the memory", sh("systemd-analyze verify /etc/systemd/system/opencvx* 2>&1 | grep opencvx || true") === "" && +sh("systemctl show -P MemoryMax opencvx@1") < 0.4 * 1024 * +sh("awk '/^MemTotal/ { print $2 }' /proc/meminfo"), sh("systemd-analyze verify /etc/systemd/system/opencvx* 2>&1; systemctl show -P MemoryMax opencvx@1"));
  await walls({ url, key: sh("opencvx deployment create one"), check, closed: [`127.0.0.1/${dbPort}`, "127.0.0.1/80", "169.254.169.254/80"], hidden: ["/etc/opencvx/env", "/etc/machine-id", "/srv/releases/install.sh"], secrets: [password, "127.0.0.1:" + dbPort], strays: () => +sh("pgrep -fc 's[l]eep 98765' || true") });

  // Without DNS here, the last step is done by hand.
  sh(`runuser -u postgres -- psql -qd opencvx -c "INSERT INTO domains SELECT id, 'api.friend.test', false, 0, 1 FROM deployments"`);
  const other = (host) => sh(`curl -s -o /dev/null -w '%{http_code}' -H 'Host: ${host}' http://127.0.0.1/instance_name`);
  check("a domain of somebody's own leads to the deployment", await until(() => other("api.friend.test") === "200", 5000, 200) && other("stranger.test") === "404", other("stranger.test"));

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
  check(`nobody noticed (${asked} queries)`, asked > 100 && failed.length === 0, [failed.length, failed.slice(0, 3)]);

  sh("systemctl start opencvx-backup && rm -rf /srv/copy && runuser -u postgres -- psql -qAtc 'SELECT pg_switch_wal()' && sleep 2 && cp -r /var/backups/opencvx /srv/copy");
  sh("opencvx deployment create later");
  const restored = await later(`sh /opt/opencvx/current/share/restore.sh /srv/copy`);
  check("a backup comes back", restored[0] === 0 && (await answers()) && sh("opencvx deployment list") === "one", restored);

  sh("systemctl kill -s KILL opencvx@1 opencvx@2 opencvx-caddy postgresql@18-opencvx");
  check("everything that is killed starts again", await answers());
  // It answers before systemd has seen that it runs, and stopping it in that moment is a failed start.
  sh("until systemctl is-active -q postgresql@18-opencvx; do sleep 0.2; done; pg_ctlcluster 18 opencvx stop && sleep 3");
  check("Postgres stopped by hand stays stopped", sh("systemctl is-active postgresql@18-opencvx || true") !== "active");
  sh("systemctl start postgresql@18-opencvx");
  // Nodes that have just started get a minute before anybody calls them hung.
  await sleep(Math.max(0, 62000 - 1000 * +sh("echo $(($(awk '{ print int($1) }' /proc/uptime) - $(systemctl show -P ActiveEnterTimestampMonotonic opencvx@1) / 1000000))")));
  const frozen = sh("systemctl show -P MainPID opencvx@1");
  sh(`kill -STOP ${frozen}; systemctl start opencvx-heal`);
  check("a node that hangs is restarted", sh("systemctl show -P MainPID opencvx@1") !== frozen);
  docker(["restart", machine]);
  check("after a restart of the machine it is back", await answers());
  const journal = sh("journalctl -u 'opencvx@*' -u opencvx-caddy -u opencvx-heal -o cat --no-pager | grep -iE 'only a guard|turned off|no directory|panic|denied' || true");
  check("nothing complains", journal === "", journal.slice(0, 500));
} catch (e) {
  check("the test itself", false, (e.stderr?.toString() ?? "") + e.stack);
  try { console.log(sh("systemctl --failed --no-pager; journalctl -n 40 --no-pager -o cat")); } catch {}
} finally {
  if (!process.env.KEEP) docker(["rm", "-fv", machine]);
  fs.rmSync(base, { recursive: true, force: true });
}
process.exit(wrong ? 1 : 0);

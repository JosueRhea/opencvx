# Monitoring

Prometheus asks the nodes, Postgres and the machine every five seconds, Alertmanager sends what is wrong to your phone, and something outside notices when
the whole machine is gone. This page is for one machine; [machines.md](machines.md#metrics) has what differs with several, and what the numbers of a node mean.

## Set it up

**Installed without Docker** ([install.md](install.md)): choose a topic as in step 1 below, and then

```sh
sudo sh /opt/opencvx/current/share/monitor.sh https://ntfy.sh/TOPIC
```

It installs Prometheus, Alertmanager and two exporters from your distribution, for this machine only, and does steps 2 to 4. With the Worker of step 5 its address `HEARTBEAT_URL` is
the second argument. `systemctl stop opencvx@2` tries it. Below, `docker compose logs opencvx-1` is `journalctl -u opencvx@1` for you.

**With `compose.yaml`:**

1. **A place for messages.** Install [ntfy](https://ntfy.sh) on your phone and subscribe to a topic with a long random name, `opencvx-$(openssl rand -hex 12)`. Whoever
   knows the name can read the messages; they have names of machines and of rules, never data. An ntfy of your own works the same.
2. **In `.env`:** `ALERT_URL=https://ntfy.sh/TOPIC` and `HEARTBEAT_URL`, from step 4. Then
   ```sh
   docker compose --profile monitoring up -d
   ```
3. **Backups each day**, because a missing one is an alert: `deploy/backup.sh` in cron, and a copy elsewhere ([backup.md](backup.md)).
4. **When the machine itself dies** nobody on it can say so. `*/10 * * * * /srv/opencvx/deploy/alive.sh` puts off a message that waits at ntfy; without it the message
   arrives after 25 minutes. It needs `HEALTH_URL=https://NAME/_opencvx/health` in `.env`.
5. **Sooner, within two minutes,** with a Cloudflare Worker, in `deploy/monitoring/outside`. It needs the token of a (free) ntfy account: ntfy.sh limits
   anonymous messages by address, and refused those of our Worker because others had used its address up.
   ```sh
   wrangler deploy
   wrangler secret put HEALTH_URL     # https://NAME/_opencvx/health
   wrangler secret put ALERT_URL      # the same topic
   wrangler secret put ALERT_TOKEN    # of the ntfy account
   wrangler secret put SECRET         # openssl rand -hex 24
   ```
   `HEARTBEAT_URL` is `https://opencvx-watch.ACCOUNT.workers.dev/beat/SECRET`. Each minute it asks for `HEALTH_URL` through your domain, your certificate and Caddy, three
   times before it believes that nobody answers. It also misses the sign of life that Alertmanager gives every five minutes, after 16.
6. **Try it:** `docker compose stop opencvx-2` must reach the phone within half a minute, `docker compose stop caddy` within 25, or two with the Worker. Then start both again.

Prometheus itself is at `localhost:9090` of the server: `ssh -L 9090:localhost:9090 SERVER`.

## What it says

| Alert | When | What to do |
|---|---|---|
| **AllNodesDown** | no node answers for 5 s | `docker compose ps`, `docker compose logs opencvx-1` |
| **DatabaseDown**, NodeWithoutDatabase | Postgres does not answer for 10 s | `docker compose logs postgres`; the disk |
| NodeDown | one node does not answer for 10 s | nobody is hurt while the other one serves |
| NodeRestarts | a node started twice within 15 minutes, beyond the first time | its log, `dmesg` |
| NodeMemory, MachineMemory | over 80 % of `OPENCVX_MEMORY` in use, or under 10 % of the machine's free, for a minute | [capacity.md](capacity.md#memory) |
| WorkWaits | functions wait over 2 s for a thread, for 30 s | more `OPENCVX_WORKERS`, or a slow function |
| ManyFailures | over 5 % of the runs of a kind fail, for 5 minutes | mostly the app; the dashboard has its log |
| DiskFillsUp | under 20 % is free | large files, old backups |
| ArchivingFails | Postgres cannot put its log into the backup | the backup's disk and rights |
| BackupTooOld, NoBackup | none in 26 hours | cron, `deploy/backup.sh` by hand |
| MonitoringBlind | something is not measured for 2 minutes | `docker compose --profile monitoring ps` |
| *The server cannot be reached from outside* | three tries failed | the machine, DNS, the certificate, Caddy |

The bold ones ring at night. A message repeats every four hours, and another one says when it is over. Rules are in `deploy/monitoring/alerts.yaml`, and
`alerts-test.yaml` next to it checks when each of them comes and that it does not come early.

## What was tried

On 23 December 2026, on a laptop with `compose.yaml`, an ntfy of our own and the Worker in Cloudflare's local runtime. Each of these was caused for real and its message
read: WorkWaits, ManyFailures, MonitoringBlind, ArchivingFails, NodeMemory, NodeRestarts, NodeDown (28 s), AllNodesDown (23 s), a frozen database (28 s), and from
outside both a server that is away and a monitoring that is silent. DiskFillsUp was caused earlier on [rented servers](machines.md#what-was-tried).

The same evening on a server at Hetzner (4 ARM cores, 8 GB) with ntfy.sh: NodeDown, NodeRestarts, AllNodesDown and DatabaseDown arrived there.

**Only checked with made-up numbers:** MachineMemory, BackupTooOld, NoBackup. **Not tried yet:** the Worker with a token.

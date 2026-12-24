# Several machines, and who tells you when one fails

A cluster that goes on when any single machine dies, as it was tested on 24 December 2026. The files are in `deploy/machines`.

| Machines | What runs there |
|---|---|
| 3 for nodes | opencvx, HAProxy as its address of the database, etcd |
| 2 for Postgres | Postgres 18 with Patroni; one is primary, the other has every commit on its disk too |
| 1 for clients | Caddy, Prometheus, Alertmanager. **It is a single point of failure:** use the load balancer of your provider, or two behind one address |

All of it speaks over a private network without encryption. From outside only Caddy may be reached. These ports must be closed for everybody else:
3210, 3211 (opencvx), 2379, 2380 (etcd), 5432, 8008 (Postgres, Patroni), 9100, 9187 (metrics).

## Setting it up

1. **etcd** on the three machines for nodes ([its own guide](https://etcd.io/docs/v3.6/op-guide/clustering/)). It decides who is primary, so there must be three.
2. **Postgres** on both machines. `/etc/patroni.env` has mode 600 and belongs to root:
   ```
   PATRONI_NAME=pg1
   PATRONI_ETCD3_HOSTS=10.0.0.11:2379,10.0.0.12:2379,10.0.0.13:2379
   PATRONI_RESTAPI_LISTEN=10.0.0.21:8008
   PATRONI_RESTAPI_CONNECT_ADDRESS=10.0.0.21:8008
   PATRONI_POSTGRESQL_LISTEN=10.0.0.21,127.0.0.1:5432
   PATRONI_POSTGRESQL_CONNECT_ADDRESS=10.0.0.21:5432
   PATRONI_SUPERUSER_USERNAME=postgres
   PATRONI_SUPERUSER_PASSWORD=…
   PATRONI_REPLICATION_USERNAME=replicator
   PATRONI_REPLICATION_PASSWORD=…
   OPENCVX_PASSWORD=…
   ```
   ```sh
   docker build -f deploy/machines/postgres.Dockerfile -t opencvx-postgres deploy/machines
   mkdir -p /srv/data /srv/backup/wal /srv/backup/base && chown -R 999:999 /srv/data /srv/backup
   docker run -d --name postgres --restart unless-stopped --stop-timeout 60 --network host --shm-size 1g \
     --env-file /etc/patroni.env -v /srv/data:/var/lib/postgresql -v /srv/backup:/backup opencvx-postgres
   ```
   `patroni.yml` allows logins from `10.0.0.0/8`, and gives Postgres 2 GB of `shared_buffers`: change both to fit.
3. **HAProxy and opencvx** on each machine for nodes, both in one Docker network. HAProxy asks Patroni every second who is primary:
   ```sh
   docker network create opencvx
   docker run -d --name postgres --network opencvx --restart unless-stopped -e PG1=10.0.0.21 -e PG2=10.0.0.22 \
     -v /srv/opencvx/deploy/machines/haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro haproxy:3.2-alpine
   ```
   opencvx starts as in [deploy.md](deploy.md#several-machines), with `--network opencvx` and `OPENCVX_DB=postgres://opencvx:…@postgres:5432/opencvx?sslmode=disable`.
4. **Caddy** with the addresses of the nodes in `deploy/Caddyfile`.

## Metrics

`GET /_opencvx/metrics` on port 3210 of a node answers in the format of Prometheus. It has sums of all deployments and names none. Requests that came through a load
balancer (they have `X-Forwarded-For`) get a 404. What a single deployment does is in its dashboard and its log streams.

| | |
|---|---|
| `opencvx_database_silent_seconds` | since when the database has not answered; from 5 on the node says 503 to the load balancer |
| `opencvx_oldest_wait_seconds`, `opencvx_waiting`, `opencvx_running`, `opencvx_threads` | the queues for functions, actions and transfers: too few nodes or workers show here first |
| `opencvx_runs_total`, `opencvx_run_seconds`, `opencvx_cached_total`, `opencvx_conflicts_total` | what ran, how it ended, how long it took, what came from memory, what began again |
| `opencvx_memory_bytes`, `opencvx_memory_limit_bytes` | what its container holds, with the actions in Node.js, and may hold |
| `opencvx_sessions`, `process_resident_memory_bytes`, `process_start_time_seconds`, `opencvx_stopping` | open WebSockets, memory of the process alone, when it began, and whether it is about to stop |

`deploy/machines/prometheus.yml` also asks Patroni, [postgres_exporter](https://github.com/prometheus-community/postgres_exporter) and
[node_exporter](https://github.com/prometheus/node_exporter), and `alerts.yaml` has rules for Patroni in addition to
`deploy/monitoring/alerts.yaml`. [monitoring.md](monitoring.md) says what they mean and how they reach a phone. **Something outside must watch the machine that
watches**: `deploy/monitoring/outside` does.

## What was tried

On 24 December 2026, on six rented servers (4 shared cores, 8 GB each), all with made-up data. In each run 14 clients, 6 of them over WebSockets, wrote and read for 75
seconds, and after 10 the failure happened. Afterwards everything that anybody had seen was compared with the order of commits. **In no run was an acknowledged write lost
or doubled, or did anybody see a state that never was**, and all clients were answered in the end.

| Failure | Longest time in which nobody's write was answered | Alert after |
|---|---|---|
| A node is killed; its machine loses power; it is cut off from Caddy or from the database | 0.3 s | 15 to 24 s |
| A node freezes | 0.3 and 5.0 s (it may hold a lock) | 19 s |
| 5 % of all packets are lost, with 10 ms of delay | 3.2 s | |
| All nodes are renewed one after the other, once to a newer version | 0.4 s | |
| The machine of the standby loses power | 9.2 s | back before a minute was over |
| The primary is moved on purpose (`patronictl switchover`) | 2.4 to 2.8 s | |
| The machine of the primary loses power (3 runs) | 19 to 22 s | 13 to 18 s |
| The primary is cut off from everybody (3 runs) | 19 to 21 s | 13 to 15 s |
| The disk of the primary is full for 40 s | 10.1 s, and many errors until there was room again | 18 s |
| Both databases are destroyed, and restored from the copy (a small database, 340 MB of backup) | 21 to 29 s with everything prepared; once 78 s, before `checkpoint: fast` was in `patroni.yml` | |

- Calls that wait for longer than their client's patience, here 12 seconds, count as unanswered. The official client goes on waiting.
- Most of the 20 seconds is Patroni's `ttl`. A shorter one takes brief trouble in the network for a death.
- The restore was repeated with a moment in the middle: everything before it was there, nothing after. Real databases take longer in proportion to their size.
- Two faults were found this way and are gone: nodes took a server that had just become a standby for the database, which gave needless errors, and
  a former primary did not come back as a standby, because `pg_hba` did not let Patroni in.
- **Not tried:** two machines at once, a whole data centre, a disk that returns wrong data, clocks that are far off, and the loss of the load balancer.

`deploy/machines/test.mjs` and `test-restore.mjs` do all of this on a cluster that is set up as above. They cut power and destroy databases, so give them one that nobody uses.

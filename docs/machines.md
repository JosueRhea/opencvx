# Several machines, and who tells you when one fails

A cluster that goes on when any single machine dies, as it was tested on 24 December 2026. The files are in `deploy/machines`.

| Machines | What runs there |
|---|---|
| 3 for nodes | blod, HAProxy as its address of the database, etcd |
| 2 for Postgres | Postgres 18 with Patroni; one is primary, the other has every commit on its disk too |
| 1 for clients | Caddy, Prometheus, Alertmanager. **It is a single point of failure:** use the load balancer of your provider, or two behind one address |

All of it speaks over a private network without encryption. From outside only Caddy may be reached. These ports must be closed for everybody else:
3210, 3211 (blod), 2379, 2380 (etcd), 5432, 8008 (Postgres, Patroni), 9100, 9187 (metrics).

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
   BLOD_PASSWORD=…
   ```
   ```sh
   docker build -f deploy/machines/postgres.Dockerfile -t blod-postgres deploy/machines
   mkdir -p /srv/data /srv/backup/wal /srv/backup/base && chown -R 999:999 /srv/data /srv/backup
   docker run -d --name postgres --restart unless-stopped --stop-timeout 60 --network host --shm-size 1g \
     --env-file /etc/patroni.env -v /srv/data:/var/lib/postgresql -v /srv/backup:/backup blod-postgres
   ```
   `patroni.yml` allows logins from `10.0.0.0/8`, and gives Postgres 2 GB of `shared_buffers`: change both to fit.
3. **HAProxy and blod** on each machine for nodes, both in one Docker network. HAProxy asks Patroni every second who is primary:
   ```sh
   docker network create blod
   docker run -d --name postgres --network blod --restart unless-stopped -e PG1=10.0.0.21 -e PG2=10.0.0.22 \
     -v /srv/blod/deploy/machines/haproxy.cfg:/usr/local/etc/haproxy/haproxy.cfg:ro haproxy:3.2-alpine
   ```
   blod starts as in [deploy.md](deploy.md#several-machines), with `--network blod` and `BLOD_DB=postgres://blod:…@postgres:5432/blod?sslmode=disable`.
4. **Caddy** with the addresses of the nodes in `deploy/Caddyfile`.

## Metrics

`GET /_blod/metrics` on port 3210 of a node answers in the format of Prometheus. It has sums of all deployments and names none. Requests that came through a load
balancer (they have `X-Forwarded-For`) get a 404. What a single deployment does is in its dashboard and its log streams.

| | |
|---|---|
| `blod_database_silent_seconds` | since when the database has not answered; from 5 on the node says 503 to the load balancer |
| `blod_oldest_wait_seconds`, `blod_waiting`, `blod_running`, `blod_threads` | the queues for functions, actions and transfers: too few nodes or workers show here first |
| `blod_runs_total`, `blod_run_seconds`, `blod_cached_total`, `blod_conflicts_total` | what ran, how it ended, how long it took, what came from memory, what began again |
| `blod_sessions`, `process_resident_memory_bytes`, `blod_stopping` | open WebSockets, memory, and whether it is about to stop |

`deploy/machines/prometheus.yml` also asks Patroni, [postgres_exporter](https://github.com/prometheus-community/postgres_exporter) and
[node_exporter](https://github.com/prometheus/node_exporter), and `alerts.yaml` has the rules. Where Alertmanager sends them is up to you.
**Something outside must watch the machine that watches**: if it dies, nobody says so.

# Backup, restore and failover

Everything is in Postgres, except the contents of files if there is a bucket. Nodes have nothing to back up.

## Backup

Postgres archives its log (WAL) all the time to the volume `backup`, a minute behind at most when there are writes.
`deploy/backup.sh` adds a base backup and removes the oldest beyond `KEEP` (7), with the log that only they needed. Run it
daily:

```
15 3 * * *  /srv/opencvx/deploy/backup.sh
```

[The installer](install.md) has set this up already: a timer runs it every night, and everything is in `/var/backups/opencvx`.

With the installer, one command copies all of it to Cloudflare R2 or another S3-compatible store, at once and then every five minutes:

```sh
sudo sh /opt/opencvx/current/share/offsite.sh https://ACCOUNT_ID.r2.cloudflarestorage.com BUCKET
```

It asks for a key, which needs "Object Read & Write" for this one bucket. Use a bucket only for this, and none that the apps' files are in: what is older than a month
is deleted there. The monitoring says when the copy is older than an hour. When the server is lost, install a new one, bring everything back
with the same command and `get /srv/copy` after it, and then `restore.sh /srv/copy`, as described under Restore. The new server copies to a bucket of its own.

Without the installer: **Copy the volume to another machine or an object store after every backup and every few minutes in between**: `base/` first, then
`wal/`. On the disk of the database it only helps against mistakes. Watch that archiving works: if it fails,
Postgres keeps the log until its disk is full. [monitoring.md](monitoring.md) tells you of that and of a missing backup. Of a copy that was not made only if `offsite.sh` makes it.

```sql
SELECT last_archived_time, last_failed_time FROM pg_stat_archiver;
```

`convex export` backs up a single deployment as a ZIP file, and is the way to restore one without touching the others.

With [two machines for Postgres](machines.md), both archive to `/srv/backup`, and `deploy/machines/backup.sh` copies it to a third machine, with `BASE=1`
after taking a base backup:

```
*/5 * * * *  /srv/opencvx/deploy/machines/backup.sh /srv/backup-copy 10.0.0.21 10.0.0.22
15 3 * * *   BASE=1 /srv/opencvx/deploy/machines/backup.sh /srv/backup-copy 10.0.0.21 10.0.0.22
```

## Restore

Into a new cluster, never over the old one:

```sh
export COMPOSE_PROJECT_NAME=opencvx-restored          # on a new machine this is not needed
deploy/restore.sh /path/to/backup                                # everything that was archived
deploy/restore.sh /path/to/backup '2026-12-23 11:00:00+00'       # or a moment
cd deploy && docker compose up -d
```

On a server with the installer, from a copy of `/var/backups/opencvx`: `sudo sh /opt/opencvx/current/share/restore.sh /path/to/copy ['2026-12-23 11:00:00+00']`.
It keeps the database that was there beside the new one.

The result is one moment of all deployments: every transaction up to it is there whole, none after it. `deploy/test-restore.mjs` takes
backups of a running cluster under load, restores both ways and checks exactly that. **Do such a rehearsal with your own
backups regularly.** What a restore brings with it:

- What was committed after that moment is gone, and clients may have seen it. A client that is still open is refused until its deployment has
  a newer commit; reloading the page helps at once.
- Scheduled functions that were due after that moment run (again). Mutations are right, because their effects are gone too. E-mails and
  payments of actions happen twice. To look first, pause each deployment before any node starts:
  `docker compose up -d --wait postgres && docker compose run --rm --no-deps opencvx-1 deployment pause NAME`.
- Never let nodes that served the old state go on with the restored database. Their memory is of another past. Restart them.
- The log of functions (`convex logs`) is not in backups.

When both machines for Postgres are lost, on new ones that are set up as in [machines.md](machines.md) but have not started Patroni yet:

1. Make etcd forget the old cluster: `docker exec etcd etcdctl --endpoints http://10.0.0.11:2379 del --prefix /service/opencvx`.
2. Copy the backup to the first one and run `deploy/machines/restore.sh /srv/from`, with a time if you want a moment.
3. Start the container `postgres` there. When `patronictl list` calls it the leader, start the other one, which copies everything by itself.
4. Restart opencvx on all nodes.

## Files in S3

A document names its content by a key that is never used twice. The content is written before the document and
deleted some time after the last version of the document. So for a database of a moment T, the bucket is right if it still has everything
that was there at T; what came later is waste, but harms nothing.

- **Turn on versioning in the bucket, and let old versions expire after your oldest base backup.** Then a restore to T needs only the
  removal of the delete markers that are younger than T.
- Without versioning, copy the bucket *after* the database, never before, and do not delete from the copy.
- Give a rehearsal a copy of the bucket or no permission to delete, or it removes files of the running cluster.

We have not tried this. Without a bucket, files are in Postgres and all of the above does not concern you.

## Failover

The settings that make an acknowledged write safe:

| Setting | Why |
|---|---|
| `fsync = on`, `full_page_writes = on` | The defaults. Without them a power failure can cost the database |
| `synchronous_commit = on` | The default. `off` loses acknowledged writes when the server crashes |
| `synchronous_standby_names = 'ANY 1 (a, b)'` | A commit is answered when a standby has it on its disk too. Without it, a failover loses what the standby had not yet received |
| Two standbys or more | With only one, all writes stop while it is away. Patroni's `synchronous_mode` avoids that: it takes a standby that is away off the list |

opencvx does not promote standbys. Use Patroni, for which [machines.md](machines.md) has everything, or a managed Postgres, and give the nodes **one address that always leads to the primary**
(a virtual IP, HAProxy, a DNS name with a short lifetime): `OPENCVX_DB` takes a single host. Whatever does this must make sure that the old
primary takes no more writes.

What nodes do meanwhile: they connect again by themselves, and never to a server that is still a standby. Commits and queries wait up to 20 seconds. If the database is
back by then, clients only notice a pause; otherwise they get errors, and `/_opencvx/health` says 503 from 5 seconds on. A commit whose
answer was lost is looked up, not repeated. With asynchronous replication a failover is like a restore: restart all nodes.

`cluster-tests/tests/failover.mjs` kills the primary under load, promotes the standby and moves the address: with
synchronous replication no acknowledged write is lost, and no node needs a restart.

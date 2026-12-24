# Several Postgres databases

Not built. This is the smallest design I found, and why it should wait until wave 2 is merged.

## When it is needed

One database takes the writes of all deployments, and one deployment's writes pass through one row lock.
Shards raise the first limit and not the second. Measured on a laptop with a disk that really syncs, one
deployment reaches about 3,300 small commits a second (`cluster-tests`, package `cluster`); a database
reaches its limit when the log of all deployments together fills its disk or its one WAL. Before that, a bigger
database machine is simpler than any of this.

## Design

- **A deployment lives in one database for ever.** It is chosen when it is created. Moving one is a
  dump, a restore and a change in the catalog while it is paused.
- **The number of a deployment says where it is**: `shard = dep % 64`. Each database hands out its own numbers
  (`GENERATED ALWAYS AS IDENTITY (START WITH shard INCREMENT BY 64)`). So numbers stay unique, all caches,
  queues and sessions that are keyed by `dep` stay as they are, and nobody has to look a shard up twice.
- **The catalog is one table in the first database**: `names (name text PRIMARY KEY, dep bigint)`. Only
  `Finder.named`, `opencvx deployment` and nothing else read it. `create` first inserts the deployment into its shard
  under its name, then the name into the catalog; a crash in between leaves a deployment without a name, which `create`
  finds and finishes. `delete` goes the other way round. If the catalog is down, known names still work:
  `Finder` may use what it knows for longer than its usual 5 seconds.
- **Which databases there are** is configuration: `--db` is given several times, in the order of their
  numbers. Every node needs the same list. New deployments go to the database with the fewest.
- **`Db` holds one connection per database**, opened when it is first needed, and `Db.turn_to(dep)` picks one. A job
  belongs to one deployment (`Job.dep()`, `Finder.find`), so there are two places where a function thread
  turns. No statement anywhere touches two deployments of different databases, and no transaction spans databases.

## What has to change

| Where | Change |
|---|---|
| `src/store/db.blood` | `conn`, `broken` and `bell` become one entry per database; `turn_to` |
| `src/store/node.blood` | Nothing: turns and logs are keyed by `dep` |
| `src/store/store.blood` | `create_deployment` and `deployment` use the catalog; `prepare` runs on every database |
| `src/http/find.blood`, `src/main.blood` | `turn_to` after a name is found and before a job runs |
| Loops over all deployments: `tick`, `follow`, `reap`, the scheduler's `claim_jobs`, `file_jobs`, `loose_files` | Once per database. One that is down must not stop the others: a thread for each |
| `/_opencvx/health` | A node is well while any database answers, or one that is down would take all tenants with it |

The queries do not change. What makes this too much for now is the row with the loops: three of them belong to
packages that are being written at this moment (`sched`, `files`, `search`), and connections multiply: 30 per node and
database, so that a pooler or fewer threads per database is needed from about four databases on.

## Until then

Groups of nodes, each with a database of its own, and a load balancer that sends the host of a
deployment to its group. This needs no code, only a table in the load balancer. It gives up that any node serves
any deployment, and keeps everything else, including that one broken database only hurts its own tenants.

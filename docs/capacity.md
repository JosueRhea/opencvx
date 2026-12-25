# Capacity

**Measured on one laptop** (10 cores, 16 GB, a virtual machine for Docker), which also ran the clients, on 23 December 2026. The
numbers show proportions. For your machines, measure:

```sh
node deploy/load.mjs https://load.example.com 'load|...'      # about a minute; needs `npm ci` in conformance/
```

Use a deployment made for it, and a machine that is not a node. The last column says how busy that machine was: near 100 % the
result is its limit, not that of the cluster.

## Workers

`--workers N` is how many functions a node runs at once, not counting actions, which have 16 threads of their own. A worker waits for Postgres most of the
time, so there should be more of them than cores. One node on 2 cores, Postgres on 2 others, 128 connections, the best of two to four runs:

| Workers | New queries/s | Mutations/s, one deployment | Memory after the load |
|---|---|---|---|
| 2 | 1,590 | 984 | 156 MB |
| 4 | 2,606 | 1,387 | 198 MB |
| 8 | 3,013 | 1,995 | 283 MB |
| 16 | 3,024 | 2,329 | 471 MB |
| 32 | 2,803 | 2,487 | 750 MB |

**Start with 4 for each core** that the node has for itself. More helps only writes, because the commits that wait at the same time share one
transaction. Queries whose answer is still valid (26,000 to 50,000 a second here) need no JavaScript, and hardly any workers.

## Large apps

Every call starts the code of its function anew, with all it imports, as in Convex. For a large app that costs more than the function itself.
`node conformance/lib/large-load.mjs` measures it with a made-up app, where each function imports large libraries and calls another one.
On a rented server (16 virtual cores), three runs of opencvx before and after isolates shared the text of modules, and two of Convex, one after the other:

| | Convex | before | now |
|---|---|---|---|
| Calls per second, 8 at once | 234 to 319 | 219 to 270 | 315 to 457 |
| Calls per second, one at a time | 39 to 40 | 37 to 41 | 42 to 55 |
| Processor time per call, 8 at once | 37 to 50 ms | 28 to 33 ms | 17 to 25 ms |
| Memory | 0.4 GB | 1.2 to 1.4 GB | 1.3 to 1.4 GB |

The speed of that server changed from minute to minute, so compare columns, not single numbers. About two thirds of what is left is the app's
own code at the top level of its modules. **To make a large app faster, import less** in the modules of the functions that are called most.

**Or let its modules stay loaded.** Convex has an experimental option for that, and opencvx has it too. In a module with queries or mutations:

```ts
export const experimental_reuseContext = true;
```

After a call that went well, the next one may go on where it ended, with everything loaded. The same app on a laptop, 8 calls at once:

| Processor time per call | Convex | opencvx |
|---|---|---|
| without the option | 10.3 ms | 5.9 ms |
| with it | 0.9 ms | 0.4 ms |

All modules of an app that have the option share what is loaded, so code that many of them import is there once. That is what counts in a large
app: a node has room for a few copies of everything, but not for one copy per file. (In Convex each module has its own.) Put the option in every
module with queries or mutations that is called often, not only in one.

**Or turn it on for the whole app**, without a change to its code: in the dashboard under Settings, Speed, or with the deployment's admin key:

```sh
curl -X POST "$URL/_opencvx/reuse" -H "Authorization: Convex $ADMIN_KEY" -H 'Content-Type: application/json' -d '{"on":true}'
```

Then every module of the app counts as one that has the option, new ones too, and so do components in the app's own folder. Those of packages
do not: they are the work of others. It is off until
somebody turns it on, survives a push, and counts from the next call on. Convex has no such setting.

**The price:** variables at the top level of the modules, and globals, keep what earlier calls put there, also calls by other users of the app, and
calls of other modules with the option. Use it only where nothing about a caller is kept in them. Whether a call finds anything there is chance. Actions always begin anew, and so does everything
after a call that failed, a push or a changed environment variable. Contexts of two deployments are never in one isolate.

## Connections to Postgres

A node has **`workers` + 22** connections at rest, all open all the time. Uploads, downloads, exports and streams add up to 64.
So `max_connections` must be at least

```
nodes × (workers + 86) + one more node, for upgrades + 20 for backups, standbys and yourself
```

`compose.yaml` has 320: two nodes with 10 workers, and room for a third. Each connection is a process of Postgres with a few MB. When there
are not enough, nodes keep trying for 20 seconds, and then requests fail.

## Memory

- A fresh node has 45 MB, and grows by about **20 MB per worker** as they get to work.
- Functions can need much more: each may use 96 MB of JavaScript heap at a time. What has run stays warm for the next call, whichever
  worker takes it, up to a quarter of the node's memory and 2.5 GB. Waiting actions may take another quarter, up to 1.4 GB. A search
  index is kept in memory too, up to 1 GB for all of them. During the conformance suite, with many apps and large values, a node
  with 10 workers reached 2.9 GB on Linux. Running the same load again and again, it levels off: these are caches, not a leak.
- A context of a large app (13 MB of code, 9 MB of metadata) takes 30 to 100 MB. With 10 workers it needs **at least 4 GB**, and 8 GB so that as
  many stay warm as may run at once.
- The hardest moment is the second after a push, when all threads load the new code for its scheduled functions. From three quarters of its memory on, a
  node keeps warm only what is no garbage, and loads one app at a time. An app with 4,366 functions and 77 crons, pushed and called at once, needed up to 2.7 GB with 8
  workers. With 2.3 GB, two of three such runs went well and in one the kernel killed the node. The installer gives a node 30% of the machine; for
  more, `systemctl edit opencvx@` with `[Service]` and `MemoryMax=40%`.
- So give a node **2 GB plus 100 MB per worker**, for large apps twice that, and an alarm before that. A node that the kernel kills loses no acknowledged write, but every
  client has to reconnect.

## The ceiling of one deployment

All mutations of one deployment take turns at one row, so only faster commits help, not more nodes. Commits that wait together
become one transaction; that is why more load gives more of them.

| Where | Mutations/s of one deployment |
|---|---|
| macOS, every commit really flushed, depending on workers (package `cluster`) | 740 to 3,300 |
| compose file, two nodes with 10 workers, 64 connections (3 runs) | 2,301 to 2,546 |
| Linux container with 4 cores, 1, 2, 3 nodes with 2 workers each | 1,044, 1,790, 1,978 |

These are small documents. On your disks the time of one flush decides: `pg_test_fsync` shows it. With a synchronous standby the way to it and
back comes on top. An app that needs more must be split into several deployments.

## More nodes

Measured on 23 December 2026 on rented servers with a private network: nodes with 4 dedicated virtual cores (AMD Milan, 16 GB) and `--workers 16`,
Postgres on 12 shared cores, and one machine for Caddy and the clients. 192 connections, 48 for the large app; averages of two to four measurements,
going up from one node to three and down again:

| Per second | 1 node | 2 nodes | 3 nodes | Postgres busy, with 3 | What was the limit |
|---|---|---|---|---|---|
| Queries that are always new | 1,740 | 3,280 (1.9 times) | 4,890 (2.8 times) | 8 % | the nodes' processors |
| Functions of a large app (`large-load.mjs`) | 279 | 509 (1.8 times) | 733 (2.6 times) | 1 % | the nodes' processors |
| Mutations of one deployment | 1,330 | 2,100 (1.6 times) | 2,280 (1.7 times) | 9 to 13 % | turns at the deployment's row |
| The same query again and again | 11,700 to 16,400 | 28,100 to 32,000 | 31,900 to 35,900 | 29 to 35 % | with 3 nodes probably the clients' machine, 75 % busy |

- **Functions scale with nodes**, and Postgres had room for many more. How many was not measured.
- **Mutations of one deployment do not**, as said above. Those of several deployments were not measured here.
- A new query takes 2.3 ms of a virtual core here, most of it for V8 to make a fresh context and to clean up after it. On the laptop
  above it was 0.7, so measure on the machines you will rent.
- A mutation reached a subscriber 4 to 13 ms after its answer (median), p99 mostly 13 to 46 ms, but 212 once.

All deployments share one Postgres, which is the next limit. [shards.md](shards.md) says how that could change.

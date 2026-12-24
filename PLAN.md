# opencvx: a horizontally scalable, multi-tenant Convex backend in Blood

## Goal

An app written for Convex runs on opencvx **without changing a line**: same npm `convex` package, same
CLI, same results, same errors. Unlike the open-source backend, opencvx runs many deployments on one
cluster and grows by adding machines.

| # | Goal | Proven by |
|---|---|---|
| 1 | Drop-in: the official client and CLI cannot tell the difference | Every conformance check equals the official backend, and all 275 items in `conformance/inventory.json` are exercised |
| 2 | Horizontal: any node serves any request, and nodes can be added or killed | Cluster tests with 3 nodes, including `kill -9` during commits: no lost, doubled or reordered write |
| 3 | Multi-tenant: many deployments per cluster, isolated | No request with deployment A's key ever reaches B's data; one busy tenant does not starve another |
| 4 | Correct: serializable transactions; scheduled mutations run exactly once | A checker over randomized concurrent histories, on several nodes |
| 5 | Runs on our own infrastructure | Linux build, Postgres, optional S3-compatible file store, one documented deploy path |
| 6 | Analytics: SQL over all of a deployment's data, without slowing the app. [docs/analytics.md](docs/analytics.md) | The copy equals `docs` after random writes, also when nodes are killed; no query reaches another tenant's data; commits measured with and without it |

Scaling targets, to be measured rather than assumed. They are my proposal, not yet agreed: 3 nodes give at least
2.5x the query throughput of 1; an update reaches subscribers on another node in under 100 ms at
p99; losing a node loses no acknowledged write.

**Not goals:** Convex's hosted control plane (accounts, teams, billing, WorkOS provisioning), a new
client library or a new dashboard. The CLI is used in its self-hosted mode.

## Where we are

| Piece | State |
|---|---|
| Conformance harness | Works; the full gate takes about two minutes. Official backend against itself: identical |
| Surface exercised by the scenarios | **All 275 items** |
| Checks equal to the official backend | **8655 of 8657**, on macOS and on Linux (arm64). The two left are OpenAPI documents whose licence is unclear. What differs is run again on servers of its own, because the reference meets its limits under load; `ONCE` tells what that settled |
| The same checks against three nodes | As right as one node, apart from the order of log entries and what each node remembers itself |
| Waves 1 to 3 | Merged and reviewed by others than their authors |
| Node failure | 3,000 scheduled mutations ran exactly once while nodes were killed. Histories of concurrent transactions on several nodes are serializable |
| Tenants | Quiet tenant next to a flooding one: p99 18 to 95 ms. 10,000 idle deployments cost nothing measurable |
| Query speed, one node | A repeated query 64,000 a second, a new one 5,600; p50 0.55 ms |
| One deployment's writes | 740 to 3,300 commits a second with a real flush, depending on the number of workers |
| Three nodes instead of one | 1.9 to 3.2 times the queries, all on one laptop. **The target of 2.5 is not proven**: that needs separate machines |
| Not proven | See [status](docs/status.md): several machines, a real S3, amd64, production |

## Architecture

```
 convex client / CLI ──► load balancer (TLS) ──► any opencvx node ──► Postgres shard(s)
                                                  HTTP, WebSocket      one append-only log per deployment
                                                  V8 isolates          documents, indexes, commits, jobs
                                                  subscriptions   ◄── every node tails the log
```

1. **Nodes are identical and hold no state that matters.** The deployment comes from the Host
   header or the admin key.
2. **Storage is versioned.** Every document and index entry is kept per commit timestamp, so a
   query reads one consistent snapshot. `sql/schema.sql` is the contract.
3. **Committing needs no leader.** The committing node locks the deployment's row, checks that
   nothing it read has changed since its snapshot, takes the next timestamp, writes and unlocks.
   Each node groups its waiting commits into one transaction.
4. **An unclear commit is looked up, never guessed.** If the connection drops, the node searches
   `commits` for its token.
5. **Subscriptions follow the log.** Each node tails `commits` and reruns the queries whose key
   ranges were touched. Polling guarantees delivery. `NOTIFY` is only a hint, sent outside the commit,
   because inside it Postgres serializes all commits of the database.
6. **JavaScript never touches the database.** It posts messages; Blood answers them. All policy
   lives on the Blood side.
7. **Scheduling is exactly-once for mutations** because the job is a document that the
   transaction itself completes. Actions run at most once, as in Convex.

**The known limit:** one deployment's writes pass through one row lock. Reads scale with nodes, and total
writes scale with deployments and shards, but a single deployment has a write ceiling. We measure it in
package `cluster`.

## How the work is split

One **lead** (the main session) and at most **six builders at a time**; this machine has 10 cores
and 16 GB, and each full check runs two backends. Rules for everybody are in [AGENTS.md](AGENTS.md).

### Wave 0: the walking skeleton (lead, alone)

Push an app with the real CLI, run one query and one mutation, see a live update. It is thin, but goes
through every layer, so the interfaces are proven before six agents build on them.

Done, with one change to the goal: `push` still differs because search and vector indexes are not in
the skeleton, and error texts lack source positions. `deploy` and `runtime` own those.

### The seams between packages

Signatures are in the code; this is who calls whom and who owns what. Agree with the other side
before changing one.

- **`mut c: opencvx.store.Db`** is a worker's own database connection. It reconnects by itself, and only
  `store` talks SQL about documents, indexes, commits and bundles. Other packages may add tables to
  `sql/schema.sql` through the lead and keep their SQL in their own namespace, through a function `store`
  exposes for running statements.
- **`opencvx.store.Meta`** is the deployment's metadata document: `raw` is the JSON, the rest a parsed
  view. Every function run reads it (`meta_range()`), so a push conflicts with running mutations.
  Whoever adds a key to `raw` documents it at the top of `src/store/meta.blood`.
- **`opencvx.store.tick(mut c)`** runs once a second on every node, for cleanup and backfill.
- **`opencvx.data`** answers every syscall about documents: `open`, `call`, and scans. It never sees
  JavaScript. It also owns validation: `opencvx.data.check_args(meta, component, validator, args)` and
  `check_return(..)`, which `exec` calls around each run, and `Tx.journal`, which `exec` copies between
  `Call.journal` and `Outcome.journal`.
- **`opencvx.exec.run(mut k, mut c, call, at)`** is the only way to run a function. It owns finding the
  function (component paths and references included), retries, error texts with source positions, log
  lines and request IDs. `UdfError.message` is the complete text a client gets.
- **`opencvx.exec.http_action(hub, mut k, mut c, dep, request)`** (new, `runtime`) runs the `http.js`
  router of the app and streams the response as `Out.Part`/`Out.Reply`. `http` decides which requests go
  there and owns the framing.
- **`hub.actions`** is the queue for anything that waits for the outside world. `hub.jobs` is for
  short work. `Hub.deliver` gives a sync session an event.
- **`opencvx.deploy`** writes metadata; everybody else only reads it. The pushed function analysis is kept in
  `raw.components[path].functions["mod.js:name"]` = `{kind, public, args, returns, pos}`.
- `src/main.blood` and `src/hub.blood` belong to the lead. Wiring needed there is a contract request, and
  you may carry the change on your own branch meanwhile: say so in your report.

Added by wave 1:

- **Admin routes** are one line in `ROUTES` (`src/http/routes.blood`) and one in `answer_for` (`src/http/api.blood`).
  `administered(..)` checks a key in the header, `push(..)` one in the body. Bodies too big for memory: size `.Stream`, `hub.read_body`.
- **System functions** (`_system/...`) are one match line in `opencvx.data.system` or `opencvx.deploy.system`.
- **System documents** (`_storage`, `_scheduled_functions`) are created with `Tx.insert_system`, in the shape users see. Private
  details go into other tables whose name starts with `_`. Use is counted in `tx.usage`.
- **Syscalls** of JavaScript reach other packages through `src/exec/seams.blood`, and nowhere else.
- **Long snapshots** (exports) are held with `opencvx.store.pin` / `unpin`. Statements run at most 10 s.
- **Work in the background** goes into `opencvx.store.tick`-like loops of your own, started in `src/main.blood`; every node runs them.

Added by wave 2:

- **Queues.** `opencvx.http.queue(hub, dep, request)` picks the queue; each is a `opencvx.cluster.Queue`, fair between deployments. A new kind of `Job` needs its deployment in `Job.dep`.
- **Actions** occupy no thread while they wait (`Acts` and `watch` in `src/exec/action.blood`).
- **Chores** (`src/store/chores.blood`) are work that outlives a request, written with the change that needs it. A new kind goes
  into `WORTH_DOING` too, which leaves out those that only wait.
- **File contents** are written with `opencvx.files.Writer` and owned by a document whose first field is `$file`.
- **Search rows** live in `search`. Log keys whose index number has the top bit set are words.
- **Tables with a column `dep`** are emptied by `opencvx.cluster.reap` when a deployment is deleted. What lives outside Postgres needs a
  row in such a table that a sweep finds.
- **Time** for jobs is the clock of Postgres, never a node's.

Added by wave 3:

- **Function logs and counters**: hand a `opencvx.ops.Note` over when an execution ends. Each node writes its notes down in batches, so a
  node that dies loses the last second of them. What must not be lost, like the audit log (`opencvx.ops.record`), goes into the transaction.
- **Node actions** run in processes of their own that a keeper starts (`node-executor/`). They call back on `/api/actions/*` with a
  token for one run.
- **Long work in the background** passes a share above 1 to `opencvx.store.check_pace`, so that mutations go on beside it.
- **Work that another node may take over** commits only if the place it started from is still the current one, in the same transaction.

### Wave 1: the core

| Package | Owns | Builds | Inventory | Scenarios to turn green |
|---|---|---|---|---|
| `store` | `src/store/` | Commit, conflict checks, log tail, snapshots, table and index metadata, index backfill, cleanup of old versions | none | transactions |
| `data` | `src/data/` | Queries, filters, pagination, writes, argument/return/schema validators, limits, data system functions | 29 | crud, ordering, queries, schemaValidation, argValidation |
| `runtime` | `src/exec/`, `runtime/`, `native/` | Web APIs, module loading, function calls, nested transactions, actions, errors with source maps, console | 4 | values, functionErrors, infiniteLoop, runtime, actions |
| `http` | `src/net/`, `src/http/` | Event loop, HTTP/1.1, WebSocket framing, public API, HTTP actions, streaming, CORS | 19 | httpApi, httpActions |
| `sync` | `src/sync/` | Sync protocol, query sets, invalidation, journals, reconnect, chunked transitions | 22 | liveClient, rawSync |
| `deploy` | `src/deploy/` | CLI push, module analysis, schema changes, components, environment variables | 48 | push, cli |

### Wave 2: the features

| Package | Owns | Builds | Inventory | Scenarios to turn green |
|---|---|---|---|---|
| `sched` | `src/sched/` | Scheduled functions, crons, leases, retries, cancellation | 11 | scheduler |
| `files` | `src/files/` | File storage (Postgres and S3), import, export, backups | 50 | storage, importExport |
| `search` | `src/search/` | Full-text and vector search, matching the reference's ranking | 2 | textSearch, vectorSearch |
| `auth` | `src/auth/` | JWT/OIDC and custom providers, identities, admin keys and roles, key rotation | 9 | auth\* |
| `finish` | what wave 1 owned | Everything of wave 1 that still differs or is stubbed | none | all of wave 1's scenarios |
| `cluster` | `src/cluster/`, `cluster-tests/` | Tenant lifecycle, fairness limits, node failure, serializability checker, load tests | none | cluster tests |

### Wave 3: the edges

| Package | Owns | Builds | Inventory | Scenarios to turn green |
|---|---|---|---|---|
| `node` | `src/node/`, `node-executor/` | `"use node"` actions in a separate Node process, with callbacks | 17 | node\* |
| `streaming` | `src/streaming/` | Streaming import and export (Airbyte, Fivetran), data sync | 20 | streaming\* |
| `ops` | `src/ops/` | Function logs, metrics, log streams, audit log, usage limits, integrations; the official self-hosted dashboard works | 44 | ops\* |
| `release` | `deploy/`, `docs/` | Linux build, container image, runbooks, upgrades and restore | none | full gate on Linux |

### Wave 4: analytics

| Package | Owns | Builds | Inventory | Scenarios to turn green |
|---|---|---|---|---|
| `analytics` | `src/analytics/` | A copy of each deployment in columns on the nodes that it asks, SQL over it in actions and with HTTP ([docs](docs/analytics.md)). With `native/analytics.cpp` and `native/engine.cpp` | none | `control-tests/analytics.mjs`, of our own, because the reference cannot run it |

The inventory column adds up to 275. `conformance/owners.json` assigns each item, and the harness
refuses to run if one has no owner.

### Between waves

1. The lead merges packages one at a time and runs the full gate after each.
2. A **reviewer that wrote none of the wave** gets the diff and this plan, tries to break it, and
   adds a failing scenario or test for every defect found.
3. The lead updates "Where we are" with measured numbers. The next wave starts from a green gate.

## Risks

| Risk | What we do |
|---|---|
| Blood is pre-alpha and may break under us | Compiler version pinned; compiler bugs get a minimal repro and a workaround, not a fork |
| Blood's crypto and TLS are unaudited | OpenSSL and libcurl for both; TLS from clients ends at the load balancer |
| A bad value traps and takes the whole node down | Request data only through operations that can fail; fuzz tests on every parser |
| Reference tests are not public | Our scenarios are the specification, so coverage is tracked item by item |
| Search ranking may be impossible to match exactly | `search` finds out first; any gap is brought to the owner, not normalized away |
| Convex's backend licence (FSL-1.1) forbids offering a competing product with its code | We copy no code from it. Internal use is fine. If opencvx will be **sold as a service**, get legal advice first |

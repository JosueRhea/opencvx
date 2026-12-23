# blod: a horizontally scalable, multi-tenant Convex backend in Blood

## Goal

An app written for Convex runs on blod **without changing a line**: same npm `convex` package, same
CLI, same results, same errors. Unlike the open-source backend, blod runs many deployments on one
cluster and grows by adding machines.

| # | Goal | Proven by |
|---|---|---|
| 1 | Drop-in: the official client and CLI cannot tell the difference | Every conformance check equals the official backend, and all 275 items in `conformance/inventory.json` are exercised |
| 2 | Horizontal: any node serves any request, and nodes can be added or killed | Cluster tests with 3 nodes, including `kill -9` during commits: no lost, doubled or reordered write |
| 3 | Multi-tenant: many deployments per cluster, isolated | No request with deployment A's key ever reaches B's data; one busy tenant does not starve another |
| 4 | Correct: serializable transactions; scheduled mutations run exactly once | A checker over randomized concurrent histories, on several nodes |
| 5 | Runs on our own infrastructure | Linux build, Postgres, optional S3-compatible file store, one documented deploy path |

Scaling targets, to be measured rather than assumed. They are my proposal, not yet agreed: 3 nodes give at least
2.5x the query throughput of 1; an update reaches subscribers on another node in under 100 ms at
p99; losing a node loses no acknowledged write.

**Not goals:** Convex's hosted control plane (accounts, teams, billing, WorkOS provisioning), a new
client library or a new dashboard. The CLI is used in its self-hosted mode.

## Where we are

| Piece | State |
|---|---|
| Conformance harness | Works. Official backend against itself: 413/413, nine runs out of nine. Falsified answers are reported |
| Surface exercised by the scenarios | **70 of 275 items.** The rest needs scenarios before it needs code |
| Values, wire JSON, index key order, document IDs | Written and tested; IDs match Convex's own encoder |
| V8 host (`native/jsx.cpp`) | Written; a spike ran it with threads and Postgres. Its bundles, fetch and crypto are untested |
| SQL schema | Applied to Postgres; the query shapes for a page of an index and for due jobs read only what they return |
| Server | **Nothing yet.** blod passes no end-to-end check today |

## Architecture

```
 convex client / CLI ──► load balancer (TLS) ──► any blod node ──► Postgres shard(s)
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

- [ ] `src/main.blood`: `blod serve` and `blod deployment create`; `conformance/lib/blod.mjs` starts it
- [ ] Minimal store, executor, HTTP, WebSocket and push
- [ ] Function signatures between modules added to `src/types.blood` and frozen
- [ ] Done when `scripts/gate.sh push,values,liveClient` passes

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
| `auth` | `src/auth/` | JWT/OIDC and custom providers, identities, admin keys and roles, key rotation | 9 | none yet |
| `cluster` | `src/cluster/`, `cluster-tests/` | Tenant lifecycle, fairness limits, node failure, serializability checker, load tests | none | cluster tests |

### Wave 3: the edges

| Package | Owns | Builds | Inventory | Scenarios to turn green |
|---|---|---|---|---|
| `node` | `src/node/`, `node-executor/` | `"use node"` actions in a separate Node process, with callbacks | 17 | none yet |
| `streaming` | `src/streaming/` | Streaming import and export (Airbyte, Fivetran), data sync | 20 | none yet |
| `ops` | `src/ops/` | Function logs, metrics, log streams, audit log, usage limits, integrations; the official self-hosted dashboard works | 44 | none yet |
| `release` | `deploy/`, `docs/` | Linux build, container image, runbooks, upgrades and restore | none | full gate on Linux |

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
| Convex's backend licence (FSL-1.1) forbids offering a competing product with its code | We copy no code from it. Internal use is fine. If blod will be **sold as a service**, get legal advice first |

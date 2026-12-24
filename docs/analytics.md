# Analytics

SQL over all of a deployment's data, beside the app and not at its expense: scan, count, sum and join. It is for our customers and their own code. What they make of the
answers, such as charts for their users, is theirs. We build no charts and no dashboards.

Convex is made for transactions: a function reads a few documents through an index. A query may read only so many documents, and there is no `GROUP BY` and no join, so for "revenue by month"
people keep counters by hand or copy their data elsewhere. Whoever wants the data elsewhere still has the streaming export (`list_snapshot` and `document_deltas`, for Fivetran or Airbyte).

## Use

It is off until somebody switches it on for a deployment, because the data is then in one more place and takes room on the disk there: **Settings, Analytics** in the dashboard, or

```sh
opencvx sql --on
opencvx sql 'SELECT status, count(*), sum(amount) FROM orders GROUP BY status'
```

**From anywhere, with HTTP.** The key comes from the dashboard. It reads the copy and can do nothing else, and it can be revoked.

```sh
curl https://happy-otter-123.example.com/api/v1/analytics/query -H "Authorization: Convex $KEY" -H "Content-Type: application/json" \
  -d '{"sql": "SELECT count(*) AS n FROM orders WHERE status = :status", "parameters": {"status": "open"}}'
```

```json
{"columns":[{"name":"n","type":"BIGINT"}],"rows":[[42]],"stats":{"elapsedMs":3,"bytesScanned":null},"asOf":1798142562205}
```

**From an action.** The npm package `convex` has no `ctx.analytics` yet (1.52.0), so this goes into the app. It is the call that Convex's own backend knows, and it needs no key:

```ts
declare const Convex: { asyncSyscall(op: string, args: string): Promise<string> };
export const analytics = async (sql: string, parameters: Record<string, unknown> = {}) =>
  JSON.parse(await Convex.asyncSyscall("1.0/actions/analyticsQuery", JSON.stringify({ sql, parameters })));
```

It works in actions and HTTP actions, not in files with `"use node"`, which use HTTP. Check in the action who asks and what they may see, as everywhere: **SQL sees the data of all of your users**. Give what
comes from them as parameters, never as part of the text.

### The tables

- **Each table has its name**, and one row per document as it is now. Those of a component are `"component/path".table`.
- **Each top-level field is a column** with the type from the schema: strings and IDs are `VARCHAR`, numbers `DOUBLE`, `v.int64()` `BIGINT`, booleans `BOOLEAN`, bytes `BLOB`. Objects, arrays and mixed types are
  `JSON`: `lines->0->>'name'`. Without a schema the types come from the data. What does not fit its column goes into `_convex_rescued`.
- **Times** are numbers of milliseconds, as in Convex: `date_trunc('month', ms_to_timestamp(_creationTime))`, in UTC.
- Names that are words of SQL need quotes, as in `"order"`. The dialect is [DuckDB's](https://duckdb.org/docs/stable/sql/introduction). `FROM information_schema.columns` lists everything there is.
- **Parameters** are written `:name`. A list arrives as JSON: `WHERE status IN (SELECT unnest(from_json(:list, '["VARCHAR"]')))`.
- In answers, whole numbers beyond 2^53 are strings, and bytes are base64.

### What to know

- **An answer is a few seconds old**, and `asOf` says of when it is. A copy follows the app about every 5 seconds while somebody asks, and for 10 minutes after the last question. After that the next question waits until it has caught up.
- **The first question waits for the first copy.** If that takes longer than the question may wait, it gets `AnalyticsNotReady` with how far it is.
- **Tables and fields can be left out**, such as those with passwords or tokens: in the dashboard, or with `"hidden": ["sessions", "users.email"]` in the request below. Then the copy is made again without them.

| Limit | |
|---|---|
| Time of a query, with waiting | 30 s, and up to 120 s with `"timeoutMs"` |
| Length of the SQL, of the parameters, of an answer | 64 KiB, 1 MiB, 8 MiB |
| At once for each deployment and node | 4, and 200 may wait. Then `AnalyticsTooBusy` (429) |

| Error | Status | |
|---|---|---|
| `InvalidAnalyticsQuery` | 400 | The SQL is wrong, or does something other than reading |
| `AnalyticsNotEnabled` | 400 | It is off |
| `AnalyticsQueryTimedOut` | 400 | |
| `AnalyticsQueryFailed` | 400 | Most often it needed too much memory |
| `AnalyticsTooBusy` | 429 | |
| `AnalyticsNotReady` | 503 | The copy is not there yet. Try again |

With an admin key: `GET` and `PUT /api/v1/analytics` (`{"enabled": true, "hidden": []}`), `GET` and `POST /api/v1/analytics/keys` (`{"name": "Reports"}`), `DELETE /api/v1/analytics/keys/ID`.

## For whoever runs the servers

Nothing has to be set up. Every node makes the copies of the deployments that ask it.

- **Memory:** all copies of a node together get a quarter of its memory, and at least 256 MiB. `OPENCVX_ANALYTICS_MEMORY` says another number of MiB. A node runs the processes of up to three deployments at once. When more ask, they take turns.
- **Disk:** `OPENCVX_ANALYTICS_DIR` says where, `/var/cache/opencvx/analytics` in our packages. A million small orders took 177 MB there and 346 MB in Postgres. Copies that nobody has asked for in 7 days are deleted. Nothing is written
  when less than 5 % or 5 GiB of the disk is free, whichever is less. It needs no backup: what is lost is made again. Every directory above it must let other users pass (`x`).
- **History:** while a copy is followed, and up to 25 hours after, Postgres keeps the old versions of that deployment's documents for it.
- **Several nodes** each make a copy of their own of a deployment that asks them. When a node starts again it goes on with the copies it had, and what a node has left behind for five minutes goes to another one on that machine.

## How it works

```
commits ──► a node follows the log ──► a DuckDB file on its own disk ──► a process beside the node ◄── actions, HTTP
```

- **A copy in columns on the node's disk**, one file for each deployment, in DuckDB's own format. It is a cache, so opencvx still needs Postgres and nothing else.
- **The first copy** reads `docs` in the order of the disk when it is large, because IDs are random and reading in their order would jump about. It is the data at the oldest commit that is kept, and everything after that is followed.
- **Following** uses what `document_deltas` uses, `opencvx.store.changes`. Changes and the commit up to which they reach go into the file in one transaction, so a crash loses and repeats nothing. After Postgres was restored from a backup, a copy notices
  that its commits are not there any more, and is made again.
- **DuckDB runs outside the node**, one process for each deployment, with the lowest priority and limits for memory, threads and time. A heavy query or a crash takes no node with it.
- **The same question is answered once** for each state of the copy.
- **IDs are text**, as in the app. As 16 bytes they would make joins faster (see the prototype below), but every ID in a query and in an answer would have to be converted.

SQL from a tenant is code from a tenant, and DuckDB's own documentation says that its settings do not suffice against hostile SQL. So:

- A process has the file of one deployment, and neither the address of the database nor anything else of the node's environment.
- On Linux it is a user of its own for each deployment (when the node runs as root), sees no file outside its directory (Landlock), and cannot reach the network or start programs (seccomp).
- Only `SELECT` and `EXPLAIN` are run, and only for reading. External access is off, extensions cannot be loaded, the configuration is locked.
- macOS has only the last of these, and is for trying it out.

## Measured

A million made-up orders (346 MB in Postgres) on a laptop (Apple M5), with the node, Postgres and the load on the same machine, 24 December 2026:

- The first copy took 2 to 3 seconds.
- Counts, sums by status or by month of one customer, and one document by its ID took 0 to 50 ms.
- What was written, 1 to 10,000 documents, was in the copy after 4 to 5 seconds.
- **The app beside it**, with 150 reads and 50 writes a second, in ms from when a call was due:

| Beside the app | Reads p50 | p99 | Writes p50 | p99 |
|---|---|---|---|---|
| nothing | 2.8 | 6.0 | 3.4 | 8.4 |
| the first copy | 1.9 | 3.5 | 4.0 | 7.9 |
| the follower | 1.9 | 4.0 | 5.0 | 10.7 |
| the follower and 4 clients that group all orders without a pause (62 ms each) | 2.0 | 4.3 | 4.0 | 8.3 |

That is within what one run differs from another by.

`control-tests/analytics.mjs` checks about 100 things, on macOS and Linux: that the copy is what the app itself reads, after random writes, changes of the schema, `convex import --replace` and `kill -9`; keys, other tenants and hostile
SQL; two nodes beside each other.

The next two sections are from before it was built, from a prototype with 100 million orders. They are why it is made this way.

### Many people at once

The first design kept Parquet files in a bucket and laid the changes over them in every query. **It broke with 4 people.** The same table of 100 million made-up orders, on a rented server
with dedicated cores of an AMD Milan, 4 threads for each engine. Four questions (by month and status; cities by distinct customers; best 20 of 2 million customers; one week),
asked again without a pause:

| | Memory | 4 at once, a second | Median | 16 at once, a second | Median |
|---|---|---|---|---|---|
| Parquet with 1 million changes laid over it | 4 GB | 0.18 | 18.8 s | | |
| Parquet without changes | 4 GB | 0.21 | 15.5 s | | |
| DuckDB's own format | 8 GB | 0.59 | 5.9 s | | |
| **the same, IDs of customers as 16 bytes** | 8 GB | **0.79** | **4.0 s** | 0.84 | 15.7 s |
| ClickHouse, set up as its documentation advises, 1 million changes | 18 GB | 0.22 | 10.4 s | 0.33 | 41 s, and one failed for lack of memory |

People do not ask without a pause. So: each asks something of their own, with random periods (a week to the whole year), states and cities, reads for 5 to 25 seconds, and asks
again, while 1,000 changes arrive every 5 seconds. Without any cache or summary, 28 seconds each, distinct customers counted approximately:

| People | DuckDB, median | 95 % within | ClickHouse, median | 95 % within |
|---|---|---|---|---|
| 10 | 0.03 s | 0.7 s | 0.5 s | 3.0 s |
| 25 | 0.06 s | 1.1 s | 0.3 s | 3.4 s |
| 50 | 0.04 s | 0.9 s | 2.9 s | 18 s |
| 50, distinct customers counted exactly | 0.21 s | 4.3 s | | |
| 100 | 0.06 to 0.34 s | 0.6 to 3.7 s | | |
| 200 | 2.7 s | 5.8 s | | |
| 400 | 38 s | 44 s | | |
| 200 on two copies with 4 cores each | 0.06 and 0.11 s | 0.6 and 1.6 s | | |

- **100 people for 4 cores is the limit, and a second copy doubles it.** Beyond it the queue has to say so instead of letting everybody wait.
- **Changes go into the file in place:** 1,000 in about 0.2 s, up to 3 s with 100 people. Afterwards number, amounts, states and IDs of all documents were right.
- **Exact by default.** `approx_count_distinct` is off by 2.5 % on average and was by 11.5 % at worst, so whoever wants its speed has to ask for it.
- The file has 13.9 GB for 100 million documents, against 37 GB in Postgres, and fitted into memory here. The app did not run beside this test.

### The app beside it

An earlier test, with the Parquet design, had everything on one server with 8 cores and 32 GB: opencvx 0.1.2, its Postgres with the 100 million orders, and 300 reads and 100 writes a
second, a fifth of them for any order of all. Times in ms from when a call was due:

| Beside the app | Reads p50 | p99 | Writes p50 | p99 |
|---|---|---|---|---|
| nothing | 2.0 | 6.4 | 2.7 | 7.6 |
| the follower | 1.9 | 5.9 | 2.8 | 7.1 |
| the first copy | 4.0 | 13.5 | 5.3 | 16.3 |
| the follower and 16 clients without a pause, low priority | 4.0 | 11.4 | 5.6 | 14.3 |
| *1,200 reads and 500 writes a second:* nothing | 2.5 | 8.2 | 3.2 | 10.3 |
| *the same:* the follower and 4 clients without a pause, low priority | 7.0 | 33.3 | 10.4 | 40.2 |

- **Nothing was lost.** The follower was killed 16 times with `kill -9` while the app wrote 200 times a second. Then the copy and `docs` were the same, document by document.
- **The first copy** read 822,000 documents a second, 122 s for all. `list_snapshot`, page by page, reads 9,800, which would be almost three hours.
- **Following** through `document_deltas` read 18,500 changes a second, more than one deployment can commit.
- **Postgres itself** had not answered "by month and status" after 100 s.

### What others found

PostHog gave every customer a DuckDB with DuckLake and the protocol of Postgres, and [moved away from it](https://posthog.com/blog/moving-off-duckdb) in November 2026, at about 2 PB. What that means for us:

- **DuckLake's catalog** made some of their writes take more than three minutes. We need none: there is no lake.
- **The protocol of Postgres** was much harder to scale than HTTP, and each client needed fixes of its own. So HTTP comes first, and that protocol only if somebody needs it.
- **One machine runs one query**, and it has to be sized before the query comes. That holds for us too. A table that no longer fits on one node is the point to
  move to an engine that spreads a query over machines, such as ClickHouse or Trino. Their 2 PB are more than 100,000 times this table.

## Open

- **Not measured:** 100 million documents with what is built now, a file larger than the memory, many deployments with a copy each on one node, and real data.
- **Convex's SQL dialect is not public**, so nobody can say that both give the same answers.
- Summaries that are kept up to date, for tables where this is too slow, and a faster `list_snapshot`, which reads 9,800 documents a second.

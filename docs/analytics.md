# Analytics

Not built. This is goal 6 of [the plan](../PLAN.md): the design I propose, and the measurements it rests on, all of 24 December 2026.

## The problem

Convex is made for transactions: a function reads a few documents through an index. "Revenue by month", "which customers came
back" or a join of three whole tables does not fit into that. A query may read only so many documents, there is no `GROUP BY` and no join,
so people keep counters by hand or copy their data elsewhere.

Convex's own answer is `ctx.analytics.query(sql)` in actions, over a copy of the tables in the customer's bucket at Amazon. It is a prototype, and
the part that runs the SQL is not in the open-source backend. Here it says today that no export is set up, as there.

## What we want

- **SQL over all tables of a deployment**, read-only: joins, `GROUP BY`, window functions, dates.
- **For our customers, from their own code:** `ctx.analytics.query` in actions, and an HTTP request with a key of its own. They scan, count and join their data, and what they
  make of the answers, such as charts for their users, is theirs. We build no charts and no dashboards.
- **Whoever wants the data elsewhere** has the streaming export, which is there already (`list_snapshot` and `document_deltas`, for Fivetran, Airbyte or code of their own).
- **The app does not notice.** No analytics query runs on the tables that serve the app.
- **Many people at once**, and more of them with more nodes.
- **Nothing to set up** but a switch for each deployment.

Targets, proposed and not agreed, for 100 million documents and 4 cores for analytics: 100 people at work, 95 % of their answers within 4 s; the copy less than a minute
behind; on a server shared with the app, 99 % of the app's calls under 50 ms.

## Design

```
 commits ──► every node that does analytics follows the log ──► a DuckDB file on its own disk ──► a process beside the node ◄── actions, HTTP
```

- **A copy in columns on the node's disk**, one file for each deployment, in DuckDB's own format. It is a cache: it can be lost at any time and is made again from
  `docs`. No bucket, no list of files, no other service. So opencvx still needs Postgres and nothing else.
- **The first copy** reads `docs` in the order of the disk. It may see two versions of a document that changed just before, so following begins at the oldest commit that
  is kept, and the newest version counts.
- **Following** uses what `document_deltas` uses, `opencvx.store.changes`. Changes and the time up to which they reach go into the file in one transaction, so a crash loses and repeats nothing.
  Every answer says up to when it counts.
- **More people, more nodes.** Each has a copy of its own, so none waits for another. A new one asks Postgres for the first copy once.
- **A table is what it is now:** one row per document, in the order of its creation, without the deleted ones. A column for each top-level field, with its type from the schema; objects, arrays
  and mixed types are JSON. What does not fit its column goes into `_convex_rescued`, as in Convex's export, and never stops the copy.
- **IDs are 16 bytes**, not text, and shown as text. That goes for `_id` and for every field that the schema calls an ID.
- **DuckDB runs outside the node**, like the processes for Node.js actions, with low priority and a limit for memory, threads and time. A queue lets few queries of a
  deployment run at a time. A heavy query or a crash must not take a node and all its tenants with it.
- **The same question is answered once** for each state of the copy, however many people look at it.
- **Summaries** kept up to date are for later, for tables where this does not suffice.

## Many people at once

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

## The app beside it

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

## What others found

PostHog gave every customer a DuckDB with DuckLake and the protocol of Postgres, and [moved away from it](https://posthog.com/blog/moving-off-duckdb) in November 2026, at about 2 PB. What that means for us:

- **DuckLake's catalog** made some of their writes take more than three minutes. We need none: there is no lake.
- **The protocol of Postgres** was much harder to scale than HTTP, and each client needed fixes of its own. So HTTP comes first, and that protocol only if somebody needs it.
- **One machine runs one query**, and it has to be sized before the query comes. That holds for us too. A table that no longer fits on one node is the point to
  move to an engine that spreads a query over machines, such as ClickHouse or Trino. Their 2 PB are more than 100,000 times this table.

## Tenancy

SQL from a tenant is code from a tenant. DuckDB's own documentation says that its settings do not suffice against hostile SQL, so:

- A process serves one deployment and sees only that one's file. It has no network and no address of the main database.
- External access is off, extensions cannot be loaded, the configuration is locked.
- Keys for analytics are read-only, can be revoked, and are good for one deployment. They can leave out tables and fields, such as those with passwords or tokens.
- The disk that a deployment's copy may take has a limit. Copies that nobody has asked for in a while are deleted.

## Steps

1. **The copy and an HTTP request** that takes SQL, with limits, a queue and keys.
2. **`ctx.analytics.query`** with the answer that Convex gives: `columns`, `rows`, `stats`, and parameters written `:name`. While analytics is off, the
   answer stays what it is now, because the checks compare it. Convex's SQL dialect is not public, so equal results cannot be proven.
3. **A faster first copy for the streaming export:** `list_snapshot` reads 9,800 documents a second, where reading in the order of the disk gave 822,000.

## Open

- **Not measured:** the first copy straight from `docs` into DuckDB's format (its halves were), this design beside the app, a file larger than the memory, many deployments with a copy each on
  one node, ARM servers, and real data. The first step has to begin with these.
- Whether tenants get it without being asked. I propose off, with a switch: the copy takes disk, and a customer's data is then in one more place.
- How to write a component's tables. I propose `"component/path".table`, as Convex does.
- A field whose type changes, and tables that `convex import --replace` exchanges.

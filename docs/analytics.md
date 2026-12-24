# Analytics

Not built. This is goal 6 of [the plan](../PLAN.md): the design I propose, and what it rests on.

## The problem

Convex is made for transactions: a function reads a few documents through an index. "Revenue by month", "which customers came
back" or a join of three whole tables does not fit into that. A query may read only so many documents, there is no `GROUP BY` and no join,
so people keep counters by hand or copy their data elsewhere.

Convex's own answer is `ctx.analytics.query(sql)` in actions, over a copy of the tables in the customer's bucket at Amazon. It is a prototype, and
the part that runs the SQL is not in the open-source backend. Here it says today that no export is set up, as there.

## What we want

- **SQL over all tables of a deployment**, read-only: joins, `GROUP BY`, window functions, dates.
- **From where people work:** a page in the dashboard, an HTTP request, `ctx.analytics.query` in actions, and a **data link**, an address with a
  key of its own that Metabase, Grafana or a notebook connects to.
- **The app does not notice.** No analytics query runs on the tables that serve the app.
- **Nothing to set up** but a switch for each deployment.

Targets, proposed and not agreed: the copy is less than a minute behind; a `GROUP BY` over a million documents takes less than a second; commits
get at most 5 % slower while it runs.

## Why a copy in columns, and not SQL on our Postgres

Measured on 24 December 2026 on a laptop that was also doing other things: a million made-up orders of about 500 bytes, a fifth of them changed once, and
5,000 customers. In Postgres in the layout of our table `docs`; in DuckDB 2.0.1 (4 threads, 1 GB) from Parquet files on disk. The median of three runs:

| | Postgres | Columns |
|---|---|---|
| Revenue by month and status | 1,680 ms | 12 ms |
| Revenue by plan, a join | 2,154 ms | 7 ms |
| Top 10 cities by distinct customers | 1,951 ms | 5 ms |
| Size | 758 MB | 76 MB |

Making the copy took 3 seconds. Made-up data repeats itself, so real data will gain less. The reason stays the same: Postgres has to find the
latest version of every document and parse all of its JSON, and it does so with the processor and the memory that the app's commits need.

## Design

```
 commits ──► a node follows the log ──► Parquet in the bucket ──► DuckDB, a process of its own ◄── dashboard, HTTP, actions, data link
                                        list of files in Postgres
```

- **Following** uses what `document_deltas` uses already: a snapshot page by page (`opencvx.store.table_page`), then
  `opencvx.store.changes`. How far it got is a row in Postgres, changed in the same transaction as the list of files. So any node can take over, and
  nothing is there twice or missing.
- **The copy holds nothing of its own.** If it is lost or too far behind, it is made again from `docs`.
- **A table is what it is now:** one row per document, deleted ones gone. A column for each top-level field, with its type from the schema; objects, arrays
  and mixed types are JSON. What does not fit its column goes into `_convex_rescued`, as in Convex's export, and never stops the copy.
- **Files and their list:** DuckLake, whose list of files lives in a Postgres database, which we have. It is DuckDB's own format and handles changes, deletions and
  merging small files. To be tried first; the alternative is a list of our own.
- **Where the files go:** to the bucket that `OPENCVX_S3_BUCKET` names. Without one, to a directory, which is enough for one machine only.
- **DuckDB runs outside the node**, started by it like the processes for Node.js actions, with a limit for memory, threads and time. A heavy query or a crash
  must not take a node and all its tenants with it.

## Tenancy

SQL from a tenant is code from a tenant. DuckDB's own documentation says that its settings do not suffice against hostile SQL, so:

- A process serves one deployment and is given only that one's files. It gets no key for the bucket and no address of the main database.
- External access is off, extensions cannot be loaded, the configuration is locked. The process has no network.
- Keys for the data link are read-only, can be revoked, and are good for one deployment. They can leave out tables and fields, such as those with passwords or tokens.

## Steps

1. **Try it out** (nothing is merged): follow a real deployment into DuckLake, change and delete documents, kill it in the middle, and compare with `docs`.
   This decides on the format and measures the delay and the cost for commits.
2. **The copy and an HTTP request** that takes SQL, with limits and keys.
3. **The page in the dashboard:** an editor, the tables and their columns, a result as table or chart, saved queries, CSV.
4. **`ctx.analytics.query`** with the answer that Convex gives: `columns`, `rows`, `stats`, and parameters written `:name`. While analytics is off, the
   answer stays what it is now, because the checks compare it. Convex's SQL dialect is not public, so equal results cannot be proven.
5. **The data link** in the protocol of Postgres, because nearly every tool speaks it. The largest step, so it comes when the others are in use.

## Open

- Whether tenants get it without being asked. I propose off, with a switch: the copy costs storage and a customer's data is then in one more place.
- How to include a component's tables. I propose `"component/path".table`, as Convex does.
- Rows that a table lost through `convex import --replace`, and a field whose type changes. Both belong to step 1.

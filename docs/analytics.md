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

## The four ways, compared

Measured on 24 December 2026 on the same laptop with 4 threads for each engine: made-up orders of about 125 MB per million as Parquet. The two queries that
all of them ran, "by month and status" and "top cities by distinct customers":

| | Postgres, as today | Parquet and DuckDB | ClickHouse, a server of its own |
|---|---|---|---|
| 1 million | 1.7 to 2.0 s | 11 and 14 ms | |
| 3 million | 13.9 and 14.6 s, longer than the 10 s a statement may take | | |
| 10 million | | 77 and 100 ms | 343 and 568 ms, latest versions only |
| 10 million, 100,000 changes not tidied up yet | | 186 and 212 ms | |
| 10 million, 1, 4 and 16 clients | | 14, 18 and 19 queries a second | 2.3 and 1.3 a second; 16 clients went over the 3 GB it was given |

ClickHouse was not tuned, and somebody who knows it will get more. The rows for Postgres are of two test tables that differ a little. With 30 million, DuckDB took 0.2 to 0.9 s, but
the laptop was busy. **Not measured:** more than 30 million, a bucket across the network, ARM servers, and what following costs the commits.

Cost per month for 100 million documents (12.5 GB as Parquet, twice that while tidying up), with list prices of 24 December 2026:

| | What is paid | Per month |
|---|---|---|
| Convex's way: export to Amazon, SQL by Athena | $5 per TB read. 10 charts, each asked once a minute, 8 hours a day, are 144,000 queries of 4.3 GB | about $3,100; a few cents for a few queries |
| ClickHouse Cloud, the smallest | $0.218 an hour while it runs, 8 GB of memory | about $160 |
| ClickHouse on our own servers | a server that has to be backed up, and three of them to survive the loss of one | $13 to $40 |
| Parquet in Cloudflare R2 and DuckDB | storage $0.0185 per GB, new files $4.50 per million; perhaps one more server | $0.30, and $15 for 100 tables that change every minute; the server $13 |

- **Not storage costs money, but freshness**: every table that changed gets a new file each time. The same 100 tables every 10 seconds cost $112, every 10 minutes
  nothing. So the pause is a setting, and one minute to begin with.
- **It fits goal 2:** the files are in the bucket and the list in Postgres, so any node can answer, and more nodes answer more queries. ClickHouse keeps its data itself.
- **It fits goal 3:** a deployment that nobody asks costs its storage only.
- **Its limit:** one query runs on one machine. I expect that to be comfortable up to about 100 million documents in a table, which is not measured. Beyond
  that ClickHouse can read the same Parquet files, so nothing is lost by beginning this way.

## Design

```
 commits ──► a node follows the log ──► Parquet in the bucket ──► DuckDB, a process of its own ◄── dashboard, HTTP, actions, data link
                                        list of files in Postgres
```

- **Following** uses what `document_deltas` uses already: a snapshot page by page (`opencvx.store.table_page`), then
  `opencvx.store.changes`. How far it got is a row in Postgres, changed in the same transaction as the list of files. So any node can take over, and
  nothing is there twice or missing.
- **The copy holds nothing of its own.** If it is lost or too far behind, it is made again from `docs`.
- **Changes are added, not merged at once.** Each pause writes one small file with the new versions of a table. A query reads the settled files and
  puts the new versions in place of the old ones. Convex's export does it like that too. Merging 500 changes to any documents at once took 48 ms with 1 million
  documents and 368 ms with 10 million, so it gets worse as a table grows. Adding them took 3 and 6 ms.
- **Tidying up** makes few large files of many small ones and drops old versions, when the new ones are about a tenth of the table. It rewrites the files that
  hold a changed document, for 10 million documents a matter of seconds.
- **A table is what it is now:** one row per document, deleted ones gone. A column for each top-level field, with its type from the schema; objects, arrays
  and mixed types are JSON. What does not fit its column goes into `_convex_rescued`, as in Convex's export, and never stops the copy.
- **The list of files** is a table of our own with a column `dep`. I first proposed DuckLake, which works, but has 30 tables for each catalog: 300,000 for 10,000
  deployments. One catalog for all of them would break the rule that every statement filters on `dep`. Iceberg, which Convex writes, keeps its list in the
  bucket, which takes about three more files for each change, and nobody here needs to read it from outside.
- **Where the files go:** to the bucket that `OPENCVX_S3_BUCKET` names, and what was read stays on the node's disk as a cache. Without one, to a directory, which is enough for one machine only.
- **DuckDB runs outside the node**, started by it like the processes for Node.js actions, with a limit for memory, threads and time. A heavy query or a crash
  must not take a node and all its tenants with it.

## Tenancy

SQL from a tenant is code from a tenant. DuckDB's own documentation says that its settings do not suffice against hostile SQL, so:

- A process serves one deployment and is given only that one's files. It gets no key for the bucket and no address of the main database.
- External access is off, extensions cannot be loaded, the configuration is locked. The process has no network.
- Keys for the data link are read-only, can be revoked, and are good for one deployment. They can leave out tables and fields, such as those with passwords or tokens.

## Steps

1. **Try it out** (nothing is merged): follow a deployment, change and delete documents, kill it in the middle, and compare with `docs`.
   This measures what is missing above: the delay, the cost for commits, a real bucket and 100 million documents.
2. **The copy and an HTTP request** that takes SQL, with limits and keys.
3. **The page in the dashboard:** an editor, the tables and their columns, a result as table or chart, saved queries, CSV.
4. **`ctx.analytics.query`** with the answer that Convex gives: `columns`, `rows`, `stats`, and parameters written `:name`. While analytics is off, the
   answer stays what it is now, because the checks compare it. Convex's SQL dialect is not public, so equal results cannot be proven.
5. **The data link** in the protocol of Postgres, because nearly every tool speaks it. The largest step, so it comes when the others are in use.

## Open

- Whether tenants get it without being asked. I propose off, with a switch: the copy costs storage and a customer's data is then in one more place.
- How to include a component's tables. I propose `"component/path".table`, as Convex does.
- Rows that a table lost through `convex import --replace`, and a field whose type changes. Both belong to step 1.

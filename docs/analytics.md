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

Targets, proposed and not agreed: the copy is less than a minute behind; a `GROUP BY` over a million documents takes less than a second; on a server
that analytics shares with the app, 99 % of the app's calls stay under 50 ms while it runs.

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
the laptop was busy. The next section has 100 million. **Not measured:** more than that, a bucket across the network, and ARM servers.

Cost per month for 100 million documents (12.5 GB as Parquet, as expected before they were measured, twice that while tidying up), with list prices of 24 December 2026:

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
- **Its limit:** one query runs on one machine. At 100 million documents that is good for single questions, and for many people at once only with summaries.
  ClickHouse can read the same Parquet files, so nothing is lost by beginning this way.

## 100 million documents, under load

Measured on 24 December 2026 on one rented server with everything on it (8 dedicated virtual cores of an AMD Milan, 32 GB): opencvx 0.1.2 from the installer, its Postgres, a table of
100 million made-up orders (37 GB and a 5.6 GB index), the app's load, and a prototype of what is described below. The rows were put into `docs` directly, without their
entries in `idx`. Postgres did not archive its log. The app's calls came at a fixed rate through the load balancer, 300 reads and 100 writes a second, a fifth of
them for any of the 100 million; times in ms, from when a call was due.

| Beside the app | Reads p50 | p99 | Writes p50 | p99 |
|---|---|---|---|---|
| nothing | 2.0 | 6.4 | 2.7 | 7.6 |
| the follower | 1.9 | 5.9 | 2.8 | 7.1 |
| the first copy | 4.0 | 13.5 | 5.3 | 16.3 |
| the follower and 4 analytics clients | 5.8 | 17.8 | 7.2 | 20.9 |
| the same with low priority | 4.0 | 11.7 | 5.6 | 13.9 |
| the same with 16 clients | 4.0 | 11.4 | 5.6 | 14.3 |
| tidying up 10 million changes, low priority | 3.5 | 10.6 | 4.6 | 11.8 |
| *1,200 reads and 500 writes a second:* nothing | 2.5 | 8.2 | 3.2 | 10.3 |
| *the same:* the follower and 4 clients, low priority | 7.0 | 33.3 | 10.4 | 40.2 |

No call failed but for orders that the test itself had deleted. Low priority is `CPUWeight=10`, `IOWeight=10`, and at most 6 GB of memory.

- **Nothing was lost.** The follower was killed 16 times with `kill -9` while the app wrote 200 times a second. Then number, amounts, states and IDs of all documents
  were the same in the copy and in `docs`, and again after the busiest run.
- **The first copy** took 122 s and made 8 GB. It reads in the order in which rows lie on the disk. `list_snapshot`, page by page, read 9,800 documents a second, which would be
  almost three hours.
- **Following** through `document_deltas` read 18,500 changes a second, more than one deployment can commit.
- **Tidying up** 10 million changes, spread over the whole table, took 100 s and wrote 8 GB again.

Seconds for one question at a time, 4 threads and 4 GB, the second of two runs:

| | DuckDB, tidy | 1 million changes | 10 million changes | ClickHouse, 1 million changes |
|---|---|---|---|---|
| By month and status | 1.0 | 1.8 | 2.4 | 4.1 |
| Cities by distinct customers | 5.1 | 6.5 | 7.2 | 14.3 |
| Best 20 of 2 million customers | 1.3 | 1.8 | 2.5 | 4.6 |
| One week only | 0.06 | 0.13 | 0.65 | 0.08 |

Joins with 2 million customers, "who came back", a search through all texts and a sort of everything took 3 to 6 s. Postgres had not answered the first question after 100 s.
ClickHouse was not tuned and had 8 GB.

**Many people at once are the problem.** These four questions, asked again and again:

| | a second | median |
|---|---|---|
| DuckDB, 4 clients | 0.2 | 14 s |
| DuckDB, 16 clients | 0.2 | 56 s |
| ClickHouse, 4 clients | 0.2 | 16 s |
| ClickHouse, 16 clients | 0.2 | 64 s, and 2 failed for lack of memory |
| DuckDB from a summary by day, status and city, 16 clients | 190 | 0.08 s |

Another engine does not change that; the summary, which took 3 s to make, does. The design follows from it:

1. **Summaries** that are kept up to date, for what dashboards show. Without them a table of this size is for single questions.
2. **The same question is answered once** for each state of the copy, however many people look at it.
3. **A queue:** few queries at a time for each deployment, each with a limit for its time, and low priority against the app.
4. **IDs also as 16 bytes.** To find changed documents by the text of their ID took up to 10 s where the bytes took 1.9.
5. **The files stay on the node's disk.** A question reads 0.7 to 2.3 GB of columns, too much to fetch from a bucket every time.

## Design

```
 commits ──► a node follows the log ──► Parquet in the bucket ──► DuckDB, a process of its own ◄── dashboard, HTTP, actions, data link
                                        list of files in Postgres
```

- **Following** uses what `document_deltas` uses already, `opencvx.store.changes`. The first copy reads `docs` in the order of the disk. It may see two versions of a
  document that changed just before, so following begins at the oldest commit that is kept, and the newest version counts. How far it got is a row in Postgres, changed in the same transaction as the list of files. So any node can take over, and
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

1. **Try it out:** done with made-up data, see above. Still to be measured: a real bucket, and changes of a field's type.
2. **The copy and an HTTP request** that takes SQL, with limits, a queue, keys, and summaries.
3. **The page in the dashboard:** an editor, the tables and their columns, a result as table or chart, saved queries, CSV.
4. **`ctx.analytics.query`** with the answer that Convex gives: `columns`, `rows`, `stats`, and parameters written `:name`. While analytics is off, the
   answer stays what it is now, because the checks compare it. Convex's SQL dialect is not public, so equal results cannot be proven.
5. **The data link** in the protocol of Postgres, because nearly every tool speaks it. The largest step, so it comes when the others are in use.

## Open

- Whether tenants get it without being asked. I propose off, with a switch: the copy costs storage and a customer's data is then in one more place.
- How to include a component's tables. I propose `"component/path".table`, as Convex does.
- Rows that a table lost through `convex import --replace`, and a field whose type changes. Both belong to step 1.

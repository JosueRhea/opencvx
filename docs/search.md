# Text and vector search

What decides the results of the reference (its behaviour, found by reading and by the scenarios in
`conformance/scenarios/search.mjs`), how opencvx gets the same ones, and where the limits are.

## Text search in the reference

**Words.** A text is cut at every character that is neither alphabetic nor a number in Unicode's sense.
Words of 32 bytes and more are dropped; the length is measured before the case changes. The rest becomes lower
case one character at a time, so there is no special final sigma, and U+0130 is the only letter that becomes
two characters. No stemming, no stop words, no tolerance for typing errors.

**Query.** Only the first 16 words count. The last one also stands for every word that begins with it, if the
client is `convex` 1.6.1000 or newer. A match by prefix alone weighs half. A search has at most 64 terms: the filters
and the exact words first, then the words that begin with the last one, in the order of their bytes. An empty text
finds nothing, and says so before anything else is checked.

**Filters.** At most 8, all of which must hold. The same field and value twice finds nothing: the reference counts how
many different filter terms a document has and compares with the number of conditions.

**Score.** BM25 with k1 = 1.2 and b = 0.75 in 32-bit floats. The length of a text is rounded down to one byte's
worth: exact up to 40 words, three significant bits after that. The number of documents includes those without the
field. The average length is the number of all words over the number of all documents.

**Order.** Score, then creation time, then ID, each from high to low. At most 1024 documents are found. Whoever reads
on gets an error, also a page of more than 1024. A page suggests a split at 768. `maximumRowsRead` is ignored.

**Errors** about the index or the filters come at the first read, not when the query is built. Those about malformed
arguments come at once.

## Vector search in the reference

Only actions have it, and it sees the latest commit. Vectors are 32-bit floats and brought to length one (a
squared length under the float epsilon stays as it is), so the dot product is the cosine. Results are ordered by score,
then ID, from high to low; what is not a number comes first and is shown as `null`. The limit is 10 unless given,
0 to 256. Filters are `q.eq` under any nesting of `q.or`: one match is enough, 64 different values at most.
Documents whose vector is missing, has other dimensions or holds anything but floats are not in the index.
The checks come in this order: malformed request, names, table (a missing one has no results), index, more than 4096 numbers,
limit, filter fields, number of filter values, dimensions.

## How opencvx does it

**Storage.** The table `search` has one row for each change of a document in each text or vector index:
`(dep, ix, ts, id)` and a body. The body is all that the index needs: for a text its different words with their counts, for a
vector the numbers at length one, for both a hash of each filter field. It is empty when the document left the index.
Rows are written by the statement that writes the document, so they are as atomic and as versioned as it is.
The body is made before the deployment's lock is taken; under the lock there is one insert.

This is a list by document and not one by term. An inverted table would cost a commit one row per word: a text of
100,000 words would hold the lock for all of them, and a common word would still mean reading a large part of the index.

**Reading.** A node keeps whole indexes in memory: words with their documents, or blocks of vectors. Each version has the
timestamps between which it holds, so one copy serves all snapshots. A search first brings the copy to its snapshot with
the rows after the last timestamp it knows. Housekeeping deletes rows, so when the floor has passed what the copy knows,
it is loaded again. Losing a copy costs time and nothing else. All copies of a node share 1 GB, the longest
unused goes first. An index that does not fit alone is read from Postgres for each search: slow and correct.

**Own writes.** A mutation's own documents form a small index of their own. The search leaves out the stored version of every
document the mutation wrote and counts both parts together, statistics included.

**What a search depends on.** The commit log has an entry for each word that a changed document had or has, under the
index's number with the top bit set. A search reads the entries of its words, a range for the prefix, and the documents
it returned. So a subscription runs again when a document with one of its words is written, changed or deleted, and
not for other writes to the table. If a transaction changes more than 4096 different words, it writes one entry that every
search in the index reads. Two choices follow:

- A document that shares only a filter value with the search does not run it again. The reference does run it then. The
  result is the same either way.
- A write without a common word shifts the statistics and could swap two results with nearly equal scores. As in the reference,
  that shows only when the query runs next.

Vector searches happen in actions, which nothing reruns, so vector indexes leave nothing in the log.

**Vectors** are compared one by one, exactly, with four lanes of four numbers: the reference's order of
additions on ARM, so the scores agree to the last bit. No native code is needed.

**Builds and drops** are chores of `src/store/chores.blood`: pages of documents, each page one statement, continued by
any node. Commits write to an index from the moment it exists; it answers once it is filled.

## What cannot be the same

- **Statistics after compaction.** The reference counts exactly in memory. Once it has moved an index to
  segments on disk it estimates the effect of deleted documents. Opencvx always counts exactly.
- **Dead words in the 64 terms.** The reference's words of deleted documents keep taking places among the 64 until
  compaction. `lower case` in `searchCharacters` once searched for `zi̇z`, whose last word is `z`: among the same documents, the reference
  found document 317 when that scenario ran almost alone and did not when others had run before. Opencvx counts only words in use. The
  scenario now avoids it.
- **Large vector indexes.** The reference searches segments approximately. Opencvx is exact, so it can find neighbours that
  the reference misses.
- **The last bits of a score.** On other processors the reference adds in another number of lanes. For
  texts it adds the terms in the order of internal numbers; two orders can differ in the last bit, which matters only
  between results that are equal otherwise.
- **Speed of writes.** The reference refuses more than about 4 MiB/s. Opencvx does not.
- **Unicode.** Blood knows Unicode 18, the reference 17. `words.blood` lists what is new and treats it as the reference
  does. The list has to go when the reference moves on.

## Speed and limits

`node conformance/search-perf.mjs [PORT] [TEXTS] [VECTORS]`, on a machine with 10 cores that five other agents were using.
Times are those of whole requests over HTTP.

| | p50 | p99 |
|---|---|---|
| 100,000 texts of 40 words, three words, one of them a prefix | 2.9 ms | 14 ms |
| the same with a filter | 2.7 ms | 9 ms |
| the same right after a write to the table (with the write) | 6 ms | 20 ms |
| the same, 8 clients: 291 searches/s | 21 ms | 140 ms |
| 20,000 vectors of 1536 | 4.8 ms | 13 ms |
| the same with a filter that a tenth passes | 5.3 ms | 12 ms |
| the same, 8 clients: 283 searches/s | 22 ms | 97 ms |
| 100,000 vectors of 1536 | 15 ms | 30 ms |
| the same with the filter | 8 ms | 14 ms |
| the same, 8 clients: 96 searches/s | 31 ms | 56 ms |

An action that does nothing takes 1.1 ms. A document of 100,000 words commits in 33 ms, JavaScript included.

- **First search.** A node loads an index when somebody first searches it: 1.3 s for 100,000 texts, 0.6 s for 20,000
  vectors, 5 to 6 s for 100,000. The same happens when an index was written to and
  not searched for longer than old versions are kept, which is 4 minutes.
- **Size.** 1 GB holds about 160,000 vectors of 1536 numbers. Beyond that every search reads all of it from Postgres, at
  the speed of a load, which no application will want.
- **One at a time.** The searches of one index on one node wait for each other, because the copy is behind a mutex. More nodes
  give more searches. While an index loads, its searches hold their threads, and enough of them delay the other tenants of
  that node.

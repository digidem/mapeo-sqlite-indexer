# Performance

Indexing is a bottleneck on phones, so this is what the profiles show and what
a consumer (comapeo-core) can do about it. Numbers are from `npm run bench` on
an Apple M2 Pro with Node 24: documents shaped like CoMapeo observations, in a
database file with write-ahead logging. None of this has been measured on a
phone yet, so treat the ratios as a guide to what to measure there.

One thing does not carry over from a Mac by default: macOS answers a request
to flush to disk without really flushing to the drive, where Android does
flush. The `FULLFSYNC=1` option of the benchmark makes macOS flush for real.

## Where the time goes

Across the benchmark's scenarios, about 60% of the time is SQLite committing
transactions: writing every changed page to the write-ahead log. Around 20% is
binding and writing the document row, about 15% is the reads and backlink
writes, and the JavaScript in this package is around 1%.

The cost of a commit depends on how many pages changed. Document ids are random,
so each new document lands on a different page of the primary key index, and
small batches write the same pages again and again.

## What a consumer can do

In rough order of effect:

1. **Index more documents per transaction.** Each commit rewrites the pages it
   touched, so fewer, larger commits write less. Going from batches of 100 to
   1,000 indexes new documents about 60% faster (45,000 to 73,000 per second),
   and about twice as fast with real flushes (see the table below); batches of
   10 are about 30% slower. `batch()` is a better-sqlite3 transaction, so calls
   made inside an outer `db.transaction()` join it rather than committing
   separately. If one incoming batch is split by document type across several
   indexers, wrapping those calls in one outer transaction means one commit,
   not one per type.
2. **Create the backlinks table `WITHOUT ROWID`.** It then needs one b-tree
   where an ordinary table needs two. Measured at 5–10% for edits, and within
   noise for new documents, which write no backlinks. An existing table has to
   be recreated to change this.
3. **Avoid extra indexes on the document table** unless queries need them: each
   one is more pages to write per document.
4. **Leave `PRAGMA synchronous` alone.** better-sqlite3 is built to use `NORMAL`
   in write-ahead mode, where SQLite's own default is `FULL`. `NORMAL` flushes
   at checkpoints, not on every commit. Setting `FULL` costs a flush per commit.

New documents indexed per second, with real disk flushes (`FULLFSYNC=1`):

| `synchronous`                 | Batches of 100 | Batches of 1,000 |
| ----------------------------- | -------------- | ---------------- |
| `NORMAL` (the default in WAL) | 33,600         | 68,300           |
| `FULL`                        | 12,300         | 53,300           |

`WITHOUT ROWID` is not a clear win for the document table itself: SQLite
recommends it only for small rows, and CoMapeo documents are not small.

## What this package does

- New heads are written with an upsert, which updates the row in place. Earlier
  versions used `REPLACE`, which deletes the row and inserts a new one, touching
  the primary key index twice. This is the source of most of the gain for edits.
- A document that is already indexed is skipped without writing.
- Statements are prepared once and bound by position.

## Measuring

```sh
npm install --prefix bench   # once: installs the previous release to compare
npm run bench                # 20000 docs, batches of 100, 7 runs
npm run bench -- 50000 1000 5
FULLFSYNC=1 SYNCHRONOUS=FULL npm run bench
node --cpu-prof bench/index.js
```

Differences of a few percent between runs are noise.

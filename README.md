# @comapeo/sqlite-indexer

[![npm version](https://img.shields.io/npm/v/@comapeo/sqlite-indexer.svg)](https://www.npmjs.com/package/@comapeo/sqlite-indexer)
[![CI](https://github.com/digidem/mapeo-sqlite-indexer/actions/workflows/test.yml/badge.svg)](https://github.com/digidem/mapeo-sqlite-indexer/actions/workflows/test.yml)
[![codecov](https://codecov.io/github/digidem/mapeo-sqlite-indexer/graph/badge.svg)](https://codecov.io/github/digidem/mapeo-sqlite-indexer)

Index CoMapeo documents in a [SQLite](https://sqlite.org/) database.

CoMapeo stores every edit of a document as a new version that links to the
version(s) it replaces, so the versions of one document form a graph. Two
devices can edit the same version while offline, which leaves the document with
more than one latest version: it is "forked".

This indexer takes versions in any order and keeps one row per document in a
SQLite table: the "head" (the latest version), with the version ids of any other
forks in a `forks` column. When a document is forked, the head is the fork with
the latest `updatedAt`. All other querying is then done with SQLite.

For how it works and its known limitations see
[docs/how-it-works.md](docs/how-it-works.md). For getting the most speed out of
it see [docs/performance.md](docs/performance.md).

Previously published as `@mapeo/sqlite-indexer`.

## Installation

```sh
npm install @comapeo/sqlite-indexer better-sqlite3
```

[`better-sqlite3`](https://github.com/WiseLibs/better-sqlite3) is a peer
dependency. Requires Node 24 or later.

## Usage

```js
import { SqliteIndexer } from '@comapeo/sqlite-indexer'
import Database from 'better-sqlite3'

const db = new Database(':memory:')

db.exec(`
  CREATE TABLE docs (
    docId TEXT PRIMARY KEY NOT NULL,
    versionId TEXT NOT NULL,
    links TEXT NOT NULL,
    forks TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    name TEXT
  );
  CREATE TABLE backlinks (versionId TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;
  CREATE TABLE forks (
    docId TEXT NOT NULL,
    versionId TEXT PRIMARY KEY NOT NULL,
    links TEXT NOT NULL,
    forks TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    name TEXT
  );
`)

const indexer = new SqliteIndexer(db, {
  docTableName: 'docs',
  backlinkTableName: 'backlinks',
  forkTableName: 'forks',
})

indexer.batch([
  { docId: 'A', versionId: '1', links: [], updatedAt: '2026-01-01', name: 'a' },
  {
    docId: 'A',
    versionId: '2',
    links: ['1'],
    updatedAt: '2026-01-02',
    name: 'b',
  },
  {
    docId: 'A',
    versionId: '3',
    links: ['1'],
    updatedAt: '2026-01-03',
    name: 'c',
  },
])

db.prepare('SELECT * FROM docs').all()
// [{
//   docId: 'A',
//   versionId: '3',
//   links: '["1"]',
//   forks: '["2"]',
//   updatedAt: '2026-01-03',
//   name: 'c'
// }]
```

## Tables

The indexer does not create tables. It needs three, and checks them when it is
constructed.

A table for the documents, with at least these columns. Add a column for every
other document property you want to query:

```sql
CREATE TABLE docs (
  docId TEXT PRIMARY KEY NOT NULL,
  versionId TEXT NOT NULL,
  links TEXT NOT NULL,     -- JSON array of version ids
  forks TEXT NOT NULL,     -- JSON array of version ids
  updatedAt TEXT NOT NULL
)
```

A table with a single column, which records every version that another version
links to:

```sql
CREATE TABLE backlinks (versionId TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID
```

A table for the documents listed in `forks`, with the same columns as the
documents table, but keyed by `versionId`:

```sql
CREATE TABLE forks (
  docId TEXT NOT NULL,
  versionId TEXT PRIMARY KEY NOT NULL,
  links TEXT NOT NULL,
  forks TEXT NOT NULL,
  updatedAt TEXT NOT NULL
)
```

Each document type needs its own three tables and its own indexer.

## API

### `new SqliteIndexer(db, options)`

- `db`: a `better-sqlite3` `Database`.
- `options.docTableName`: name of the table for the indexed documents.
- `options.backlinkTableName`: name of the backlinks table.
- `options.forkTableName`: name of the forks table.
- `options.getWinner` (optional): `(existing, incoming) => existing | incoming`,
  which chooses the head when a document is forked. It must return one of its
  two arguments, and must be a consistent order: the same choice whatever order
  the arguments are in, and if it prefers a to b and b to c, it prefers a to c.
  `existing` is always a head or fork already in the tables, and it only has
  the properties `docId`, `versionId`, `links`, `forks` and `updatedAt`,
  whatever other columns the table has. `incoming` is the document passed to
  `batch()`, or another stored fork. Defaults to
  [`defaultGetWinner`](#defaultgetwinnerdoca-docb).

Throws if any table is missing or does not have the columns described above.

### `indexer.batch(docs)`

Index an array of documents in one transaction. Each document needs:

- `docId: string`: the same for every version of a document.
- `versionId: string`: unique to this version.
- `links: string[]`: the `versionId`s of the versions this one replaces. Empty
  for the first version.
- `updatedAt: string`: used to choose the head of a forked document. Strings are
  compared as they are, so use a format that sorts by time, such as ISO 8601 in
  UTC.

Documents can arrive in any order, across any number of batches, and it does no
harm to index the same document twice. A version that is already indexed is not
written again, so to re-index after changing what is written for a version (a
new column, say), call `deleteAll()` first.

Every other property with a matching column is written to it: booleans as `1` or
`0`, arrays and objects as JSON. A property that is `null` or missing gets the
column's default. Properties without a column are ignored.

Larger batches are much faster than small ones: see
[docs/performance.md](docs/performance.md).

### `indexer.isLinked(versionId)`

Returns `true` if an indexed document links to `versionId`, which means that
version is not a head.

### `indexer.deleteAll()`

Delete everything from all three tables, to index again from scratch.

### `defaultGetWinner(docA, docB)`

Returns the document with the later `updatedAt`, or if they are equal, the one
with the greater `versionId`.

## Benchmarks

`npm run bench` (after `npm install --prefix bench`) indexes documents shaped
like CoMapeo observations and compares the working tree with the last version
published as `@mapeo/sqlite-indexer`. Documents indexed per second, in batches
of 100, on Node 24 and an Apple M2 Pro:

| Scenario                              | v1.0.2  | Now     | Change |
| ------------------------------------- | ------- | ------- | ------ |
| New docs, no edits                    | 40,400  | 43,500  | +8%    |
| 4 edits per doc, oldest first         | 44,200  | 64,700  | +46%   |
| 4 edits per doc, newest first         | 112,000 | 122,600 | +10%   |
| 3 forks per doc                       | 48,500  | 70,100  | +45%   |
| Index, then index the same docs again | 51,300  | 102,200 | +99%   |

Differences under 10% are within the noise between runs.

## License

MIT

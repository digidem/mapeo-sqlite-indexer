# How it works

## The model

Every edit of a CoMapeo document is a new version with its own `versionId`. A
version's `links` are the versions it replaces, so the versions of one `docId`
form a graph that only grows:

```
1 ◄── 2 ◄── 4        2 and 3 both edit 1 (a fork); 4 merges them
▲           │
└──── 3 ◄───┘
```

A **head** is a version that no other version links to. A document with more
than one head is **forked**. The indexer's job is to keep, for each `docId`, one
row holding a head, and the ids of the other heads in that row's `forks` column.

Versions arrive in any order, because they are read from several append-only
logs (hypercores) that sync independently. A version can arrive before the
versions it links to, and those may never arrive at all.

## What is stored

| Table     | Holds                                                                                           |
| --------- | ----------------------------------------------------------------------------------------------- |
| docs      | One row per `docId`: the head, plus `forks`, a JSON array of the version ids of the other heads |
| backlinks | Every version id that an indexed version links to                                               |

The backlinks table is how the indexer knows a version is not a head, including
when that version arrives after the version that replaced it.

## Indexing one version

For each document in a batch (`#batch` in `index.js`):

1. Read the row for its `docId`, if there is one.
2. Add each of its `links` to backlinks, and remove them from the row's `forks`:
   a fork that is linked to is no longer a head.
3. Then one of:
   - **No row yet**: write the document, unless it is already linked.
   - **It is the row's head, or it is already linked**: write nothing but the
     updated `forks`.
   - **The row's head is now linked**: the document replaces it and inherits its
     remaining forks.
   - **It is already one of the row's forks**: nothing to do.
   - **Both are heads**: the document is forked. `getWinner` picks which is
     stored as the head, and the other is added to `forks`.

The whole batch runs in one transaction, so a batch that throws leaves the
database as it was.

## Invariants

These hold after every batch, and the tests check them for every possible
ordering of a few graphs:

- A row's `versionId` and `forks` are, together, the heads of that document
  among the versions indexed so far (but see the limitations below).
- `forks` never contains the row's own `versionId`, nor a version twice.
- Indexing a version again changes nothing, even if the document passed in has
  different content: an indexed version is not rewritten.

## Known limitations

### Head selection can depend on index order when timestamps don't move forwards

The indexer keeps only the version ids of forks, not the documents. So it can't
compare a new head with the existing forks, and it can't promote a fork to be
the head. This shows up when `getWinner` prefers a version over one of its own
descendants, and versions arrive out of order. With the default `getWinner`
that needs an edit whose `updatedAt` is earlier than a version it descends from
(clock skew between devices), or equal to it with a lower `versionId`.
`versionId`s are compared as strings, so `abc/10` sorts below `abc/9`. There are
two cases:

- The row's head becomes linked by a version that is itself already linked. No
  incoming document is available to replace it, so the row's `versionId` is not
  a head at all, and the true head is listed in `forks`. It stays that way until
  a head of that document is indexed: a new one, or the true head delivered
  again.
- A new version replaces a linked head while other forks exist. It becomes the
  head without being compared with those forks, so a device that indexed in a
  different order may have chosen one of the forks. The set of heads
  (`versionId` plus `forks`) is still correct; only which one is shown as the
  head differs.

When timestamps strictly increase along a document's history, neither case can
happen. A todo test in `test/heads.test.js` reproduces the first case. Fixing
this needs the fork documents (or at least their `updatedAt`) to be stored,
which is a schema change for consumers.

### `getWinner` sees only part of the existing head

The head already in the table is read back with only `docId`, `versionId`,
`links`, `forks` and `updatedAt`. A custom `getWinner` that looks at any other
property will find it on the incoming document but not on the existing one.
The existing head is always the first argument, so a `getWinner` can tell the
two apart, and can look up anything else it needs by `versionId`.

### Column defaults are read once

A property that is `null` or missing is written as the column's default, which
is evaluated when the indexer is constructed. A default that is not a constant,
such as `CURRENT_TIMESTAMP`, keeps the value it had at that moment.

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
| forks     | One row per version listed in a `forks` column, with the same columns as docs                   |

The backlinks table is how the indexer knows a version is not a head, including
when that version arrives after the version that replaced it. The forks table
is what lets the indexer compare a new head with the other forks, and promote a
fork when the head turns out not to be a head.

## Indexing one version

For each document in a batch (`#batch` in `index.js`):

1. Read the row for its `docId`, if there is one.
2. Add each of its `links` to backlinks, and remove them from the row's `forks`:
   a fork that is linked to is no longer a head.
3. Then one of:
   - **No row yet**: write the document, unless it is already linked.
   - **It is the row's head, or it is already linked**: write nothing but the
     updated `forks`, unless it links to the row's head. Then the head is
     replaced by the winner of the forks, if there are any.
   - **The row's head is now linked**: the head is replaced by the winner of
     the document and the forks. The others stay in `forks`.
   - **It is already one of the row's forks**: nothing to do.
   - **Both are heads**: the document is forked. `getWinner` picks which is
     stored as the head, and the other is moved to the forks table. The head is
     always the winner of all the heads, so it is the only one to compare with.

The whole batch runs in one transaction, so a batch that throws leaves the
database as it was.

## Invariants

These hold after every batch, and the tests check them for every possible
ordering of a few graphs. They rely on `getWinner` being a consistent order:
whichever order its arguments are in, it prefers the same document, and if it
prefers a to b and b to c, it prefers a to c. The head is found by comparing
heads in pairs, in an order that depends on how the versions arrived, so an
inconsistent `getWinner` can choose a different head for a different order.
`defaultGetWinner` is consistent.

- A row's `versionId` and `forks` are, together, the heads of that document
  among the versions indexed so far, and `versionId` is the one `getWinner`
  prefers. The forks table holds exactly the versions listed in `forks`.
- `forks` never contains the row's own `versionId`, nor a version twice.
- Indexing a version again changes nothing, even if the document passed in has
  different content: an indexed version is not rewritten.

## Known limitations

### Forks indexed before fork documents were stored

A database indexed before version 2 has fork ids with no row in the forks
table. Those forks can't be compared or promoted, so when timestamps go
backwards along a document's history, which head is chosen can depend on index
order. Index again from scratch, after `deleteAll()`, to store them.

### `getWinner` sees only part of the stored documents

Heads and forks already in the tables are read back with only `docId`,
`versionId`, `links`, `forks` and `updatedAt`. A custom `getWinner` that looks
at any other property will find it on the incoming document but not on stored
ones. The first argument is always a stored document; the second is the
incoming document or another stored fork. A `getWinner` can look up anything
else it needs by `versionId`.

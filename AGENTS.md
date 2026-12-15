# @comapeo/sqlite-indexer

Indexes CoMapeo document versions into SQLite, keeping one row per document
(the head) and the ids of any forks. Used by comapeo-core, where indexing speed
on phones matters.

## Commands

```sh
npm test            # types, lint, unused (knip), unit tests
npm run coverage    # unit tests; fails below 100% coverage
npm run check:pkg   # publint + attw on the packed tarball
npm run format      # prettier
npm run bench       # compare with the last release (first: npm install --prefix bench)
```

## Layout

- `index.js`: the whole package. `dist/` holds generated `.d.ts` only.
- `test/heads.test.js`: head and fork selection. `test/columns.test.js`: how
  properties are written. `test/schema.test.js`: table validation.
- `bench/`: has its own `package.json` and is not type-checked.
- `docs/how-it-works.md`: the algorithm, its invariants and known limitations.
  Read it before changing `#batch`. `docs/performance.md`: profile results.

## Conventions

JavaScript with JSDoc types, checked by `tsc` (`checkJs`). `index.js` ships
as-is. ESM only, no default exports (enforced by ESLint), `#private` class
fields. No runtime dependencies; `better-sqlite3` is a peer dependency.
Prettier with 2 spaces, no semicolons, single quotes. Conventional Commits, `!`
for breaking changes. Releases are cut with the Release workflow
(optic-release-automation); its notes come from PR titles, so make them clear
Conventional Commits.

## Invariants

- The result of indexing must not depend on the order documents arrive in, nor
  on how they are split into batches, as long as `getWinner` is a consistent
  order (see "Known limitations" in `docs/how-it-works.md`). A change to `#batch` needs a graph in
  `test/heads.test.js`, which indexes every permutation.
- Indexing a document twice must change nothing.
- Tests go through the public API and read the tables with SQL, as a consumer
  would. Don't export internals to test them.
- For any change that claims to be faster, run `npm run bench` before and after
  and quote the numbers. Most time is spent in SQLite's commit, not in this
  package's JavaScript, so measure rather than assume.
- Node on phones is nodejs-mobile, currently Node 24. Check before using an API
  newer than the `engines` floor.

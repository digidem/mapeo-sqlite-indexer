import Database from 'better-sqlite3'

import { SqliteIndexer } from '../index.js'

/** @typedef {import('../index.js').IndexableDocument & Record<string, unknown>} Doc */

/**
 * @param {object} [options]
 * @param {string} [options.extraColumns]
 * @param {import('../index.js').GetWinner<Doc>} [options.getWinner]
 */
export function create({ extraColumns, getWinner } = {}) {
  const db = new Database(':memory:')
  db.exec(
    `CREATE TABLE docs (
      docId TEXT PRIMARY KEY NOT NULL,
      versionId TEXT NOT NULL,
      links TEXT NOT NULL,
      forks TEXT NOT NULL,
      updatedAt TEXT NOT NULL
      ${extraColumns ? ', ' + extraColumns : ''}
    );
    CREATE TABLE backlinks (versionId TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE forks (
      docId TEXT NOT NULL,
      versionId TEXT PRIMARY KEY NOT NULL,
      links TEXT NOT NULL,
      forks TEXT NOT NULL,
      updatedAt TEXT NOT NULL
      ${extraColumns ? ', ' + extraColumns : ''}
    );`,
  )
  /** @type {SqliteIndexer<Doc>} */
  const indexer = new SqliteIndexer(db, {
    docTableName: 'docs',
    backlinkTableName: 'backlinks',
    forkTableName: 'forks',
    getWinner,
  })
  return { db, indexer }
}

/**
 * The indexed docs as a consumer would read them, with forks sorted because
 * their order depends on the order docs were indexed.
 *
 * @param {Database.Database} db
 */
export function readDocs(db) {
  const rows = /** @type {Record<string, any>[]} */ (
    db.prepare('SELECT * FROM docs ORDER BY docId').all()
  )
  return rows.map(
    (row) =>
      /** @type {Record<string, any>} */ ({
        ...row,
        links: JSON.parse(row.links),
        forks: JSON.parse(row.forks).sort(),
      }),
  )
}

/**
 * The version ids in the fork table, which must be the ids in `forks`
 *
 * @param {Database.Database} db
 */
export function readForkIds(db) {
  return db
    .prepare('SELECT versionId FROM forks ORDER BY versionId')
    .pluck()
    .all()
}

/**
 * @param {string} versionId
 * @param {string[]} [links]
 * @param {string} [updatedAt]
 */
export function version(versionId, links = [], updatedAt = '') {
  return { docId: 'A', versionId, links, updatedAt }
}

/**
 * All permutations of an array (Heap's algorithm)
 *
 * @template T
 * @param {T[]} arr
 * @returns {Generator<T[]>}
 */
export function* permute(arr) {
  const items = arr.slice()
  const counters = Array(items.length).fill(0)
  yield items.slice()
  let i = 1
  while (i < items.length) {
    if (counters[i] < i) {
      const swapWith = i % 2 ? counters[i] : 0
      ;[items[i], items[swapWith]] = [items[swapWith], items[i]]
      counters[i]++
      i = 1
      yield items.slice()
    } else {
      counters[i] = 0
      i++
    }
  }
}

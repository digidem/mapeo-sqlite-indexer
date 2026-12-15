import assert from 'node:assert/strict'
import test from 'node:test'

import Database from 'better-sqlite3'

import { SqliteIndexer } from '../index.js'

const validDocs = `CREATE TABLE docs (
  docId TEXT PRIMARY KEY NOT NULL, versionId TEXT NOT NULL,
  links TEXT NOT NULL, forks TEXT NOT NULL, updatedAt TEXT NOT NULL
)`
const validBacklinks = `CREATE TABLE backlinks (versionId TEXT PRIMARY KEY NOT NULL)`
const validForks = `CREATE TABLE forks (
  docId TEXT NOT NULL, versionId TEXT PRIMARY KEY NOT NULL,
  links TEXT NOT NULL, forks TEXT NOT NULL, updatedAt TEXT NOT NULL
)`

const invalid = [
  {
    name: 'missing docs table',
    sql: [validBacklinks],
    error: /Table docs does not exist/,
  },
  {
    name: 'missing backlinks table',
    sql: [validDocs],
    error: /Table backlinks does not exist/,
  },
  {
    name: 'docs table without a required column',
    sql: [validDocs.replace('forks TEXT NOT NULL,', ''), validBacklinks],
    error: /Table 'docs' must have a column 'forks'/,
  },
  {
    name: 'docs column of the wrong type',
    sql: [validDocs.replace('links TEXT', 'links INTEGER'), validBacklinks],
    error:
      /Column 'links' in table 'docs' should have type=TEXT, but instead type=INTEGER/,
  },
  {
    name: 'docId is not the primary key',
    sql: [validDocs.replace('PRIMARY KEY ', ''), validBacklinks],
    error: /Column 'docId' in table 'docs' should have pk=1/,
  },
  {
    name: 'docs table with a composite primary key',
    sql: [
      validDocs
        .replace('PRIMARY KEY ', '')
        .replace(
          'updatedAt TEXT NOT NULL',
          '$&, extra TEXT, PRIMARY KEY (docId, extra)',
        ),
      validBacklinks,
    ],
    error: /Table 'docs' must have docId as its only primary key column/,
  },
  {
    name: 'nullable docs column',
    sql: [
      validDocs.replace('forks TEXT NOT NULL', 'forks TEXT'),
      validBacklinks,
    ],
    error: /Column 'forks' in table 'docs' should have notnull=1/,
  },
  {
    name: 'backlinks table with an extra column',
    sql: [validDocs, validBacklinks.replace(')', ', extra TEXT)')],
    error: /Backlinks table should have 1 column, but instead had 2/,
  },
  {
    name: 'backlinks column with the wrong name',
    sql: [validDocs, validBacklinks.replace('versionId', 'version')],
    error: /Table 'backlinks' must have a column 'versionId'/,
  },
  {
    name: 'missing forks table',
    sql: [validDocs, validBacklinks],
    error: /Table forks does not exist/,
  },
  {
    name: 'forks table without a column of the docs table',
    sql: [
      validDocs.replace('updatedAt TEXT NOT NULL', '$&, name TEXT'),
      validBacklinks,
      validForks.replace('updatedAt TEXT NOT NULL', '$&, note TEXT'),
    ],
    error: /Table 'forks' must have a column 'name'/,
  },
  {
    name: 'forks table with a different number of columns',
    sql: [
      validDocs,
      validBacklinks,
      validForks.replace('updatedAt TEXT NOT NULL', '$&, note TEXT'),
    ],
    error: /Table 'forks' must have the same columns as 'docs'/,
  },
  {
    name: 'forks table keyed by docId',
    sql: [
      validDocs,
      validBacklinks,
      validForks
        .replace('versionId TEXT PRIMARY KEY', 'versionId TEXT')
        .replace('docId TEXT NOT NULL', 'docId TEXT PRIMARY KEY NOT NULL'),
    ],
    error: /Table 'forks' must have versionId as its only primary key column/,
  },
  {
    name: 'forks column that is nullable where the docs column is not',
    sql: [
      validDocs.replace('updatedAt TEXT NOT NULL', '$&, name TEXT NOT NULL'),
      validBacklinks,
      validForks.replace('updatedAt TEXT NOT NULL', '$&, name TEXT'),
    ],
    error:
      /Column 'name' in table 'forks' should have notnull=1 as in 'docs', but instead notnull=0/,
  },
  {
    name: 'forks column with a different default',
    sql: [
      validDocs.replace('updatedAt TEXT NOT NULL', "$&, name TEXT DEFAULT 'a'"),
      validBacklinks,
      validForks.replace(
        'updatedAt TEXT NOT NULL',
        "$&, name TEXT DEFAULT 'b'",
      ),
    ],
    error: /Column 'name' in table 'forks' should have dflt_value='a'/,
  },
]

for (const { name, sql, error } of invalid) {
  test(`constructor throws for ${name}`, () => {
    const db = new Database(':memory:')
    for (const statement of sql) db.exec(statement)
    if (!/forks/i.test(name)) db.exec(validForks)
    assert.throws(
      () =>
        new SqliteIndexer(db, {
          docTableName: 'docs',
          backlinkTableName: 'backlinks',
          forkTableName: 'forks',
        }),
      error,
    )
  })
}

test('constructor accepts WITHOUT ROWID tables', () => {
  const db = new Database(':memory:')
  db.exec(validDocs + ' WITHOUT ROWID')
  db.exec(validBacklinks + ' WITHOUT ROWID')
  db.exec(validForks + ' WITHOUT ROWID')
  const indexer = new SqliteIndexer(db, {
    docTableName: 'docs',
    backlinkTableName: 'backlinks',
    forkTableName: 'forks',
  })
  indexer.batch([
    { docId: 'A', versionId: '1', links: [], updatedAt: '' },
    { docId: 'A', versionId: '2', links: ['1'], updatedAt: '' },
  ])
  assert.equal(db.prepare('SELECT versionId FROM docs').pluck().get(), '2')
})

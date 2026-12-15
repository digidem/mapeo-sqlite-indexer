import assert from 'node:assert/strict'
import test from 'node:test'

import Database from 'better-sqlite3'

import { SqliteIndexer } from '../index.js'
import { create } from './helpers.js'

const base = { versionId: '1', links: [], updatedAt: '2026-01-01' }
const stored = { ...base, links: '[]', forks: '[]' }

test('booleans, arrays and objects are stored as integers and JSON', () => {
  const { db, indexer } = create({
    extraColumns: `flag INTEGER, list TEXT, map TEXT, count INTEGER, ratio REAL`,
  })
  indexer.batch([
    { ...base, docId: 'A', flag: true, list: ['a'], map: { a: 1 }, count: 2 },
    { ...base, docId: 'B', flag: false, list: [], map: {}, ratio: 0.5 },
  ])
  assert.deepEqual(db.prepare('SELECT * FROM docs ORDER BY docId').all(), [
    // prettier-ignore
    { ...stored, docId: 'A', flag: 1, list: '["a"]', map: '{"a":1}', count: 2, ratio: null },
    // prettier-ignore
    { ...stored, docId: 'B', flag: 0, list: '[]', map: '{}', count: null, ratio: 0.5 },
  ])
})

test('missing and null properties get the column default', () => {
  const { db, indexer } = create({
    extraColumns: `flag INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL DEFAULT 'unnamed',
      code TEXT NOT NULL DEFAULT 0,
      list TEXT NOT NULL DEFAULT '[]',
      note TEXT`,
  })
  indexer.batch([
    { ...base, docId: 'A' },
    // prettier-ignore
    { ...base, docId: 'B', flag: null, name: null, code: null, list: null, note: null },
    // Loses to version 1 on versionId, so it is written to the fork table
    { ...base, docId: 'A', versionId: '0' },
  ])
  // prettier-ignore
  const defaults = { flag: 0, name: 'unnamed', code: '0', list: '[]', note: null }
  assert.deepEqual(db.prepare('SELECT * FROM docs ORDER BY docId').all(), [
    { ...stored, docId: 'A', forks: '["0"]', ...defaults },
    { ...stored, docId: 'B', ...defaults },
  ])
  assert.deepEqual(db.prepare('SELECT * FROM forks').all(), [
    { ...stored, docId: 'A', versionId: '0', ...defaults },
  ])
})

test('a default that is not a constant is evaluated for each row', () => {
  const { db, indexer } = create({
    extraColumns: `n INTEGER NOT NULL DEFAULT (random()),
      big INTEGER NOT NULL DEFAULT 9007199254740993`,
  })
  indexer.batch([
    { ...base, docId: 'A' },
    { ...base, docId: 'B' },
  ])
  const rows = /** @type {{ n: bigint, big: bigint }[]} */ (
    db.prepare('SELECT n, big FROM docs').safeIntegers().all()
  )
  assert.notEqual(rows[0].n, rows[1].n)
  assert.equal(rows[0].big, 9007199254740993n, 'integers keep full precision')
})

test('properties without a column are ignored', () => {
  const { db, indexer } = create()
  indexer.batch([{ ...base, docId: 'A', other: 'ignored' }])
  assert.deepEqual(db.prepare('SELECT * FROM docs').all(), [
    { ...stored, docId: 'A' },
  ])
})

test('a new head replaces every column of the previous head', () => {
  const { db, indexer } = create({ extraColumns: 'name TEXT, note TEXT' })
  indexer.batch([{ ...base, docId: 'A', name: 'first', note: 'a note' }])
  indexer.batch([
    { ...base, docId: 'A', versionId: '2', links: ['1'], name: 'second' },
  ])
  assert.deepEqual(db.prepare('SELECT * FROM docs').all(), [
    // prettier-ignore
    { ...stored, docId: 'A', versionId: '2', links: '["1"]', name: 'second', note: null },
  ])
})

test('a new head updates the row where it is', () => {
  const { db, indexer } = create()
  const rowid = db.prepare('SELECT rowid FROM docs').pluck()
  indexer.batch([{ ...base, docId: 'A' }])
  const before = rowid.get()
  indexer.batch([{ ...base, docId: 'A', versionId: '2', links: ['1'] }])
  assert.equal(rowid.get(), before)
})

test('a batch that throws is rolled back', () => {
  const { db, indexer } = create({ extraColumns: 'name TEXT NOT NULL' })
  indexer.batch([{ ...base, docId: 'A', name: 'kept' }])
  assert.throws(() =>
    indexer.batch([
      { ...base, docId: 'B', name: 'rolled back' },
      { ...base, docId: 'C', versionId: '3', links: ['2'] },
    ]),
  )
  assert.deepEqual(
    db.prepare('SELECT docId FROM docs').pluck().all(),
    ['A'],
    'no doc from the failed batch is indexed',
  )
  assert.equal(indexer.isLinked('2'), false, 'nor are its backlinks')
})

test('a fork that breaks a constraint throws, as a head would', () => {
  const { db, indexer } = create({ extraColumns: 'name TEXT NOT NULL' })
  indexer.batch([{ ...base, docId: 'A', versionId: '2', name: 'head' }])
  // Loses to version 2 on versionId, so it would be written to the fork table
  assert.throws(
    () => indexer.batch([{ ...base, docId: 'A', name: null }]),
    /NOT NULL constraint failed: forks\.name/,
  )
  assert.equal(db.prepare('SELECT forks FROM docs').pluck().get(), '[]')
})

test('a promoted fork keeps every column it was stored with', () => {
  const { db, indexer } = create({ extraColumns: 'name TEXT, n INTEGER' })
  indexer.batch([
    {
      ...base,
      docId: 'A',
      versionId: '3',
      updatedAt: '2026-01-03',
      name: 'head',
      n: 3,
    },
    {
      ...base,
      docId: 'A',
      versionId: '2',
      updatedAt: '2026-01-02',
      name: 'fork',
      n: 2,
    },
  ])
  // 4 replaces the head but is already linked by 5, which loses to the fork
  indexer.batch([
    { ...base, docId: 'A', versionId: '5', links: ['4'], name: 'other', n: 5 },
    { ...base, docId: 'A', versionId: '4', links: ['3'] },
  ])
  assert.deepEqual(db.prepare('SELECT * FROM docs').all(), [
    // prettier-ignore
    { ...stored, docId: 'A', versionId: '2', updatedAt: '2026-01-02', forks: '["5"]', name: 'fork', n: 2 },
  ])
})

test('table and column names that need quoting in SQL', () => {
  const db = new Database(':memory:')
  db.exec(
    `CREATE TABLE "my docs" (
      docId TEXT PRIMARY KEY NOT NULL, versionId TEXT NOT NULL,
      links TEXT NOT NULL, forks TEXT NOT NULL, updatedAt TEXT NOT NULL,
      "order" INTEGER
    );
    CREATE TABLE "my-backlinks" (versionId TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE "my ""forks""" (
      docId TEXT NOT NULL, versionId TEXT PRIMARY KEY NOT NULL,
      links TEXT NOT NULL, forks TEXT NOT NULL, updatedAt TEXT NOT NULL,
      "order" INTEGER
    );`,
  )
  /** @type {SqliteIndexer<import('./helpers.js').Doc>} */
  const indexer = new SqliteIndexer(db, {
    docTableName: 'my docs',
    backlinkTableName: 'my-backlinks',
    forkTableName: 'my "forks"',
  })
  indexer.batch([
    { ...base, docId: 'A', order: 1 },
    { ...base, docId: 'A', versionId: '2', links: ['1'], order: 2 },
    // A later edit of 1, so 2 is moved to the fork table
    {
      docId: 'A',
      versionId: '3',
      links: ['1'],
      updatedAt: '2026-01-02',
      order: 3,
    },
  ])
  assert.deepEqual(db.prepare('SELECT * FROM "my docs"').all(), [
    // prettier-ignore
    { docId: 'A', versionId: '3', links: '["1"]', forks: '["2"]', updatedAt: '2026-01-02', order: 3 },
  ])
  assert.deepEqual(db.prepare('SELECT * FROM "my ""forks"""').all(), [
    { ...stored, docId: 'A', versionId: '2', links: '["1"]', order: 2 },
  ])
  indexer.deleteAll()
  assert.equal(indexer.isLinked('1'), false)
})

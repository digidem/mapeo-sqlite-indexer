// Usage: [SYNCHRONOUS=FULL] [FULLFSYNC=1] node bench/index.js [docs=20000] [batchSize=100] [runs=7]
// better-sqlite3 defaults to synchronous=NORMAL in write-ahead mode.
// Compares the working tree against the last published version, using tables
// shaped like comapeo-core's `observation` table (a rowid table, 15 columns).
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import Database from 'better-sqlite3'

import { SqliteIndexer as Current } from '../index.js'

const [docCount = 20000, batchSize = 100, runs = 7] = process.argv
  .slice(2)
  .map(Number)

const Prev = await import('sqlite-indexer-prev').then(
  (m) => m.default,
  () => null,
)

const coreIds = Array.from({ length: 8 }, () => randomBytes(32).toString('hex'))
let blockIndex = 0
const nextVersionId = () =>
  coreIds[blockIndex % coreIds.length] + '/' + blockIndex++

/** @param {string} docId @param {string[]} links */
function observation(docId, links) {
  const versionId = nextVersionId()
  return {
    docId,
    versionId,
    originalVersionId: versionId,
    schemaName: 'observation',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: new Date(1.7e12 + blockIndex * 1000).toISOString(),
    links,
    deleted: false,
    lat: -3.4653,
    lon: -62.2159,
    attachments: [
      { driveDiscoveryId: coreIds[0], name: 'a'.repeat(16), type: 'photo' },
    ],
    tags: { type: 'craft', craft: 'clay', notes: 'x'.repeat(80) },
    metadata: { manualLocation: false, position: { timestamp: 'x' } },
    presetRef: { docId: coreIds[1], versionId: coreIds[1] + '/1' },
  }
}

/** Every doc has `versions` edits; `forked` makes edits 2..n siblings */
function chains(versions, { forked = false } = {}) {
  /** @type {ReturnType<typeof observation>[][]} */
  const byVersion = Array.from({ length: versions }, () => [])
  for (let i = 0; i < docCount / versions; i++) {
    const docId = randomBytes(32).toString('hex')
    let parent
    for (let v = 0; v < versions; v++) {
      const doc = observation(docId, parent ? [parent] : [])
      if (!forked || v === 0) parent = doc.versionId
      byVersion[v].push(doc)
    }
  }
  return byVersion
}

const scenarios = {
  'new docs, no edits': () => chains(1).flat(),
  '4 edits per doc, oldest first': () => chains(4).flat(),
  '4 edits per doc, newest first': () => chains(4).reverse().flat(),
  '3 forks per doc': () => chains(4, { forked: true }).flat(),
  'index, then index the same docs again': () => {
    const docs = chains(2).flat()
    return [...docs, ...docs]
  },
}

/** @param {typeof Current} Indexer @param {any[]} docs */
function run(Indexer, docs) {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-indexer-bench-'))
  const db = new Database(join(dir, 'db.sqlite'))
  db.pragma('journal_mode = WAL')
  if (process.env.SYNCHRONOUS)
    db.pragma('synchronous = ' + process.env.SYNCHRONOUS)
  // macOS only flushes to the drive, as Android does, with fullfsync on
  if (process.env.FULLFSYNC) db.pragma('fullfsync = ON')
  db.exec(`
    CREATE TABLE observation (
      docId text PRIMARY KEY NOT NULL, versionId text NOT NULL,
      originalVersionId text NOT NULL, schemaName text NOT NULL,
      createdAt text NOT NULL, updatedAt text NOT NULL, links text NOT NULL,
      deleted integer NOT NULL, lat real, lon real, attachments text NOT NULL,
      tags text NOT NULL, metadata text, presetRef text, forks text NOT NULL
    );
    CREATE TABLE observation_backlink (versionId text PRIMARY KEY NOT NULL);
    CREATE TABLE observation_fork (
      docId text NOT NULL, versionId text PRIMARY KEY NOT NULL,
      originalVersionId text NOT NULL, schemaName text NOT NULL,
      createdAt text NOT NULL, updatedAt text NOT NULL, links text NOT NULL,
      deleted integer NOT NULL, lat real, lon real, attachments text NOT NULL,
      tags text NOT NULL, metadata text, presetRef text, forks text NOT NULL
    );
  `)
  const indexer = new Indexer(db, {
    docTableName: 'observation',
    backlinkTableName: 'observation_backlink',
    forkTableName: 'observation_fork',
  })
  const start = performance.now()
  for (let i = 0; i < docs.length; i += batchSize) {
    indexer.batch(docs.slice(i, i + batchSize))
  }
  const elapsed = performance.now() - start
  db.close()
  rmSync(dir, { recursive: true, force: true })
  return elapsed
}

/** @param {number[]} arr */
const median = (arr) => arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)]

const rows = []
for (const [name, createDocs] of Object.entries(scenarios)) {
  const docs = createDocs()
  /** @type {Record<string, number[]>} */
  const times = { current: [], previous: [] }
  // Interleaved so both see the same machine conditions
  for (let i = 0; i < runs + 1; i++) {
    const current = run(Current, docs)
    const previous = Prev ? run(Prev, docs) : NaN
    if (i === 0) continue // warm-up
    times.current.push(current)
    times.previous.push(previous)
  }
  const perSec = (/** @type {number[]} */ t) =>
    Math.round(docs.length / (median(t) / 1000))
  const current = perSec(times.current)
  const previous = perSec(times.previous)
  rows.push({
    scenario: name,
    'docs/s': current,
    'v1.0.2 docs/s': previous,
    change: ((current / previous - 1) * 100).toFixed(0) + '%',
  })
}
console.log(`${docCount} docs, batches of ${batchSize}, median of ${runs} runs`)
console.table(rows)

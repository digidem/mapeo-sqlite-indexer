import assert from 'node:assert/strict'
import test from 'node:test'

import { create, permute, readDocs, readForkIds, version } from './helpers.js'

/**
 * Each graph is indexed in every possible order, and after indexing the first
 * n docs (in any order) the head and forks must match `expected[n]`.
 */
const graphs = [
  {
    name: 'forks that merge and fork again',
    docs: [
      version('1'),
      version('2', ['1']),
      version('3', ['1']),
      version('4', ['2', '3']),
      version('5', ['4']),
      version('6', ['4']),
      version('7', ['4']),
      version('8', ['5', '6']),
    ],
    expected: [
      { versionId: '1', forks: [] },
      { versionId: '2', forks: [] },
      { versionId: '3', forks: ['2'] },
      { versionId: '4', forks: [] },
      { versionId: '5', forks: [] },
      { versionId: '6', forks: ['5'] },
      { versionId: '7', forks: ['5', '6'] },
      { versionId: '8', forks: ['7'] },
    ],
  },
  {
    name: 'an edit of one fork keeps the other forks',
    docs: [
      version('1'),
      version('2', ['1']),
      version('3', ['1']),
      version('4', ['1']),
      version('5', ['4']),
      version('6', ['2']),
    ],
    expected: [
      { versionId: '1', forks: [] },
      { versionId: '2', forks: [] },
      { versionId: '3', forks: ['2'] },
      { versionId: '4', forks: ['2', '3'] },
      { versionId: '5', forks: ['2', '3'] },
      { versionId: '6', forks: ['3', '5'] },
    ],
  },
  {
    name: 'the latest updatedAt wins, whatever the versionId',
    docs: [
      version('1', [], '2026-01-03'),
      version('2', ['1'], '2026-01-05'),
      version('3', ['1'], '2026-01-04'),
      version('4', ['1'], '2026-01-06'),
      version('5', ['2', '3'], '2026-01-06'),
    ],
    expected: [
      { versionId: '1', forks: [] },
      { versionId: '2', forks: [] },
      { versionId: '2', forks: ['3'] },
      { versionId: '4', forks: ['2', '3'] },
      // Equal updatedAt, so the greater versionId wins
      { versionId: '5', forks: ['4'] },
    ],
  },
  {
    name: 'timestamps that go backwards along a history',
    docs: [
      version('1', [], '5'),
      version('2', ['1'], '1'),
      version('3', ['1'], '3'),
      version('4', ['2'], '2'),
      version('5', ['3'], '0'),
    ],
    expected: [
      { versionId: '1', forks: [] },
      { versionId: '2', forks: [] },
      { versionId: '3', forks: ['2'] },
      { versionId: '3', forks: ['4'] },
      // 5 replaces 3, and must be compared with the stored fork 4
      { versionId: '4', forks: ['5'] },
    ],
  },
]

for (const { name, docs, expected } of graphs) {
  test(`head and forks do not depend on index order: ${name}`, () => {
    const { db, indexer } = create()
    for (let count = 1; count <= docs.length; count++) {
      const head = docs.find(
        (doc) => doc.versionId === expected[count - 1].versionId,
      )
      for (const permutation of permute(docs.slice(0, count))) {
        indexer.batch(permutation)
        assert.deepEqual(
          readDocs(db),
          [{ ...head, forks: expected[count - 1].forks }],
          `indexed in order ${permutation.map((doc) => doc.versionId)}`,
        )
        assert.deepEqual(readForkIds(db), expected[count - 1].forks)
        indexer.deleteAll()
      }
    }
  })
}

test('indexing docs again, in any order, changes nothing', () => {
  const docs = graphs[1].docs
  const { db, indexer } = create()
  indexer.batch(docs)
  const expected = readDocs(db)
  for (const permutation of permute(docs)) {
    indexer.batch(permutation)
    assert.deepEqual(
      readDocs(db),
      expected,
      `re-indexed in order ${permutation.map((doc) => doc.versionId)}`,
    )
  }
})

test('docs indexed again after the docs table is emptied', () => {
  const docs = graphs[1].docs
  const { db, indexer } = create()
  indexer.batch(docs)
  const expected = readDocs(db)
  for (const permutation of permute(docs)) {
    // Backlinks are kept, so every version but the heads is already linked
    db.exec('DELETE FROM docs')
    indexer.batch(permutation)
    assert.deepEqual(
      readDocs(db),
      expected,
      `re-indexed in order ${permutation.map((doc) => doc.versionId)}`,
    )
  }
})

test('a fork stored without its document is promoted when it is indexed again', () => {
  const { db, indexer } = create()
  const head = version('3', ['2'], '2026-01-02')
  indexer.batch([
    head,
    // Has a later updatedAt than its descendants, so it is chosen as the head
    version('1', [], '2026-01-03'),
  ])
  // As in a database indexed before fork documents were stored
  db.exec('DELETE FROM forks')
  indexer.batch([version('2', ['1'], '2026-01-01')])
  assert.deepEqual(
    readDocs(db).map(({ versionId, forks }) => ({ versionId, forks })),
    [{ versionId: '1', forks: ['3'] }],
    'test setup: the stored head is linked',
  )
  indexer.batch([head])
  assert.deepEqual(readDocs(db), [{ ...head, forks: [] }])
})

test('docs split across batches give the same result as one batch', () => {
  const docs = graphs[0].docs
  const single = create()
  single.indexer.batch(docs)

  const split = create()
  for (const doc of docs.toReversed()) split.indexer.batch([doc])

  assert.deepEqual(readDocs(split.db), readDocs(single.db))
})

test('a fork delivered again with new links keeps forks and the fork table in step', () => {
  const { db, indexer } = create()
  indexer.batch([
    version('1', [], '3'),
    version('2', [], '2'),
    version('3', [], '1'),
  ])
  // Not expected from CoMapeo, where links are part of a version
  indexer.batch([version('2', ['3'], '2')])
  assert.deepEqual(readDocs(db)[0].forks, ['2'])
  assert.deepEqual(readForkIds(db), ['2'])
})

test('a fork delivered again after its head is linked from another doc is promoted as stored', () => {
  const { db, indexer } = create({ extraColumns: 'name TEXT' })
  indexer.batch([
    { ...version('a2', [], '2026-01-02'), name: 'head' },
    { ...version('a1', [], '2026-01-01'), name: 'stored' },
    { docId: 'B', versionId: 'b1', links: ['a2'], updatedAt: '' },
  ])
  indexer.batch([{ ...version('a1', [], '2026-01-01'), name: 'changed' }])
  assert.deepEqual(readDocs(db)[0], {
    ...version('a1', [], '2026-01-01'),
    forks: [],
    name: 'stored',
  })
  assert.deepEqual(readForkIds(db), [])
})

test('docs with different docIds are indexed independently', () => {
  const { db, indexer } = create()
  indexer.batch([
    { docId: 'A', versionId: 'a1', links: [], updatedAt: '' },
    { docId: 'B', versionId: 'b1', links: [], updatedAt: '' },
    { docId: 'B', versionId: 'b2', links: ['b1'], updatedAt: '' },
    { docId: 'A', versionId: 'a2', links: ['a1'], updatedAt: '' },
    { docId: 'A', versionId: 'a3', links: ['a1'], updatedAt: '' },
  ])
  assert.deepEqual(readDocs(db), [
    {
      docId: 'A',
      versionId: 'a3',
      links: ['a1'],
      forks: ['a2'],
      updatedAt: '',
    },
    { docId: 'B', versionId: 'b2', links: ['b1'], forks: [], updatedAt: '' },
  ])
})

test('a custom getWinner chooses between forks', () => {
  const { db, indexer } = create({
    getWinner: (docA, docB) => (docA.versionId < docB.versionId ? docA : docB),
  })
  const docs = [version('1'), version('2', ['1']), version('3', ['1'])]
  for (const permutation of permute(docs)) {
    indexer.batch(permutation)
    assert.deepEqual(readDocs(db), [{ ...docs[1], forks: ['3'] }])
    indexer.deleteAll()
  }
})

test('getWinner is called with the indexed head first, then the incoming doc', () => {
  /** @type {unknown[][]} */
  const calls = []
  const { db, indexer } = create({
    extraColumns: 'name TEXT',
    getWinner: (existing, incoming) => {
      // Copied because the indexer goes on to add to `existing.forks`
      calls.push([structuredClone(existing), incoming])
      return existing
    },
  })
  const first = { ...version('2', ['1'], '2026-01-01'), name: 'first' }
  const second = { ...version('3', ['1'], '2026-01-02'), name: 'second' }
  indexer.batch([first])
  indexer.batch([second])

  assert.deepEqual(calls, [
    [
      // prettier-ignore
      { docId: 'A', versionId: '2', links: ['1'], forks: [], updatedAt: '2026-01-01' },
      second,
    ],
  ])
  assert.equal(calls[0][1], second, 'the incoming doc is passed as it is')
  assert.equal(readDocs(db)[0].versionId, '2', 'the returned doc is the head')
})

test('head does not depend on index order when an edit has an older updatedAt than its parent', () => {
  const docs = [
    version('1', [], '2026-01-09'),
    version('2', ['1'], '2026-01-01'),
    version('3', ['2'], '2026-01-01'),
  ]
  for (const permutation of permute(docs)) {
    for (const batchSize of [1, permutation.length]) {
      const { db, indexer } = create()
      for (let i = 0; i < permutation.length; i += batchSize) {
        indexer.batch(permutation.slice(i, i + batchSize))
      }
      assert.deepEqual(
        readDocs(db),
        [{ ...docs[2], forks: [] }],
        `indexed in order ${permutation.map((doc) => doc.versionId)}`,
      )
      assert.deepEqual(readForkIds(db), [])
    }
  }
})

test('isLinked() is true once a doc that links to the version is indexed', () => {
  const { indexer } = create()
  indexer.batch([version('2', ['1'])])
  assert.equal(indexer.isLinked('1'), true)
  assert.equal(indexer.isLinked('2'), false)
})

test('deleteAll() removes all docs and backlinks', () => {
  const { db, indexer } = create()
  indexer.batch([version('1'), version('2', ['1'])])
  indexer.deleteAll()

  assert.deepEqual(readDocs(db), [])
  assert.equal(indexer.isLinked('1'), false)
  // If backlinks were left behind, version 1 would not be indexed as a head
  indexer.batch([version('1')])
  assert.equal(readDocs(db)[0].versionId, '1')
})

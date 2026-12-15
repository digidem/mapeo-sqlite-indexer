// @ts-check
import assert from 'node:assert'

/**
 * @typedef {object} IndexableDocument
 * @property {string} docId
 * @property {string} versionId
 * @property {string[]} links
 * @property {string} updatedAt
 */
/**
 * @template {IndexableDocument} [TDoc=IndexableDocument]
 * @typedef {TDoc & { forks: string[] }} IndexedDocument
 */
/**
 * Chooses which of two forks of a document is stored as its head, and must
 * return one of its arguments. `existing` is the head already in the table,
 * read back with only the properties of `IndexedDocument`. `incoming` is the
 * document being indexed.
 *
 * @template {IndexableDocument} [TDoc=IndexableDocument]
 * @typedef {(existing: IndexedDocument, incoming: TDoc) => IndexedDocument | TDoc} GetWinner
 */
/** @typedef {{ type: string, pk: number, cid: number, notnull: 1 | 0, dflt_value: string | null, name: string }} ColumnInfo */
/** @typedef {Record<string, Partial<Omit<ColumnInfo, 'name'>>>} ColumnSchema */

/** @type {ColumnSchema} */
const docSchema = {
  docId: { type: 'TEXT', pk: 1, notnull: 1 },
  versionId: { type: 'TEXT', notnull: 1, pk: 0 },
  links: { type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
  forks: { type: 'TEXT', notnull: 1, dflt_value: null, pk: 0 },
  updatedAt: { type: 'TEXT', notnull: 1, pk: 0 },
}

/** @type {ColumnSchema} */
const backlinkSchema = {
  versionId: { type: 'TEXT', pk: 1, notnull: 1 },
}

/**
 * @template {IndexableDocument} [TDoc=IndexableDocument]
 */
export class SqliteIndexer {
  #getWinner
  #columnNames
  #getDocSql
  #writeDocSql
  #updateForksSql
  #isLinkedSql
  #writeBacklinkSql
  #deleteAll

  /**
   * @param {import('better-sqlite3').Database} db
   * @param {object} options
   * @param {string} options.docTableName - Name of the Sqlite table that stores the indexed documents
   * @param {string} options.backlinkTableName - Name of the Sqlite table that stores the backlinks
   * @param {GetWinner<TDoc>} [options.getWinner] - Chooses the head of a forked document. Defaults to `defaultGetWinner`
   */
  constructor(
    db,
    { docTableName, backlinkTableName, getWinner = defaultGetWinner },
  ) {
    const docTable = quote(docTableName)
    const backlinkTable = quote(backlinkTableName)
    const docColumns = getColumns(db, docTableName)
    assertMatchingSchema(docTableName, docColumns, docSchema)
    assert(
      docColumns.filter((column) => column.pk > 0).length === 1,
      `Table '${docTableName}' must have docId as its only primary key column`,
    )
    const backlinkColumns = getColumns(db, backlinkTableName)
    assert(
      backlinkColumns.length === 1,
      `Backlinks table should have 1 column, but instead had ${backlinkColumns.length}`,
    )
    assertMatchingSchema(backlinkTableName, backlinkColumns, backlinkSchema)

    this.#getWinner = getWinner
    this.#columnNames = docColumns.map(({ name }) => name)
    const columns = this.#columnNames.map(quote)
    // `dflt_value` is the SQL source of the default, so SQLite evaluates it for
    // each row, as it would for a column left out of the INSERT
    const values = docColumns.map(({ dflt_value }) =>
      dflt_value === null ? '?' : `COALESCE(?, ${dflt_value})`,
    )

    this.#getDocSql = db.prepare(
      `SELECT versionId, links, forks, updatedAt
      FROM ${docTable}
      WHERE docId = ?`,
    )
    // An upsert updates the row in place, where REPLACE deletes and re-inserts
    this.#writeDocSql = db.prepare(
      `INSERT INTO ${docTable} (${columns.join(',')})
      VALUES (${values.join(',')})
      ON CONFLICT (docId) DO UPDATE SET ${columns
        .filter((name) => name !== '"docId"')
        .map((name) => `${name} = excluded.${name}`)
        .join(',')}`,
    )
    this.#updateForksSql = db.prepare(
      `UPDATE ${docTable} SET forks = ? WHERE docId = ?`,
    )
    this.#isLinkedSql = db
      .prepare(`SELECT 1 FROM ${backlinkTable} WHERE versionId = ?`)
      .pluck()
    this.#writeBacklinkSql = db.prepare(
      `INSERT OR IGNORE INTO ${backlinkTable} (versionId) VALUES (?)`,
    )

    const deleteDocsSql = db.prepare(`DELETE FROM ${docTable}`)
    const deleteBacklinksSql = db.prepare(`DELETE FROM ${backlinkTable}`)
    /** @type {() => void} */
    this.#deleteAll = db.transaction(() => {
      deleteDocsSql.run()
      deleteBacklinksSql.run()
    })

    /**
     * Index a batch of documents in a single transaction. Documents can be in
     * any order, and can already have been indexed.
     *
     * @type {(docs: TDoc[]) => void}
     */
    this.batch = db.transaction((docs) => this.#batch(docs))
  }

  /** @param {TDoc[]} docs */
  #batch(docs) {
    for (const doc of docs) {
      const existing = this.#getDoc(doc.docId)
      let forksChanged = false

      for (const link of doc.links) {
        this.#writeBacklinkSql.run(link)
        if (!existing) continue
        const forkIndex = existing.forks.indexOf(link)
        if (forkIndex === -1) continue
        existing.forks.splice(forkIndex, 1)
        forksChanged = true
      }

      if (!existing) {
        // A doc that is already linked is not a head, so it is not indexed
        if (!this.isLinked(doc.versionId)) this.#writeDoc(doc, [])
        continue
      }

      const isHead = existing.versionId === doc.versionId
      const forkIndex = existing.forks.indexOf(doc.versionId)
      const isFork = forkIndex !== -1

      // A fork is never linked: a link to it removes it from forks
      if (isHead || (!isFork && this.isLinked(doc.versionId))) {
        if (forksChanged) this.#updateForks(doc.docId, existing.forks)
      } else if (this.isLinked(existing.versionId)) {
        // The indexed doc is no longer a head, so this doc replaces it
        if (isFork) existing.forks.splice(forkIndex, 1)
        this.#writeDoc(doc, existing.forks)
      } else if (!isFork) {
        if (this.#getWinner(existing, doc) === existing) {
          existing.forks.push(doc.versionId)
          this.#updateForks(doc.docId, existing.forks)
        } else {
          existing.forks.push(existing.versionId)
          this.#writeDoc(doc, existing.forks)
        }
      }
    }
  }

  /**
   * @param {string} docId
   * @returns {IndexedDocument | undefined}
   */
  #getDoc(docId) {
    const row = /** @type {any} */ (this.#getDocSql.get(docId))
    if (!row) return
    row.docId = docId
    row.links = parseStringArray(row.links)
    row.forks = parseStringArray(row.forks)
    return row
  }

  /**
   * @param {TDoc} doc
   * @param {string[]} forks
   */
  #writeDoc(doc, forks) {
    const columnNames = this.#columnNames
    const params = new Array(columnNames.length)
    for (let i = 0; i < columnNames.length; i++) {
      const name = columnNames[i]
      const value =
        name === 'forks'
          ? forks
          : /** @type {Record<string, any>} */ (doc)[name]
      if (value === null || value === undefined) {
        params[i] = null
      } else if (typeof value === 'boolean') {
        params[i] = value ? 1 : 0
      } else if (typeof value === 'object') {
        params[i] = JSON.stringify(value)
      } else {
        params[i] = value
      }
    }
    this.#writeDocSql.run(params)
  }

  /**
   * @param {string} docId
   * @param {string[]} forks
   */
  #updateForks(docId, forks) {
    this.#updateForksSql.run(JSON.stringify(forks), docId)
  }

  /**
   * Whether a document that has been indexed links to this version, which
   * means this version is not a head.
   *
   * @param {string} versionId
   * @returns {boolean}
   */
  isLinked(versionId) {
    return this.#isLinkedSql.get(versionId) === 1
  }

  /** Delete all indexed documents and backlinks */
  deleteAll() {
    this.#deleteAll()
  }
}

/**
 * Choose the document with the latest `updatedAt`, falling back to comparing
 * `versionId` so that the choice does not depend on argument order.
 *
 * @template {IndexableDocument} T
 * @template {IndexableDocument} U
 * @param {T} docA
 * @param {U} docB
 * @returns {T | U}
 */
export function defaultGetWinner(docA, docB) {
  if (docA.updatedAt > docB.updatedAt) return docA
  if (docB.updatedAt > docA.updatedAt) return docB
  return docA.versionId > docB.versionId ? docA : docB
}

/** @param {string} json */
function parseStringArray(json) {
  return json === '[]' ? [] : JSON.parse(json)
}

/** @param {string} identifier */
function quote(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} tableName
 */
function getColumns(db, tableName) {
  const columns = /** @type {ColumnInfo[]} */ (
    db.prepare(`PRAGMA table_info(${quote(tableName)})`).all()
  )
  assert(columns.length > 0, `Table ${tableName} does not exist`)
  return columns
}

/**
 * @param {string} tableName
 * @param {ColumnInfo[]} columns
 * @param {ColumnSchema} schema
 */
function assertMatchingSchema(tableName, columns, schema) {
  for (const [name, info] of Object.entries(schema)) {
    const column = columns.find((c) => c.name === name)
    assert(column, `Table '${tableName}' must have a column '${name}'`)
    for (const [prop, value] of Object.entries(info)) {
      const actual = column[/** @type {keyof typeof info} */ (prop)]
      assert(
        actual === value,
        `Column '${name}' in table '${tableName}' should have ${prop}=${value}, but instead ${prop}=${actual}`,
      )
    }
  }
}

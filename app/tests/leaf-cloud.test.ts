// @vitest-environment node
import './node-dom'
import { describe, it, expect, beforeEach } from 'vitest'
import { freshStore, sample } from './helpers'
import { importBytes, bookTexts } from '../src/core/library'
import { findQuote, absoluteFraction, quoteAt } from '../src/core/anchor'
import {
  buildExchange, mergeExchange, parseExchange, applyExchange, resolveProgress, quoteAtPlace, exIdOf,
  LeafCloudBridge, LEAF_CLOUD_DEVICE, type ExchangeV1, type LeafStateApi, type LeafStateRow,
} from '../src/core/leaf/cloudBridge'
import type { Annotation, Position } from '../src/core/types'
import type { Store } from '../src/core/store'

const T = (s: number) => new Date(Date.UTC(2026, 11, 1, 12, 0, s)).toISOString()
const doc = (p: Partial<ExchangeV1> = {}): ExchangeV1 => ({ v: 1, title: 'Book', author: 'A', bookmarks: [], highlights: [], ...p })

let store: Store, bookId: string, texts: string[], lens: number[]
beforeEach(async () => {
  store = await freshStore(undefined, 'Phone')
  bookId = (await importBytes(store, 'p.epub', sample('pride-and-prejudice.epub'))).bookId!
  texts = (await bookTexts(store, bookId)).map(t => t.text)
  lens = texts.map(t => t.length)
  const sec = Math.floor(texts.length / 2)
  MID = quoteAtPlace(texts, sec, Math.floor(texts[sec].length / 2))
})
let MID = ''
/** A place in the text by searching for a phrase, as the reader would record it. */
function placeOf(phrase: string) {
  const m = findQuote(texts, { exact: phrase })!
  return { ...m, fraction: absoluteFraction(lens, m.section, m.start) }
}
const PHRASE = 'It is a truth universally acknowledged'
const LATER = 'Mr. Darcy'

describe('progress <-> locator (reusing the anchor helpers)', () => {
  it('round-trips a place through progress + quote', () => {
    const p = placeOf(MID)
    const quote = quoteAtPlace(texts, p.section, p.start)
    expect(quote.length).toBeLessThanOrEqual(60)
    const r = resolveProgress(texts, p.fraction, quote)
    expect(r.matched).toBe(true)
    expect(r.section).toBe(p.section)
    expect(Math.abs(r.start - p.start)).toBeLessThan(20)
  })
  it('nudges an approximate progress to the exact quote within ±3%', () => {
    const p = placeOf(MID)
    const quote = quoteAt(texts[p.section], p.start, p.start + 50).exact
    const r = resolveProgress(texts, p.fraction + 0.02, quote)
    expect(r.matched).toBe(true)
    expect(r.fraction).toBeCloseTo(p.fraction, 3)
  })
  it('ignores a quote match outside ±3% and falls back to the progress', () => {
    const p = placeOf(PHRASE)
    const r = resolveProgress(texts, Math.min(1, p.fraction + 0.5), PHRASE)
    expect(r.matched).toBe(false)
    expect(r.fraction).toBeCloseTo(Math.min(1, p.fraction + 0.5), 4)
    expect(absoluteFraction(lens, r.section, r.start)).toBeCloseTo(r.fraction, 2)
  })
})

describe('building exchange JSON v1', () => {
  it('includes title, author, position, bookmarks, highlights and tombstones', async () => {
    const p = placeOf(MID)
    await store.put<Position>('position', `${bookId}:${store.deviceId}`, { bookId, deviceId: store.deviceId, deviceName: 'Phone', section: p.section, offset: p.start, fraction: p.fraction, snippet: 'x', at: store.clock.tick() })
    const h = placeOf(PHRASE)
    const q = quoteAt(texts[h.section], h.start, h.end)
    await store.put<Annotation>('annotation', 'h1', { bookId, kind: 'note', section: h.section, start: h.start, end: h.end, ...q, note: 'famous', color: 'amber', tags: [], label: 'Chapter 1', fraction: h.fraction, createdAt: 1000, updatedAt: 1000 })
    await store.put<Annotation>('annotation', 'b1', { bookId, kind: 'bookmark', section: p.section, start: p.start, end: p.start, exact: 'x', prefix: '', suffix: '', note: '', color: 'amber', tags: [], label: 'Chapter 2', fraction: p.fraction, createdAt: 2000, updatedAt: 2000 })
    await store.put<Annotation>('annotation', 'gone', { bookId, kind: 'highlight', section: h.section, start: h.start, end: h.end, ...q, note: '', color: 'amber', tags: [], label: '', fraction: h.fraction, createdAt: 3000, updatedAt: 3000 })
    await store.remove('annotation', 'gone')

    const ex = (await buildExchange(store, bookId))!
    expect(ex).toMatchObject({ v: 1, title: 'Pride and Prejudice' })
    expect(ex.author).toMatch(/Austen/)
    expect(ex.position!.progress).toBeCloseTo(p.fraction, 3)
    expect(ex.position!.quote.length).toBeGreaterThan(10)
    expect(ex.position!.quote.length).toBeLessThanOrEqual(60)
    expect(ex.position!.at).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/)
    expect(ex.bookmarks).toEqual([{ id: 'b1', progress: expect.any(Number), quote: expect.any(String), label: 'Chapter 2', at: new Date(2000).toISOString(), deleted: false }])
    expect(ex.highlights.find(x => x.id === 'h1')).toMatchObject({ text: q.exact, note: 'famous', at: new Date(1000).toISOString(), deleted: false })
    const tomb = ex.highlights.find(x => x.id === 'gone')!
    expect(tomb.deleted).toBe(true)
    expect(Date.parse(tomb.at)).toBeGreaterThan(3000)       // the delete is newer than the last edit
    // never anything but metadata, progress and notes
    expect(Object.keys(ex).sort()).toEqual(['author', 'bookmarks', 'highlights', 'position', 'title', 'v'])
    expect(JSON.stringify(ex).length).toBeLessThan(5000)
  })
  it('caps highlight text at 400 characters and leaves out the Leaf’s own position row', async () => {
    await store.put<Annotation>('annotation', 'long', { bookId, kind: 'highlight', section: 0, start: 0, end: 900, exact: 'y'.repeat(900), prefix: '', suffix: '', note: '', color: 'amber', tags: [], label: '', fraction: 0, createdAt: 1, updatedAt: 1 })
    await store.put<Position>('position', `${bookId}:${LEAF_CLOUD_DEVICE}`, { bookId, deviceId: LEAF_CLOUD_DEVICE, deviceName: 'SAGA Leaf', section: 0, offset: 0, fraction: 0.5, snippet: '', at: store.clock.tick() })
    const ex = (await buildExchange(store, bookId))!
    expect(ex.highlights[0].text.length).toBe(400)
    expect(ex.position).toBeUndefined()
  })
  it('maps Leaf-made annotation ids back to the Leaf’s id', () => {
    expect(exIdOf('leafc-abc')).toBe('abc')
    expect(exIdOf('h123')).toBe('h123')
  })
})

describe('merging exchange documents', () => {
  it('position: newest at wins, an older one never moves it', () => {
    const a = doc({ position: { progress: 0.4, quote: 'a', at: T(10) } })
    const b = doc({ position: { progress: 0.2, quote: 'b', at: T(5) } })
    expect(mergeExchange(a, b).position!.progress).toBe(0.4)
    expect(mergeExchange(b, a).position!.progress).toBe(0.4)
  })
  it('bookmarks and highlights: union by id, newest at wins', () => {
    const a = doc({ highlights: [{ id: 'x', progress: 0.1, text: 't', note: 'old', at: T(1), deleted: false }, { id: 'y', progress: 0.2, text: 'u', note: '', at: T(1), deleted: false }] })
    const b = doc({ highlights: [{ id: 'x', progress: 0.1, text: 't', note: 'new', at: T(2), deleted: false }], bookmarks: [{ id: 'm', progress: 0.3, quote: 'q', label: 'L', at: T(1), deleted: false }] })
    const m = mergeExchange(a, b)
    expect(m.highlights.map(h => [h.id, h.note])).toEqual([['x', 'new'], ['y', '']])
    expect(m.bookmarks.map(x => x.id)).toEqual(['m'])
    expect(mergeExchange(b, a)).toEqual(m)                   // order-independent
  })
  it('tombstones win when newer, are kept, and an older copy doesn’t resurrect them', () => {
    const live = doc({ bookmarks: [{ id: 'm', progress: 0.3, quote: 'q', label: 'L', at: T(1), deleted: false }] })
    const dead = doc({ bookmarks: [{ id: 'm', progress: 0.3, quote: 'q', label: 'L', at: T(2), deleted: true }] })
    const m = mergeExchange(live, dead)
    expect(m.bookmarks).toEqual([expect.objectContaining({ id: 'm', deleted: true })])
    expect(mergeExchange(m, live).bookmarks[0].deleted).toBe(true)
  })
  it('rejects malformed documents and entries', () => {
    expect(parseExchange(null)).toBeNull()
    expect(parseExchange({ v: 2 })).toBeNull()
    const p = parseExchange({ v: 1, title: 'x', highlights: [{ id: 'ok', at: T(1), progress: 2, text: 'z'.repeat(500) }, { at: T(1) }, { id: 'noat' }] })!
    expect(p.highlights).toHaveLength(1)
    expect(p.highlights[0]).toMatchObject({ id: 'ok', progress: 1, deleted: false })
    expect(p.highlights[0].text.length).toBe(400)
  })
})

describe('applying Leaf documents to the local store', () => {
  it('creates highlights and bookmarks through the store, anchored by quote', async () => {
    const h = placeOf(PHRASE)
    const r = await applyExchange(store, bookId, doc({
      highlights: [{ id: 'L1', progress: h.fraction + 0.01, text: PHRASE, note: 'from leaf', at: T(1), deleted: false }],
      bookmarks: [{ id: 'L2', progress: 0.5, quote: '', label: 'Middle', at: T(1), deleted: false }],
    }))
    expect(r.annotations).toBe(2)
    const a = (await store.db.annotations.get('leafc-L1'))!
    expect(a).toMatchObject({ kind: 'note', note: 'from leaf', section: h.section, start: h.start, orphaned: false, origin: 'SAGA Leaf' })
    expect(a._c).toBeTruthy()                                 // written via store.put, so the op log / account sync sees it
    expect((await store.db.ops.toArray()).some(o => o.key === 'leafc-L1')).toBe(true)
    const bm = (await store.db.annotations.get('leafc-L2'))!
    expect(bm.kind).toBe('bookmark')
    expect(bm.fraction).toBeCloseTo(0.5, 2)
    // and they go back out with the Leaf's own ids
    const ex = (await buildExchange(store, bookId))!
    expect(ex.highlights.map(x => x.id)).toEqual(['L1'])
    expect(ex.bookmarks.map(x => x.id)).toEqual(['L2'])
  })
  it('newest wins: older Leaf edits don’t overwrite newer app edits', async () => {
    const h = placeOf(PHRASE)
    const q = quoteAt(texts[h.section], h.start, h.end)
    const now = Date.now()
    await store.put<Annotation>('annotation', 'h1', { bookId, kind: 'note', section: h.section, start: h.start, end: h.end, ...q, note: 'app', color: 'amber', tags: [], label: '', fraction: h.fraction, createdAt: now, updatedAt: now })
    await applyExchange(store, bookId, doc({ highlights: [{ id: 'h1', progress: h.fraction, text: q.exact, note: 'stale', at: new Date(now - 60_000).toISOString(), deleted: false }] }))
    expect((await store.db.annotations.get('h1'))!.note).toBe('app')
    await applyExchange(store, bookId, doc({ highlights: [{ id: 'h1', progress: h.fraction, text: q.exact, note: 'leaf', at: new Date(now + 60_000).toISOString(), deleted: false }] }))
    expect((await store.db.annotations.get('h1'))!.note).toBe('leaf')
  })
  it('tombstones delete, and don’t create what was never here', async () => {
    const h = placeOf(PHRASE)
    const q = quoteAt(texts[h.section], h.start, h.end)
    await store.put<Annotation>('annotation', 'h1', { bookId, kind: 'highlight', section: h.section, start: h.start, end: h.end, ...q, note: '', color: 'amber', tags: [], label: '', fraction: h.fraction, createdAt: 1, updatedAt: 1 })
    await applyExchange(store, bookId, doc({ highlights: [
      { id: 'h1', progress: h.fraction, text: q.exact, note: '', at: T(1), deleted: true },
      { id: 'never', progress: 0.1, text: 'x', note: '', at: T(1), deleted: true },
    ] }))
    expect((await store.db.annotations.get('h1'))!.deleted).toBe(true)
    expect(await store.db.annotations.get('leafc-never')).toBeUndefined()
    // an older live copy doesn't resurrect it
    await applyExchange(store, bookId, doc({ highlights: [{ id: 'h1', progress: h.fraction, text: q.exact, note: '', at: T(0), deleted: false }] }))
    expect((await store.db.annotations.get('h1'))!.deleted).toBe(true)
  })
  it('moves the position only when the Leaf’s is newer', async () => {
    const p = placeOf(LATER)
    const quote = quoteAtPlace(texts, p.section, p.start)
    const old = new Date(Date.now() - 3600_000).toISOString()
    await store.put<Position>('position', `${bookId}:${store.deviceId}`, { bookId, deviceId: store.deviceId, deviceName: 'Phone', section: 0, offset: 0, fraction: 0, snippet: '', at: store.clock.tick() })
    expect((await applyExchange(store, bookId, doc({ position: { progress: p.fraction, quote, at: old } }))).position).toBe(false)
    const fresh = new Date(Date.now() + 1000).toISOString()
    expect((await applyExchange(store, bookId, doc({ position: { progress: p.fraction, quote, at: fresh } }))).position).toBe(true)
    const row = (await store.db.positions.get(`${bookId}:${LEAF_CLOUD_DEVICE}`))!
    expect(row).toMatchObject({ deviceName: 'SAGA Leaf', section: p.section })
    expect(Math.abs(row.offset - p.start)).toBeLessThan(20)
  })
})

describe('bridge: pull and push through leaf_state', () => {
  function fakeApi(leafRows: LeafStateRow[]) {
    const upserts: { book_id: string; data: ExchangeV1; updated_at: string }[][] = []
    const sinces: (string | undefined)[] = []
    const api: LeafStateApi = {
      async listLeaf(since) { sinces.push(since); return leafRows.filter(r => !since || r.updated_at > since) },
      async upsertApp(rows) { upserts.push(rows) },
    }
    return { api, upserts, sinces }
  }
  it('skips rows for books the app doesn’t have, and remembers the last pull per user', async () => {
    const f = fakeApi([
      { book_id: 'ffffffffffffffff', data: doc({ highlights: [{ id: 'z', progress: 0.1, text: 'x', note: '', at: T(1), deleted: false }] }), updated_at: '2026-12-01T12:00:01.000000+00:00' },
      { book_id: bookId, data: doc({ bookmarks: [{ id: 'k', progress: 0.2, quote: '', label: '', at: T(2), deleted: false }] }), updated_at: '2026-12-01T12:00:02.000000+00:00' },
    ])
    const br = new LeafCloudBridge(store, f.api, 'user-1')
    const r = await br.pull()
    expect(r).toEqual({ pulled: 2, applied: 1, skipped: 1 })
    expect(await store.db.annotations.get('leafc-z')).toBeUndefined()
    expect((await br.meta()).lastPull).toBe('2026-12-01T12:00:02.000000+00:00')
    await br.pull()
    expect(f.sinces).toEqual([undefined, '2026-12-01T12:00:02.000000+00:00'])
    expect((await new LeafCloudBridge(store, f.api, 'user-2').meta()).lastPull).toBeNull()
  })
  it('pushes source=app rows only for books that changed since the last push', async () => {
    const f = fakeApi([])
    const br = new LeafCloudBridge(store, f.api, 'user-1')
    expect(await br.push()).toBe(0)                           // nothing read or noted yet
    await store.put<Position>('position', `${bookId}:${store.deviceId}`, { bookId, deviceId: store.deviceId, deviceName: 'Phone', section: 1, offset: 10, fraction: 0.01, snippet: '', at: store.clock.tick() })
    expect(await br.push()).toBe(1)
    expect(f.upserts[0][0].book_id).toBe(bookId)
    expect(f.upserts[0][0].data.v).toBe(1)
    expect(await br.push()).toBe(0)                           // unchanged
    await store.put<Position>('position', `${bookId}:${store.deviceId}`, { section: 1, offset: 500, at: store.clock.tick() })
    expect(await br.push()).toBe(1)
  })
})

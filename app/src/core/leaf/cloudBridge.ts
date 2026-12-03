// SAGA Leaf cloud bridge. A Leaf paired to the account (Settings → Pair a SAGA
// Leaf) reads and writes Supabase public.leaf_state through the leaf-sync edge
// function; the app reads and writes the same table directly (row-level
// security: user_id = auth.uid()). Each side owns its own rows:
//   source = 'app'   what this app knows about a book (written here)
//   source = 'leaf'  what the Leaf knows about it (only read here)
// Rows hold the v1 exchange JSON below: metadata, reading position, bookmarks
// and highlights. Never book files.
//
// Leaf changes are merged into the LOCAL store through the same write path the
// UI uses (store.put / store.remove), so the account's normal saga_sync sync
// carries them to the user's other devices. This module never touches saga_sync.
//
// Places are exchanged as a fraction of the whole book's text plus a quote,
// because the Leaf reads a converted plain-text copy whose offsets differ from
// the app's. The quote is located with the same anchor helpers the local Wi-Fi
// Leaf sync uses (core/anchor: findQuote, absoluteFraction, quoteAt).
import type { Store } from '../store'
import type { Clocked } from '../db'
import type { Annotation, Book, Position } from '../types'
import { bookTexts } from '../library'
import { findQuote, absoluteFraction, fromFraction, quoteAt, snippetAt } from '../anchor'
import { hlcTime, sha256 } from '../util'

// ---------------------------------------------------------------- exchange format v1
export interface ExPosition { progress: number; quote: string; at: string }
export interface ExBookmark { id: string; progress: number; quote: string; label: string; at: string; deleted: boolean }
export interface ExHighlight { id: string; progress: number; text: string; note: string; at: string; deleted: boolean }
export interface ExchangeV1 { v: 1; title: string; author: string; position?: ExPosition; bookmarks: ExBookmark[]; highlights: ExHighlight[] }

export const LEAF_CLOUD_DEVICE = 'leaf-cloud'     // position row `${bookId}:leaf-cloud`; 'leaf-' prefix makes the reader jump by offset
export const LEAF_CLOUD_NAME = 'SAGA Leaf'
const ID_PREFIX = 'leafc-'                         // local id of an annotation first made on the Leaf
const WINDOW = 0.03                                // a quote must match within ±3% of the stated progress
const QUOTE_CHARS = 60
const TEXT_CHARS = 400

const iso = (ms: number) => new Date(ms || 0).toISOString()
const ms = (s: string | undefined) => { const t = s ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : 0 }
const clamp01 = (n: unknown) => { const x = Number(n); return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0 }
const round4 = (n: number) => Math.round(n * 10000) / 10000
/** Leaf id <-> local annotation id. Ids made here travel unchanged. */
export const exIdOf = (localId: string) => (localId.startsWith(ID_PREFIX) ? localId.slice(ID_PREFIX.length) : localId)

/** When an annotation last changed, including a delete (store.remove stamps only the clock). */
function annAt(a: Clocked<Annotation>) {
  const del = a.deleted ? hlcTime(a._c?.deleted) : 0
  return Math.max(a.updatedAt || 0, del)
}

// ---------------------------------------------------------------- locator <-> progress
/** ~60 characters at a place, starting at a word boundary. */
export function quoteAtPlace(texts: string[], section: number, offset: number) {
  const t = texts[section] ?? ''
  const words = snippetAt(t, Math.min(Math.max(0, offset), t.length), 40)
  if (words.length <= QUOTE_CHARS) return words
  const cut = words.slice(0, QUOTE_CHARS), sp = cut.lastIndexOf(' ')
  return sp > 30 ? cut.slice(0, sp) : cut
}

/** Progress (fraction of the whole book's text) to a place, nudged to an exact
 *  match of `quote` when one lies within ±3% of the progress. */
export function resolveProgress(texts: string[], progress: number, quote?: string): { section: number; start: number; end: number; fraction: number; matched: boolean } {
  const p = clamp01(progress)
  const lens = texts.map(t => t.length)
  if (quote?.trim() && texts.length) {
    const m = findQuote(texts, { exact: quote }, { fraction: p })
    if (m) {
      const f = absoluteFraction(lens, m.section, m.start)
      if (Math.abs(f - p) <= WINDOW) return { section: m.section, start: m.start, end: m.end, fraction: f, matched: true }
    }
  }
  if (!texts.length) return { section: -1, start: 0, end: 0, fraction: p, matched: false }
  const at = fromFraction(lens, p)
  return { section: at.section, start: at.offset, end: at.offset, fraction: p, matched: false }
}

// ---------------------------------------------------------------- build (app -> exchange)
export async function buildExchange(store: Store, bookId: string, tx?: string[]): Promise<ExchangeV1 | null> {
  const book = await store.db.books.get(bookId)
  if (!book || book.deleted) return null
  const texts = tx ?? (await bookTexts(store, bookId)).map(t => t.text)
  const lens = texts.map(t => t.length)
  const ex: ExchangeV1 = { v: 1, title: book.title, author: book.author, bookmarks: [], highlights: [] }

  // The app's own reading (any device but the Leaf's cloud row, which came from here).
  const pos = (await store.db.positions.where('bookId').equals(bookId).toArray())
    .filter(p => !p.deleted && p.deviceId !== LEAF_CLOUD_DEVICE)
    .sort((a, b) => (a.at < b.at ? 1 : -1))[0]
  if (pos) {
    const known = pos.section >= 0 && pos.section < texts.length
    const progress = known ? absoluteFraction(lens, pos.section, pos.offset) : clamp01(pos.fraction)
    const quote = known ? quoteAtPlace(texts, pos.section, pos.offset) : (pos.snippet ?? '').slice(0, QUOTE_CHARS)
    ex.position = { progress: round4(progress), quote, at: iso(hlcTime(pos.at)) }
  }

  const anns = (await store.db.annotations.where('bookId').equals(bookId).toArray()).sort((a, b) => (a.id < b.id ? -1 : 1))
  for (const a of anns) {
    const placed = !a.orphaned && a.section >= 0 && a.section < texts.length
    const progress = round4(placed ? absoluteFraction(lens, a.section, a.start) : clamp01(a.fraction))
    const at = iso(annAt(a)), deleted = !!a.deleted, id = exIdOf(a.id)
    if (a.kind === 'bookmark') {
      const quote = placed ? quoteAtPlace(texts, a.section, a.start) : (a.exact ?? '').replace(/\s+/g, ' ').trim().slice(0, QUOTE_CHARS)
      ex.bookmarks.push({ id, progress, quote, label: a.label ?? '', at, deleted })
    } else {
      ex.highlights.push({ id, progress, text: (a.exact ?? '').slice(0, TEXT_CHARS), note: a.note ?? '', at, deleted })
    }
  }
  return ex
}

// ---------------------------------------------------------------- merge (pure)
function unionById<T extends { id: string; at: string }>(a: T[] = [], b: T[] = []): T[] {
  const out = new Map<string, T>()
  for (const x of [...a, ...b]) {
    if (!x || typeof x.id !== 'string' || !x.id) continue
    const cur = out.get(x.id)
    if (!cur || ms(x.at) > ms(cur.at)) out.set(x.id, x)    // tombstones are ordinary entries: they win when newer and are kept
  }
  return [...out.values()].sort((x, y) => (x.id < y.id ? -1 : 1))
}
/** Merge two exchange documents: position newest `at` wins; bookmarks and
 *  highlights union by id, newest `at` wins; deletes are tombstones that stay. */
export function mergeExchange(base: ExchangeV1 | null | undefined, incoming: ExchangeV1): ExchangeV1 {
  if (!base) return { ...incoming, bookmarks: unionById(incoming.bookmarks), highlights: unionById(incoming.highlights) }
  const position = !base.position ? incoming.position : !incoming.position ? base.position : ms(incoming.position.at) > ms(base.position.at) ? incoming.position : base.position
  return {
    v: 1, title: base.title || incoming.title, author: base.author || incoming.author,
    ...(position ? { position } : {}),
    bookmarks: unionById(base.bookmarks, incoming.bookmarks),
    highlights: unionById(base.highlights, incoming.highlights),
  }
}

/** Accepts only well-formed v1 documents; drops malformed entries. */
export function parseExchange(data: unknown): ExchangeV1 | null {
  const d = data as Partial<ExchangeV1> | null
  if (!d || typeof d !== 'object' || d.v !== 1) return null
  const str = (x: unknown) => (typeof x === 'string' ? x : '')
  const pos = d.position && typeof d.position === 'object' && ms(d.position.at) ? { progress: clamp01(d.position.progress), quote: str(d.position.quote), at: str(d.position.at) } : undefined
  const bms = (Array.isArray(d.bookmarks) ? d.bookmarks : []).filter(b => b && typeof b.id === 'string' && b.id && ms(b.at))
    .map(b => ({ id: b.id, progress: clamp01(b.progress), quote: str(b.quote), label: str(b.label), at: b.at, deleted: !!b.deleted }))
  const hls = (Array.isArray(d.highlights) ? d.highlights : []).filter(h => h && typeof h.id === 'string' && h.id && ms(h.at))
    .map(h => ({ id: h.id, progress: clamp01(h.progress), text: str(h.text).slice(0, TEXT_CHARS), note: str(h.note), at: h.at, deleted: !!h.deleted }))
  return { v: 1, title: str(d.title), author: str(d.author), ...(pos ? { position: pos } : {}), bookmarks: bms, highlights: hls }
}

// ---------------------------------------------------------------- apply (exchange -> local store)
export interface ApplyResult { position: boolean; annotations: number }

/** Merge a Leaf document into the local store, using the UI's write path. Only
 *  entries newer than what this device has are written. */
export async function applyExchange(store: Store, bookId: string, ex: ExchangeV1, tx?: string[]): Promise<ApplyResult> {
  const res: ApplyResult = { position: false, annotations: 0 }
  const book = await store.db.books.get(bookId)
  if (!book || book.deleted) return res
  const texts = tx ?? (await bookTexts(store, bookId)).map(t => t.text)
  const lens = texts.map(t => t.length)

  if (ex.position) {
    const remoteMs = ms(ex.position.at)
    const rows = (await store.db.positions.where('bookId').equals(bookId).toArray()).filter(p => !p.deleted)
    const newest = Math.max(0, ...rows.map(r => hlcTime(r.at)))
    if (remoteMs > newest) {
      const m = resolveProgress(texts, ex.position.progress, ex.position.quote)
      const at = `${String(remoteMs).padStart(15, '0')}:00000:${LEAF_CLOUD_DEVICE}`
      await store.put<Position>('position', `${bookId}:${LEAF_CLOUD_DEVICE}`, {
        bookId, deviceId: LEAF_CLOUD_DEVICE, deviceName: LEAF_CLOUD_NAME, section: Math.max(0, m.section), offset: m.start,
        fraction: m.fraction, snippet: ex.position.quote || (m.section >= 0 ? quoteAtPlace(texts, m.section, m.start) : ''), at,
      })
      store.clock.observe(at)
      res.position = true
    }
  }

  const items: { kind: 'bookmark' | 'highlight'; id: string; progress: number; text: string; note: string; label: string; at: string; deleted: boolean }[] = [
    ...ex.bookmarks.map(b => ({ kind: 'bookmark' as const, id: b.id, progress: b.progress, text: b.quote, note: '', label: b.label, at: b.at, deleted: b.deleted })),
    ...ex.highlights.map(h => ({ kind: 'highlight' as const, id: h.id, progress: h.progress, text: h.text, note: h.note, label: '', at: h.at, deleted: h.deleted })),
  ]
  for (const it of items) {
    const remoteMs = ms(it.at)
    const own = await store.db.annotations.get(it.id)
    const localId = own && own.bookId === bookId ? it.id : ID_PREFIX + it.id
    const cur = own && own.bookId === bookId ? own : await store.db.annotations.get(localId)
    if (cur && cur.bookId !== bookId) continue
    if (cur && remoteMs <= annAt(cur)) continue                 // this device has the same or a newer version
    if (it.deleted) {
      if (cur && !cur.deleted) { await store.put<Annotation>('annotation', localId, { deleted: true, updatedAt: remoteMs }); res.annotations++ }
      continue                                                  // a tombstone for something never seen here: nothing to resurrect
    }
    if (cur) {
      const patch: Partial<Annotation> = { updatedAt: remoteMs }
      if (it.kind === 'highlight' && it.note !== cur.note) patch.note = it.note
      if (it.kind === 'bookmark' && it.label && it.label !== cur.label) patch.label = it.label
      if (cur.deleted) patch.deleted = false
      await store.put<Annotation>('annotation', localId, patch); res.annotations++
      continue
    }
    const m = resolveProgress(texts, it.progress, it.text)
    const placed = m.section >= 0 && (m.matched || it.kind === 'bookmark')
    const end = it.kind === 'bookmark' ? m.start : m.end
    const q = placed ? quoteAt(texts[m.section], m.start, it.kind === 'bookmark' ? Math.min(texts[m.section].length, m.start + 80) : end) : { exact: it.text, prefix: '', suffix: '' }
    await store.put<Annotation>('annotation', localId, {
      bookId, kind: it.kind === 'highlight' ? (it.note ? 'note' : 'highlight') : 'bookmark',
      section: placed ? m.section : -1, start: placed ? m.start : 0, end: placed ? end : 0, ...q,
      note: it.note, color: 'amber', tags: [], label: it.label, fraction: placed ? absoluteFraction(lens, m.section, m.start) : it.progress,
      createdAt: remoteMs, updatedAt: remoteMs, orphaned: !placed, origin: LEAF_CLOUD_NAME,
    })
    res.annotations++
  }
  return res
}

// ---------------------------------------------------------------- bridge
export interface LeafStateRow { book_id: string; data: unknown; updated_at: string }
export interface LeafStateApi {
  /** Rows written by the Leaf (source = 'leaf'), updated after `since` when given. */
  listLeaf(since?: string): Promise<LeafStateRow[]>
  /** Upsert this app's rows (source = 'app'). */
  upsertApp(rows: { book_id: string; data: ExchangeV1; updated_at: string }[]): Promise<void>
}
export interface BridgeMeta { lastPull: string | null; pushed: Record<string, string> }
export interface BridgeResult { pulled: number; applied: number; skipped: number; pushed: number }

export class LeafCloudBridge {
  constructor(private store: Store, private api: LeafStateApi, private userId: string) {}
  private get key() { return `leafCloud:${this.userId}` }
  async meta(): Promise<BridgeMeta> { return { lastPull: null, pushed: {}, ...(await this.store.getMeta<Partial<BridgeMeta>>(this.key, {})) } }
  private async save(m: BridgeMeta) { await this.store.db.meta.put({ key: this.key, value: m }) }

  /** Pull Leaf rows newer than the last pull and merge them into the local store. */
  async pull(): Promise<{ pulled: number; applied: number; skipped: number }> {
    const m = await this.meta()
    const rows = await this.api.listLeaf(m.lastPull ?? undefined)
    let applied = 0, skipped = 0, newest = m.lastPull ?? ''
    for (const row of rows) {
      if (row.updated_at > newest) newest = row.updated_at
      const ex = parseExchange(row.data)
      const book = await this.store.db.books.get(row.book_id)
      if (!ex || !book || book.deleted) { skipped++; continue }    // a book this app doesn't have
      const r = await applyExchange(this.store, row.book_id, ex)
      applied += (r.position ? 1 : 0) + r.annotations
    }
    if (newest && newest !== m.lastPull) await this.save({ ...(await this.meta()), lastPull: newest })
    return { pulled: rows.length, applied, skipped }
  }

  /** Upsert an app row for every book whose position or notes changed since the last push. */
  async push(): Promise<number> {
    const m = await this.meta()
    const books = (await this.store.db.books.toArray()).filter(b => !b.deleted) as Book[]
    const rows: { book_id: string; data: ExchangeV1; updated_at: string }[] = []
    const digests: Record<string, string> = {}
    for (const b of books) {
      const ex = await buildExchange(this.store, b.id)
      if (!ex || (!ex.position && !ex.bookmarks.length && !ex.highlights.length)) continue
      const d = (await sha256(new TextEncoder().encode(JSON.stringify(ex)))).slice(0, 24)
      if (m.pushed[b.id] === d) continue
      rows.push({ book_id: b.id, data: ex, updated_at: new Date().toISOString() })
      digests[b.id] = d
    }
    for (let i = 0; i < rows.length; i += 25) await this.api.upsertApp(rows.slice(i, i + 25))
    if (rows.length) await this.save({ ...(await this.meta()), pushed: { ...m.pushed, ...digests } })
    return rows.length
  }

  async sync(): Promise<BridgeResult> { const p = await this.pull(); const pushed = await this.push(); return { ...p, pushed } }
}

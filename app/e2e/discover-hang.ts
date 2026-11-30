// Discover when Gutendex topic= and search= lists hang (only Popular answers): run against the BUILT app.
// Usage: npm run build && npx vite preview --port 4173 &  APP=http://127.0.0.1:4173 npx tsx e2e/discover-hang.ts
import { chromium } from 'playwright-core'
import { mockSources, mockGutendex, type ProxyHandler } from './mocks'

const APP = process.env.APP ?? 'http://127.0.0.1:4173'
const EXE = process.env.CHROME ?? '/opt/pw-browsers/chromium'
let bad = 0
const check = (ok: boolean, msg: string) => { console.log(`${ok ? '✓' : '✗'} ${msg}`); if (!ok) bad++ }

const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] }).catch(() => chromium.launch({ args: ['--no-sandbox'] }))
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' })
const hung: string[] = []
const hang: ProxyHandler = t => {
  if (t.hostname === 'gutendex.com' && (t.searchParams.has('topic') || t.searchParams.has('search'))) { hung.push(t.search); return new Promise(() => {}) }
  return null
}
const base = await mockSources(ctx, {})
await mockGutendex(ctx, { pageSize: 32, extra: 150, handlers: [hang, ...base] })
const page = await ctx.newPage()
const errors: string[] = []
page.on('pageerror', e => errors.push(e.message))

await page.goto(APP + '/#/catalog')
await page.waitForSelector('[data-row=popular] .book-tile[data-card]', { timeout: 15_000 })
check(true, 'Popular row renders real cards')
await page.locator('[data-row="topic:Fiction"]').scrollIntoViewIfNeeded()
// wait past the short timeout (8 s, one retry) for the topic rows
try { await page.waitForSelector('[data-row="topic:Fiction"] .book-tile[data-card]', { timeout: 40_000 }); check(true, 'Fiction row renders real cards') } catch { check(false, 'Fiction row renders real cards') }
const fiction = await page.$$eval('[data-row="topic:Fiction"] .book-tile[data-card]', els => els.map(e => e.querySelector('h3')?.textContent?.trim() ?? ''))
check(fiction.length > 0 && fiction.every(Boolean), `Fiction cards have titles (${fiction.length})`)
check(await page.locator('[data-row="topic:Fiction"] .book-tile.skel').count() === 0, 'no skeletons left on Fiction')
check(hung.some(s => s.includes('topic=Fiction')), 'the topic request was really made (and hung)')
// the grid behind the topic chip falls back too
await page.goto(APP + '/#/catalog?topic=Mystery')
try { await page.waitForSelector('[data-testid=discover-grid] .book-tile[data-card]', { timeout: 40_000 }); check(true, 'Mystery topic grid renders real cards') } catch { check(false, 'Mystery topic grid renders real cards') }
// search hangs: error / try-again banner (or hits that did load), not an endless spinner
await page.goto(APP + '/#/catalog?q=mystery')
try { await page.waitForFunction(() => !document.querySelector('[data-testid=discover-grid] .book-tile.skel'), null, { timeout: 40_000 }); check(true, 'search stops spinning within the short timeout') } catch { check(false, 'search stops spinning within the short timeout') }
check(errors.length === 0, 'no page errors ' + errors.slice(0, 3).join('; '))
await browser.close()
process.exit(bad ? 1 : 0)

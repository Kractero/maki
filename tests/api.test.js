import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

let Database
try {
  Database = (await import('better-sqlite3')).default
} catch {
  Database = (await import('node:sqlite')).DatabaseSync
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BASE_TS = 1735689600 // 2025-01-01T00:00:00Z
const SEED = []
for (let i = 0; i < 30; i++) {
  SEED.push(['testlandia', 'seller_one', 123, 'l', 100 + i, 4, BASE_TS + i * 86400, 'Test Card'])
  SEED.push(['buyer_two', 'testlandia', 456, 'c', 0, 4, BASE_TS + i * 86400 + 3600, 'Other Card'])
}
SEED.push(['old_buyer', 'old_seller', 789, 'e', 0.01, 1, BASE_TS - 86400 * 100, 'Ancient Card'])
const MAX_TS = Math.max(...SEED.map(r => r[6]))

let server, base, tmp
let reqN = 0

async function req(path, opts = {}) {
  reqN++
  const ip = `198.51.${Math.floor(reqN / 250)}.${reqN % 250}`
  const res = await fetch(base + path, {
    ...opts,
    headers: { 'X-Forwarded-For': ip, ...(opts.headers || {}) },
  })
  const text = await res.text()
  let body
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.status, body }
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) })
    s.on('error', rej)
  })
}

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'maki-test-'))
  const db = new Database(join(tmp, 'trades.db'))
  db.exec(`CREATE TABLE trades (buyer TEXT, seller TEXT, card_id INTEGER, category TEXT, price REAL, season INTEGER, timestamp INTEGER, card_name TEXT);
           CREATE TABLE records (records INTEGER, last_updated INTEGER)`)
  const ins = db.prepare('INSERT INTO trades VALUES (?,?,?,?,?,?,?,?)')
  for (const row of SEED) ins.run(...row)
  db.prepare('INSERT INTO records VALUES (?, ?)').run(SEED.length, Math.floor(Date.now() / 1000))
  db.close()
  const port = await freePort()
  base = `http://127.0.0.1:${port}`
  server = spawn(process.execPath, [join(repoRoot, 'app.js')], {
    cwd: tmp,
    env: { ...process.env, PORT: String(port), API_KEY: 'testkey' },
    stdio: 'ignore',
  })
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(base + '/api/health')
      if (r.ok) return
    } catch {}
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error('server did not start')
})

after(async () => {
  server?.kill('SIGTERM')
  if (server && server.exitCode === null) {
    // Windows cannot delete the seeded DB while the child still holds it open.
    await Promise.race([
      new Promise(resolve => server.once('exit', resolve)),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ])
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

test('health and unfiltered trades', async () => {
  assert.equal((await req('/api/health')).status, 200)
  const { status, body } = await req('/api/trades?limit=5')
  assert.equal(status, 200)
  assert.equal(body.count, SEED.length)
  assert.equal(body.trades.length, 5)
  assert.equal(body.trades[0].timestamp, MAX_TS)
})

test('cardid present returns its trades (count field absent when filtered, preserved quirk)', async () => {
  const { status, body } = await req('/api/trades?cardid=123&limit=100')
  assert.equal(status, 200)
  assert.equal(body.trades.length, 30)
  assert.ok(body.trades.every(t => t.card_id === 123))
  assert.equal('count' in body, false)
})

test('zero-result shapes are preserved per endpoint', async () => {
  const trades = await req('/api/trades?cardid=999999999&limit=5')
  assert.equal(trades.status, 500)
  assert.match(trades.body.error, /reading 'count'/)
  const paged = await req('/api/trades-paginated?cardid=999999999&limit=5')
  assert.equal(paged.status, 200)
  assert.deepEqual(paged.body, [])
  const total = await req('/api/tradestotal?cardid=999999999')
  assert.equal(total.status, 200)
  assert.equal(total.body.count, 0)
})

test('filters: buyer/seller/season/price ranges', async () => {
  const buyer = await req('/api/trades?buyer=Testlandia&limit=5')
  assert.equal(buyer.status, 200)
  assert.ok(buyer.body.trades.every(t => t.buyer === 'testlandia'))
  const bySeller = await req('/api/trades?seller=testlandia&limit=100')
  assert.equal(bySeller.body.trades.length, 30)
  const gifts = await req('/api/trades?price=0&limit=5')
  assert.ok(gifts.body.trades.every(t => t.price === 0))
  const cheap = await req('/api/trades?maxprice=2&limit=-1')
  assert.equal(cheap.status, 200)
  assert.equal(cheap.body.trades.length, SEED.filter(r => r[4] <= 2).length)
  const boundedCheap = await req('/api/trades?maxprice=2&limit=5')
  assert.equal(boundedCheap.status, 200)
  assert.ok(boundedCheap.body.trades.every(t => t.price <= 2))
  const dear = await req('/api/trades?minprice=100&limit=5')
  assert.ok(dear.body.trades.every(t => t.price >= 100))
  const season = await req('/api/trades?season=1&limit=5')
  assert.ok(season.body.trades.every(t => t.season === 1))
})

test('price absent / non-multiple / non-numeric short-circuit to the same zero shape', async () => {
  for (const p of ['777.77', '0.004', 'abc']) {
    const r = await req(`/api/trades?price=${p}&limit=5`)
    assert.equal(r.status, 500, p)
    assert.match(r.body.error, /reading 'count'/, p)
  }
  const present = await req('/api/trades?price=0.01&limit=5')
  assert.equal(present.status, 200)
  assert.ok(present.body.trades.every(t => t.price === 0.01))
})

test('invalid inputs keep current upstream error shapes', async () => {
  assert.equal((await req('/api/trades?foo=bar')).status, 500)
  assert.match((await req('/api/trades?foo=bar')).body.error, /Invalid parameter foo/)
  assert.match((await req('/api/trades?category=banana&limit=5')).body.error, /Too many parameter values/)
  assert.match((await req('/api/trades?buyer=all&limit=5')).body.error, /Too few parameter values/)
  assert.equal((await req('/api/trades?limit=abc')).status, 500)
  const repeated = await req('/api/trades?limit=5&buyer=a&buyer=b')
  assert.equal(repeated.status, 500)
})

test('sincetime ISO works, epoch string keeps the NaN quirk', async () => {
  const ok = await req('/api/trades?sincetime=2025-01-01T00:00:00Z&limit=5')
  assert.equal(ok.status, 200)
  assert.ok(ok.body.trades.every(t => t.timestamp >= BASE_TS))
  const epoch = await req('/api/trades?sincetime=1735689600&limit=5')
  assert.equal(epoch.status, 500)
})

test('sortval text columns return monotonic order', async () => {
  const byBuyer = await req('/api/trades?sortval=buyer&sortorder=desc&limit=100')
  assert.equal(byBuyer.status, 200)
  const buyers = byBuyer.body.trades.map(t => t.buyer)
  assert.deepEqual(buyers, [...buyers].sort().reverse())
  const byPrice = await req('/api/trades?sortval=price&sortorder=desc&limit=5')
  assert.equal(byPrice.body.trades[0].price, Math.max(...SEED.map(r => r[4])))
})

test('combined filters and contradictions', async () => {
  const match = await req('/api/trades?cardid=123&season=4&limit=5')
  assert.equal(match.status, 200)
  const mismatch = await req('/api/trades?cardid=123&season=1&limit=5')
  assert.equal(mismatch.status, 500) // zero-result shape preserved
  const conflict = await req('/api/trades?price=1&minprice=100&limit=5')
  assert.equal(conflict.status, 500) // short-circuited zero-result shape preserved
})

test('daily and wrapped', async () => {
  const daily = await req('/api/daily?day=2025-01-01')
  assert.equal(daily.status, 200)
  assert.ok(daily.body.count >= 1)
  assert.equal((await req('/api/daily?day=not-a-date')).status, 400)
  const wrapped = await req('/api/trades-wrapped?nation=testlandia')
  assert.equal(wrapped.status, 200)
  assert.equal(wrapped.body.buyTot, 30)
})

test('latest-timestamp auth', async () => {
  assert.equal((await req('/api/latest-timestamp')).status, 403)
  const ok = await req('/api/latest-timestamp', { headers: { 'x-api-key': 'testkey' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.sincetime, MAX_TS + 1)
})

test('insert maintains the known-price set', async () => {
  const before = await req('/api/trades?price=4242.42&limit=5')
  assert.equal(before.status, 500) // absent -> short-circuit -> zero shape
  const ins = await fetch(base + '/api/insert', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'testkey', 'X-Forwarded-For': '198.51.100.9' },
    body: JSON.stringify({ trades: [{ buyer: 'bench_buyer', seller: 'bench_seller', card_id: 123, category: 'l', price: 4242.42, season: 4, timestamp: MAX_TS + 10, card_name: 'Test Card' }] }),
  })
  assert.equal(ins.status, 200)
  const after = await req('/api/trades?price=4242.42&cardid=123&limit=5')
  assert.equal(after.status, 200)
  assert.equal(after.body.trades.length, 1)
  assert.equal(after.body.trades[0].price, 4242.42)
  const noKey = await fetch(base + '/api/insert', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trades: [] }) })
  assert.equal(noKey.status, 403)
})

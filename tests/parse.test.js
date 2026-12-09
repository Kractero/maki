import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parse } from '../util/parse.js'

const KNOWN = new Set([0, 1, 100, 10000]) // prices in cents: 0, 0.01, 1, 100

test('buyer/seller: collated equality, spaces become underscores', () => {
  let [sql, params] = parse({ buyer: 'Test Landia' }, 1000)
  assert.ok(sql.includes('buyer COLLATE NOCASE = (?)'), sql)
  assert.deepEqual(params, ['Test_Landia'])
  ;[sql, params] = parse({ seller: 'some seller' }, 1000)
  assert.ok(sql.includes('seller COLLATE NOCASE = (?)'), sql)
  assert.deepEqual(params, ['some_seller'])
})

test('cardid: plain equality on card_id, value unchanged', () => {
  const [sql, params] = parse({ cardid: '85949' }, 1000)
  assert.ok(sql.includes('card_id = (?)'), sql)
  assert.deepEqual(params, ['85949'])
})

test('season: +season equality for data queries, numeric bind', () => {
  const [sql, params] = parse({ season: '4' }, 1000)
  assert.ok(sql.includes('+season = (?)'), sql)
  assert.deepEqual(params, [4])
})

test('season/price: count queries use plain equality so the existing indexes serve them', () => {
  assert.ok(parse({ season: '1' }, 50, 1, 'count')[0].includes('WHERE season = (?)'))
  assert.ok(parse({ season: '1' }, 1000)[0].includes('WHERE +season = (?)'))
  assert.ok(parse({ price: '0.01' }, 50, 1, 'count', KNOWN)[0].includes('WHERE price = (?)'))
  assert.ok(parse({ price: '0.01' }, 1000, undefined, undefined, KNOWN)[0].includes('WHERE +price = (?)'))
})

test('season: non-integer values can never match and short-circuit', () => {
  for (const value of ['abc', '1.5']) {
    const [sql, params] = parse({ season: value }, 1000)
    assert.ok(sql.includes('1 = 0'), `${value}: ${sql}`)
    assert.deepEqual(params, [])
  }
})

test('category: bounded queries steer to +category, counts/unbounded keep collate', () => {
  assert.ok(parse({ category: 'legendary' }, 1000)[0].includes('+category COLLATE NOCASE'), parse({ category: 'legendary' }, 1000)[0])
  assert.ok(parse({ category: 'legendary', limit: '-1' }, 1000)[0].includes('WHERE category COLLATE NOCASE'), parse({ category: 'legendary', limit: '-1' }, 1000)[0])
  assert.ok(parse({ category: 'legendary' }, 50, 1, 'count')[0].includes('WHERE category COLLATE NOCASE'), 'count method')
  assert.ok(parse({ category: 'legendary' }, 50, 1)[0].includes('+category COLLATE NOCASE'), 'paginated default limit')
})

test('category: full names map to stored codes', () => {
  assert.deepEqual(parse({ category: 'legendary' }, 1000)[1], ['l'])
  assert.deepEqual(parse({ category: 'ultra-rare' }, 1000)[1], ['ur'])
  assert.deepEqual(parse({ category: 'epic' }, 1000)[1], ['e'])
})

test('category invalid / all: current upstream shapes preserved', () => {
  const [badSql, badParams] = parse({ category: 'banana' }, 1000)
  assert.ok(!badSql.includes('WHERE'), badSql) // no condition, param still bound (runtime error upstream)
  assert.deepEqual(badParams, ['banana'])
  const [allSql, allParams] = parse({ category: 'All' }, 1000)
  assert.ok(!allSql.includes('WHERE'), allSql)
  assert.deepEqual(allParams, [])
})

test('price: present value uses +price equality and binds numerically', () => {
  const [sql, params] = parse({ price: '0.01' }, 1000, undefined, undefined, KNOWN)
  assert.ok(sql.includes('+price = (?)'), sql)
  assert.deepEqual(params, [0.01])
})

test('price: absent valid cent, non-multiple and non-numeric all short-circuit', () => {
  for (const value of ['777.77', '0.004', 'abc', '999999.99']) {
    const [sql, params] = parse({ price: value }, 1000, undefined, undefined, KNOWN)
    assert.ok(sql.includes('1 = 0'), `${value}: ${sql}`)
    assert.deepEqual(params, [])
  }
})

test('price: without a known set, and price=all, keep the original shape', () => {
  assert.ok(parse({ price: '777.77' }, 1000)[0].includes('+price = (?)'))
  const [sql, params] = parse({ price: 'all' }, 1000, undefined, undefined, KNOWN)
  assert.ok(sql.includes('+price = (?)'), sql)
  assert.deepEqual(params, []) // condition pushed, param skipped (preserved upstream quirk)
})

test('minprice/maxprice: plain range conditions; bounded maxprice steers with +price', () => {
  assert.ok(parse({ minprice: '100' }, 1000)[0].includes('price >= (?)'))
  assert.ok(parse({ maxprice: '1' }, 1000)[0].includes('+price <= CAST((?) AS NUMERIC)'), 'bounded maxprice')
  assert.ok(parse({ maxprice: '1', limit: '-1' }, 1000)[0].includes('WHERE price <= (?)'), 'unbounded maxprice')
  assert.ok(parse({ maxprice: '1' }, 50, 1, 'count')[0].includes('WHERE price <= (?)'), 'count maxprice')
})

test('sincetime/beforetime: ISO dates become epoch-second strings', () => {
  assert.deepEqual(parse({ sincetime: '2025-01-01T00:00:00Z' }, 1000)[1], ['1735689600'])
  assert.deepEqual(parse({ beforetime: '2025-01-01' }, 1000)[1], ['1735689600'])
})

test('sincetime: epoch strings and garbage become NaN params (preserved upstream quirk)', () => {
  assert.deepEqual(parse({ sincetime: '1735689600' }, 1000)[1], ['NaN'])
  assert.deepEqual(parse({ sincetime: 'whenever' }, 1000)[1], ['NaN'])
})

test('sort: text columns sort COLLATE NOCASE so the index order can be used', () => {
  for (const col of ['buyer', 'seller', 'category']) {
    const sql = parse({ sortval: col }, 1000)[0]
    assert.ok(sql.includes(`ORDER BY ${col.toUpperCase()} COLLATE NOCASE DESC`), `${col}: ${sql}`)
  }
  assert.ok(parse({ sortval: 'price' }, 1000)[0].includes('ORDER BY PRICE DESC'))
  assert.ok(parse({ sortval: 'timestamp', sortorder: 'asc' }, 1000)[0].includes('ORDER BY TIMESTAMP ASC'))
})

test('sort: unrecognised sortval/sortorder fall back to TIMESTAMP DESC', () => {
  assert.ok(parse({ sortval: 'nope', sortorder: 'sideways' }, 1000)[0].includes('ORDER BY TIMESTAMP DESC'))
})

test('limit/offset/page pass through as today', () => {
  assert.ok(parse({}, 1000)[0].endsWith('LIMIT 1000 OFFSET 0'))
  assert.ok(parse({ limit: '-1' }, 1000)[0].includes('LIMIT -1 OFFSET 0'))
  assert.ok(parse({ limit: '5', offset: '15' }, 1000)[0].includes('LIMIT 5 OFFSET 15'))
  assert.ok(parse({ limit: '50' }, 50, 3)[0].includes('LIMIT 50 OFFSET 100'))
})

test('unknown parameters throw', () => {
  assert.throws(() => parse({ nope: '1' }, 1000), /Invalid parameter nope/)
})

test('repeated parameters arrive as arrays and throw (preserved upstream behaviour)', () => {
  assert.throws(() => parse({ buyer: ['a', 'b'] }, 1000), TypeError)
  assert.throws(() => parse({ category: ['epic', 'rare'] }, 1000), TypeError)
})

test('contradictory price bounds short-circuit', () => {
  const [sql, params] = parse({ price: '1', minprice: '100' }, 1000, undefined, undefined, KNOWN)
  assert.ok(sql.includes('1 = 0'), sql)
  assert.deepEqual(params, [1, '100']) // price binds numerically on main, minprice stays a string
  const [sql2] = parse({ price: '100', maxprice: '1' }, 1000, undefined, undefined, KNOWN)
  assert.ok(sql2.includes('1 = 0'), sql2)
})

test('combined filters AND together in order', () => {
  const [sql, params] = parse({ cardid: '85949', season: '2', buyer: 'Some One' }, 1000)
  assert.ok(sql.includes('card_id = (?) AND +season = (?) AND buyer COLLATE NOCASE = (?)'), sql)
  assert.deepEqual(params, ['85949', 2, 'Some_One'])
})

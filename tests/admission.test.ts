import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { Admission } from '../apps/gateway/src/admission'
import type { Decision, Tool } from '../packages/contracts/src'

const tool: Tool = {
  serverId: 'server1',
  ref: 'a'.repeat(64),
  alias: 'docs_search',
  name: 'private_remote_name',
  description: 'internal_description',
  inputSchema: { type: 'object' },
}
const decision: Decision = {
  kind: 'permit',
  grantId: 'client1',
  hash: 'b'.repeat(64),
  refs: [tool.ref],
  rev: 7,
}
const start = Date.UTC(2026, 11, 12, 12)
const day = 86_400_000

afterEach(() => {
  vi.useRealTimers()
})

function setup(beforeTiming = false) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(start)
  const db = new DatabaseSync(':memory:')
  const dir = 'infra/migrations/gateway'
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    if (beforeTiming && name === '003_timing.sql') break
    db.exec(readFileSync(dir + '/' + name, 'utf8'))
  }
  db.exec(`INSERT INTO server(id,name,url,status,inventory,credential,checked) VALUES
    ('server1','Docs','https://upstream.example/mcp','active','[]','encrypted-value',0),
    ('server2','Other','https://other.example/mcp','active','[]',NULL,0)`)
  const binding = {
    prepare(sql: string) {
      const statement = db.prepare(sql)
      const bind = (...args: SQLInputValue[]) => {
        // Node SQLite treats ?1 as a named parameter. D1 binds numbered slots by position.
        const params = /\?\d/.test(sql) ? Object.fromEntries(args.map((v, i) => [i + 1, v])) : undefined
        return {
          run: () => ({ meta: params ? statement.run(params) : statement.run(...args) }),
          all: () => ({ results: params ? statement.all(params) : statement.all(...args) }),
          first: () => (params ? statement.get(params) : statement.get(...args)),
        }
      }
      return { bind, ...bind() }
    },
    batch(writes: { run(): unknown }[]) {
      db.exec('BEGIN')
      try {
        const results = writes.map((w) => w.run())
        db.exec('COMMIT')
        return results
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
  const admission = new Admission(binding as unknown as D1Database)
  const reserve = (id: string, grantId = 'client1', serverId = 'server1') =>
    admission.reserve(id, { ...tool, serverId }, { ...decision, grantId }, 4, 'v1')
  const finish = (id: string, outcome = 'ok') => admission.finish(id, 'server1', outcome, 17, 9)
  return { db, admission, reserve, finish }
}

it('shares two slots across grants on one server and reclaims expired leases', async () => {
  const { reserve, admission } = setup()
  const results = await Promise.all([reserve('a'), reserve('b', 'client2'), reserve('c', 'client3')])
  expect(results.filter(Boolean)).toHaveLength(2)
  expect((await admission.overview()).usage.active).toBe(2)
  expect(await reserve('d', 'client1', 'server2')).toBe(true)
  vi.setSystemTime(start + 19_999)
  expect(await reserve('e')).toBe(false)
  vi.setSystemTime(start + 20_000)
  expect(await reserve('f')).toBe(true)
  expect((await admission.overview()).usage.active).toBe(1)
})

it('applies a rolling 30-call window per grant across servers, including failures', async () => {
  const { reserve, finish } = setup()
  for (let i = 0; i < 30; i++) {
    vi.setSystemTime(start + i * 1000)
    expect(await reserve(String(i))).toBe(true)
    await finish(String(i), i === 0 ? 'tool_error' : 'ok')
  }
  vi.setSystemTime(start + 59_999)
  expect(await reserve('denied', 'client1', 'server2')).toBe(false)
  expect(await reserve('other', 'client2')).toBe(true)
  vi.setSystemTime(start + 60_000)
  expect(await reserve('allowed')).toBe(true)
  await finish('allowed')
  expect(await reserve('deniedAgain')).toBe(false)
})

it('opens after three failures, admits one recovery probe and restores both slots on success', async () => {
  const { reserve, finish } = setup()
  for (const outcome of ['upstream_timeout', 'upstream_network', 'upstream_failure']) {
    expect(await reserve(outcome)).toBe(true)
    await finish(outcome, outcome)
  }
  expect(await reserve('a')).toBe(false)
  vi.setSystemTime(start + 59_999)
  expect(await reserve('b', 'client2')).toBe(false)
  vi.setSystemTime(start + 60_000)
  expect(await reserve('probe')).toBe(true)
  expect(await reserve('overlap')).toBe(false)
  await finish('probe')
  expect(await reserve('slot1')).toBe(true)
  expect(await reserve('slot2')).toBe(true)
})

it('denies paused and quarantined servers without creating events', async () => {
  const { db, reserve, admission } = setup()
  for (const status of ['paused', 'quarantined']) {
    db.prepare("UPDATE server SET status=? WHERE id='server1'").run(status)
    expect(await reserve(status)).toBe(false)
  }
  expect((await admission.overview()).events).toEqual([])
})

it('reports only public event metadata and keeps confidential values out of stored events', async () => {
  const { db, reserve, admission } = setup()
  expect(await reserve('request')).toBe(true)
  await admission.finish('request', 'server1', 'tool_error', 17, 9, 3, 1)
  const { events, usage } = await admission.overview()
  expect(events).toEqual([
    {
      id: 'request',
      at: start,
      grant: 'client1',
      alias: tool.alias,
      release: 'v1',
      authMs: 4,
      routeMs: 3,
      admissionMs: 1,
      serverId: tool.serverId,
      policyRev: decision.rev,
      manifestHash: decision.hash,
      toolRev: tool.ref,
      ms: 17,
      upstreamMs: 9,
      outcome: 'tool_error',
    },
  ])
  expect(usage).toMatchObject({ calls: 1, failed: 1, active: 0, writes: 16 })
  const stored = JSON.stringify(db.prepare('SELECT * FROM call_event').get())
  for (const value of [tool.name, tool.description, 'encrypted-value', 'upstream.example'])
    expect(stored).not.toContain(value)
})

it('sweeps stale leases, keeps live requests and deletes events older than 14 days', async () => {
  const { admission, reserve, finish } = setup()
  await reserve('old')
  await finish('old')
  vi.setSystemTime(start + 14 * day)
  await admission.sweep()
  expect((await admission.overview()).events).toHaveLength(1)
  await reserve('expired')
  vi.setSystemTime(start + 14 * day + 20_000)
  await reserve('live')
  await admission.sweep()
  expect((await admission.overview()).events.map((e) => [e.id, e.outcome])).toEqual([
    ['live', 'started'],
    ['expired', 'unknown'],
  ])
})

it('applies breaker changes once, only for a matching live reservation', async () => {
  const { db, reserve, finish, admission } = setup()
  const health = () => db.prepare("SELECT failures,retry_at FROM server WHERE id='server1'").get()
  await reserve('first')
  await admission.finish('first', 'server2', 'upstream_timeout', 10, 2)
  expect(db.prepare("SELECT failures FROM server WHERE id='server2'").get()).toEqual({ failures: 0 })
  await finish('first', 'upstream_network')
  await finish('first', 'upstream_network')
  expect(health()).toEqual({ failures: 1, retry_at: null })
  await finish('first', 'ok')
  expect(health()).toEqual({ failures: 1, retry_at: null })
  await reserve('expired')
  vi.setSystemTime(start + 20_000)
  await finish('expired', 'upstream_failure')
  expect(health()).toEqual({ failures: 1, retry_at: null })
  await admission.sweep()
  await finish('expired', 'ok')
  expect(health()).toEqual({ failures: 1, retry_at: null })
  expect((await admission.overview()).events.find((e) => e.id === 'expired')?.outcome).toBe('unknown')
})

it('counts live leases across UTC midnight while resetting daily totals', async () => {
  const { admission, reserve, finish } = setup()
  const midnight = start + day / 2
  vi.setSystemTime(midnight - 1_000)
  await reserve('old-error')
  await finish('old-error', 'tool_error')
  await reserve('crossing')
  vi.setSystemTime(midnight)
  expect((await admission.overview()).usage).toMatchObject({ calls: 0, failed: 0, active: 1 })
  await reserve('new')
  expect((await admission.overview()).usage).toMatchObject({ calls: 1, failed: 0, active: 2 })
  vi.setSystemTime(midnight + 19_000)
  expect((await admission.overview()).usage).toMatchObject({ calls: 1, failed: 0, active: 1 })
})

it('counts HTTP errors and rate limits toward the breaker', async () => {
  const { reserve, finish } = setup()
  for (const outcome of ['upstream_rate_limit', 'upstream_http', 'upstream_timeout']) {
    expect(await reserve(outcome)).toBe(true)
    await finish(outcome, outcome)
  }
  expect(await reserve('blocked')).toBe(false)
})

it('uses one slot at 85% and stops at 95% of the UTC daily write budget', async () => {
  const { db, reserve, finish } = setup()
  const today = Math.floor(start / day)
  db.prepare('INSERT INTO daily_admission VALUES (?,5311)').run(today)
  expect(await reserve('a')).toBe(true)
  expect(await reserve('b')).toBe(true)
  await finish('a')
  expect(await reserve('limited', 'client2')).toBe(false)
  expect(await reserve('other', 'client2', 'server2')).toBe(true)
  await finish('b')
  expect(await reserve('single')).toBe(true)
  await finish('single')
  expect(db.prepare('SELECT calls FROM daily_admission WHERE utc_day=?').get(today)).toEqual({
    calls: 5315,
  })
  db.prepare('UPDATE daily_admission SET calls=5937 WHERE utc_day=?').run(today)
  expect(await reserve('last')).toBe(true)
  await finish('last')
  expect(await reserve('blocked')).toBe(false)
  expect(db.prepare('SELECT calls FROM daily_admission WHERE utc_day=?').get(today)).toEqual({
    calls: 5938,
  })
  vi.setSystemTime(start + day / 2)
  expect(await reserve('new-day')).toBe(true)
  expect(await reserve('second-slot')).toBe(true)
})

it('backfills existing starts by UTC day when the guard is installed', () => {
  const { db } = setup(true)
  const seed = db.prepare(`INSERT INTO call_event
    (id,at,grant_ref,server_id,alias,tool_rev,policy_rev,manifest_hash,outcome,auth_ms,lease_until,release)
    VALUES(?,?,'client1','server1','docs_search','a',7,'b',?,1,0,'v1')`)
  seed.run('before', start, 'ok')
  seed.run('after', start + day / 2, 'tool_error')
  seed.run('still-active', start + day / 2, 'started')
  db.exec(readFileSync('infra/migrations/gateway/003_timing.sql', 'utf8'))
  const today = Math.floor(start / day)
  expect(db.prepare('SELECT * FROM daily_admission ORDER BY utc_day').all()).toEqual([
    { utc_day: today, calls: 1 },
    { utc_day: today + 1, calls: 2 },
  ])
})

import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import type { ControlEnv } from '../../../packages/contracts/src'
import { applyCommand, cleanupPolicy, createGrant, decide, getPolicy, registrationOpen } from './policy'

const a = 'a'.repeat(64),
  b = 'b'.repeat(64),
  id = crypto.randomUUID()
function setup() {
  const db = new DatabaseSync(':memory:')
  db.exec(
    readFileSync(new URL('../../../infra/migrations/identity/002_policy.sql', import.meta.url), 'utf8'),
  )
  function prepare(sql: string, args: SQLInputValue[] = []) {
    const query = db.prepare(sql)
    return {
      bind: (...params: SQLInputValue[]) => prepare(sql, params),
      first: () => query.get(...args) ?? null,
      run: () => query.run(...args),
      all: () => ({ results: query.all(...args) }),
    }
  }
  const env = {
    IDENTITY_DB: {
      withSession(mode: string) {
        expect(mode).toBe('first-primary')
        return {
          prepare,
          batch: (statements: ReturnType<typeof prepare>[]) => statements.map((s) => s.all()),
        }
      },
    },
    RECOVERY_EPOCH: 'first',
    CATALOG_ADMIN: { stage: async () => a, command: vi.fn() },
  } as unknown as ControlEnv
  const publish = (expectedRev: number, refs: string[]) =>
    applyCommand(env, { op: 'profile.publish', id, name: 'docs', expectedRev, refs })
  const grant = () => createGrant(env, 'client', 'app', id, 1)
  return { db, env, publish, grant }
}

test('stale edits and approvals have no effect, current revision applies immediately', async () => {
  const { db, env, publish, grant } = setup()
  expect((await getPolicy(env)).profiles).toEqual([])
  await publish(0, [a])
  const g = await grant()
  await publish(1, [a, b])
  await expect(publish(1, [b])).rejects.toThrow('conflict')
  await expect(grant()).rejects.toThrow('conflict')
  expect((await getPolicy(env)).audit).toHaveLength(3)
  expect(await decide(env, g.id, 'client')).toMatchObject({ kind: 'permit', refs: [a], rev: 2 })
  await publish(2, [b])
  expect((await decide(env, g.id, 'client')).kind).toBe('denied')
  db.close()
  expect((await decide(env, g.id, 'client')).kind).toBe('unavailable')
})

test('independent authorizations, exact client and epoch, terminal local revoke', async () => {
  const { db, env, publish, grant } = setup()
  await publish(0, [a])
  const first = await grant(),
    second = await grant()
  const decideFirst = () => decide(env, first.id, 'client')
  expect((await decide(env, first.id, 'Client')).kind).toBe('invalid')
  expect((await decide({ ...env, RECOVERY_EPOCH: 'second' }, first.id, 'client')).kind).toBe('invalid')
  const change = (status: 'paused' | 'active' | 'revoked') =>
    applyCommand(env, { op: 'grant.status', id: first.id, status })
  await change('paused')
  expect((await decideFirst()).kind).toBe('denied')
  await change('active')
  expect((await decideFirst()).kind).toBe('permit')
  await change('revoked')
  await expect(change('active')).rejects.toThrow('conflict')
  expect((await decideFirst()).kind).toBe('invalid')
  expect((await decide(env, second.id, 'client')).kind).toBe('permit')
  await cleanupPolicy(env)
  expect((await getPolicy(env)).grants).toHaveLength(2)
  db.close()
})

test('DCR closes at ten minutes and global pause blocks consent and existing grants', async () => {
  const { db, env, publish, grant } = setup()
  const now = vi.spyOn(Date, 'now').mockReturnValue(1)
  try {
    await publish(0, [a])
    const g = await grant()
    expect(await registrationOpen(env)).toBe(false)
    await applyCommand(env, { op: 'registration.open' })
    now.mockReturnValue(600000)
    expect(await registrationOpen(env)).toBe(true)
    now.mockReturnValue(600001)
    expect(await registrationOpen(env)).toBe(false)
    await applyCommand(env, { op: 'registration.open' })
    await applyCommand(env, { op: 'pause', paused: true })
    await expect(grant()).rejects.toThrow('paused')
    await expect(applyCommand(env, { op: 'registration.open' })).rejects.toThrow('paused')
    expect((await decide(env, g.id, 'client')).kind).toBe('denied')
    await applyCommand(env, { op: 'pause', paused: false })
    expect(await registrationOpen(env)).toBe(false)
  } finally {
    now.mockRestore()
    db.close()
  }
})

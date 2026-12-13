import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { afterEach, expect, it, vi } from 'vitest'
import type { ControlEnv } from '../../../packages/contracts/src'
import { cleanupSessions, credentials, handleSession, requireOwner } from './session'

const origin = 'http://localhost:8787'
const secret = 'a'.repeat(32)
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest()
const encode = (data: Uint8Array) => Buffer.from(data).toString('base64url')

// Exercise the real verifier with a software ES256 authenticator.
function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const jwk = publicKey.export({ format: 'jwk' })
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x!, 'base64url')],
      [-3, Buffer.from(jwk.y!, 'base64url')],
    ]),
  )
  const raw = randomBytes(32)
  const id = encode(raw)
  return (challenge: string, mode: string, flags = 5) => {
    const create = mode === 'register'
    const client = Buffer.from(
      JSON.stringify({ type: create ? 'webauthn.create' : 'webauthn.get', origin, challenge }),
    )
    const clientDataJSON = encode(client)
    const data = Buffer.concat([sha('localhost'), Buffer.from([flags | (create ? 64 : 0), 0, 0, 0, 0])])
    const response = create
      ? {
          clientDataJSON,
          attestationObject: encode(
            isoCBOR.encode(
              new Map<string, string | Map<string, string> | Uint8Array>([
                ['fmt', 'none'],
                ['attStmt', new Map<string, string>()],
                ['authData', Buffer.concat([data, Buffer.alloc(17), Buffer.from([32]), raw, cose])],
              ]),
            ),
          ),
        }
      : {
          clientDataJSON,
          authenticatorData: encode(data),
          signature: encode(sign('sha256', Buffer.concat([data, sha(client)]), privateKey)),
        }
    return {
      mode,
      response: { id, rawId: id, type: 'public-key', response, clientExtensionResults: {} },
    }
  }
}

function fixture() {
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync('infra/migrations/identity/001_session.sql', 'utf8'))
  const env = {
    CONTROL_URL: origin,
    BOOTSTRAP_SECRET: secret,
    RECOVERY_EPOCH: '1',
    IDENTITY_DB: {
      prepare(query: string) {
        const statement = sql.prepare(query)
        return {
          bind: (...params: SQLInputValue[]) => ({
            first: () => statement.get(...params),
            all: () => ({ results: statement.all(...params) }),
            run: () => statement.run(...params),
          }),
        }
      },
      batch: (statements: Array<{ run(): unknown }>) => statements.map((s) => s.run()),
    },
  } as unknown as ControlEnv
  function request(path: string, body?: unknown, cookie = '', csrf = '') {
    return new Request(origin + '/api/session' + path, {
      method: body ? 'POST' : 'GET',
      body: JSON.stringify(body),
      headers: { origin, cookie, 'X-CSRF-Token': csrf },
    })
  }
  const call = (path: string, body?: unknown, cookie = '', csrf = '') =>
    handleSession(request(path, body, cookie, csrf), env)
  async function start(mode: string, cookie = '', csrf = '') {
    const res = await call('/options', { mode, secret }, cookie, csrf)
    const { challenge } = (await res.json()) as { challenge: string }
    const binding = res.headers.get('set-cookie')!.split(';')[0]
    return (key: ReturnType<typeof authenticator>, flags?: number) =>
      call('/verify', key(challenge, mode, flags), binding + '; ' + cookie, csrf)
  }
  return { env, start, call, request, sql }
}

async function session(res: Response) {
  const header = res.headers.get('set-cookie')!
  expect(header).toContain('HttpOnly; Secure; SameSite=Lax')
  const { csrf } = (await res.json()) as { csrf: string }
  return [header.split(';')[0]!, csrf] as const
}

afterEach(() => {
  vi.useRealTimers()
})

it('allows one bootstrap, binds challenges, rotates sessions and enforces user verification', async () => {
  const { env, start, call, request } = fixture()
  const key = authenticator()
  await expect(call('/options', { mode: 'register', secret: 'wrong' })).rejects.toMatchObject({
    status: 403,
  })
  const first = await start('register')
  const race = await start('register')
  const auth = await session(await first(key))
  await expect(first(key)).rejects.toMatchObject({ status: 403 })
  await expect(race(authenticator())).rejects.toMatchObject({ status: 403 })
  await expect(call('/options', { mode: 'register', secret })).rejects.toMatchObject({
    status: 403,
  })
  await expect(requireOwner(request('', {}, auth[0]), env)).rejects.toMatchObject({ status: 403 })
  const foreign = request('', {}, ...auth)
  foreign.headers.set('Origin', 'https://example.org')
  await expect(requireOwner(foreign, env)).rejects.toMatchObject({ status: 403 })
  const backup = authenticator()
  const next = await session(await (await start('register', ...auth))(backup))
  expect(await credentials(env)).toHaveLength(2)
  await expect(requireOwner(request('', {}, ...auth), env)).rejects.toMatchObject({ status: 401 })
  await call('/logout', {}, ...next)
  await expect(requireOwner(request('', {}, ...next), env)).rejects.toMatchObject({ status: 401 })
  const mismatch = await start('login')
  await expect(mismatch((_, mode) => backup('unrelated', mode))).rejects.toMatchObject({
    status: 403,
  })
  await expect(mismatch(backup)).rejects.toMatchObject({ status: 403 })
  await expect((await start('login'))(backup, 1)).rejects.toMatchObject({ status: 403 })
  const login = await session(await (await start('login'))(backup))
  await requireOwner(request('', {}, ...login), env, true)
  env.RECOVERY_EPOCH = '2'
  await expect(requireOwner(request('', {}, ...login), env)).rejects.toMatchObject({ status: 401 })
  await expect(start('register')).rejects.toMatchObject({ status: 403 })
  env.BOOTSTRAP_SECRET = 'b'.repeat(32)
  expect((await call('/options', { mode: 'register', secret: env.BOOTSTRAP_SECRET })).status).toBe(200)
})

it('enforces challenge, freshness, idle and absolute deadlines', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000)
  const { env, start, request, sql } = fixture()
  const key = authenticator()
  const expired = await start('register')
  advance(3)
  await expect(expired(key)).rejects.toMatchObject({ status: 403 })
  const auth = await session(await (await start('register'))(key))
  const check = (fresh = false) => requireOwner(request('', {}, ...auth), env, fresh)
  advance(5)
  await expect(check(true)).rejects.toMatchObject({ status: 403 })
  await check()
  for (let i = 0; i < 23; i++) {
    advance(20)
    await check()
  }
  advance(15)
  await expect(check()).rejects.toMatchObject({ status: 401 })
  const login = await session(await (await start('login'))(key))
  advance(30)
  await expect(requireOwner(request('', {}, ...login), env)).rejects.toMatchObject({ status: 401 })
  await cleanupSessions(env)
  expect(sql.prepare('SELECT * FROM owner_session').all()).toHaveLength(0)
})

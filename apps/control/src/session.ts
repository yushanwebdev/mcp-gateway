import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { isoBase64URL } from '@simplewebauthn/server/helpers'
import type { ControlEnv, CredentialInfo, Session } from '../../../packages/contracts/src'

const minute = 60_000
const maximum = 480 * minute
const sessionName = '__Host-owner'
const ceremonyName = '__Host-ceremony'
const encoder = new TextEncoder()
const random = () => isoBase64URL.fromBuffer(crypto.getRandomValues(new Uint8Array(32)))

async function digest(value: string) {
  return isoBase64URL.fromBuffer(
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))),
  )
}

function cookie(req: Request, name: string) {
  return (
    req.headers
      .get('cookie')
      ?.split(';')
      .map((v) => v.trim())
      .find((v) => v.startsWith(name + '='))
      ?.slice(name.length + 1) ?? ''
  )
}

function setCookie(name: string, value: string, age: number) {
  return name + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + age
}

function json(data: unknown, cookies: string[] = []) {
  const headers = new Headers({ 'Cache-Control': 'no-store' })
  for (const c of cookies) headers.append('Set-Cookie', c)
  return Response.json(data, { headers })
}

function deny(status = 403): never {
  throw new Response('session_denied', { status, headers: { 'Cache-Control': 'no-store' } })
}

export async function credentials(env: ControlEnv): Promise<CredentialInfo[]> {
  return (
    await env.IDENTITY_DB.prepare('SELECT id, created FROM passkey WHERE epoch=? ORDER BY created')
      .bind(env.RECOVERY_EPOCH)
      .all<CredentialInfo>()
  ).results
}

async function current(req: Request, env: ControlEnv) {
  const write = req.method !== 'GET' && req.method !== 'HEAD'
  if (
    !env.RECOVERY_EPOCH ||
    new URL(req.url).origin !== env.CONTROL_URL ||
    (write && req.headers.get('Origin') !== env.CONTROL_URL)
  )
    deny()
  const raw = cookie(req, sessionName)
  if (!raw) return null
  const hash = await digest(raw)
  const now = Date.now()
  const row = await env.IDENTITY_DB.prepare(`SELECT s.created FROM owner_session s
    JOIN passkey p ON p.id=s.credential WHERE s.hash=? AND p.epoch=? AND s.expires>?`)
    .bind(hash, env.RECOVERY_EPOCH, now)
    .first<{ created: number }>()
  if (!row) return null
  const csrf = await digest('csrf:' + raw)
  if (write && req.headers.get('X-CSRF-Token') !== csrf) deny()
  await env.IDENTITY_DB.prepare('UPDATE owner_session SET expires=max(expires,?) WHERE hash=?')
    .bind(Math.min(now + 30 * minute, row.created + maximum), hash)
    .run()
  return { hash, csrf, fresh: now < row.created + 5 * minute }
}

export async function requireOwner(req: Request, env: ControlEnv, fresh = false): Promise<void> {
  const owner = await current(req, env)
  if (!owner) deny(401)
  if (fresh && !owner.fresh) deny()
}

type Owner = Awaited<ReturnType<typeof current>>
type Body = {
  mode: 'login' | 'register'
  secret?: string
  response?: AuthenticationResponseJSON | RegistrationResponseJSON
}
type Ceremony = { challenge: string; bootstrap_hash: string | null }

async function options(env: ControlEnv, owner: Owner, body: Body) {
  const rpID = new URL(env.CONTROL_URL).hostname
  const keys = await credentials(env)
  let bootstrap = null
  if (body.mode === 'register' && !owner?.fresh) {
    if (
      keys.length ||
      !env.BOOTSTRAP_SECRET ||
      env.BOOTSTRAP_SECRET.length < 32 ||
      typeof body.secret !== 'string'
    )
      deny()
    bootstrap = await digest(env.BOOTSTRAP_SECRET)
    if (
      bootstrap !== (await digest(body.secret)) ||
      (await env.IDENTITY_DB.prepare('SELECT 1 FROM passkey WHERE bootstrap_hash=?')
        .bind(bootstrap)
        .first())
    )
      deny()
  }
  if (body.mode === 'login' && !keys.length) deny()
  const result =
    body.mode === 'register'
      ? await generateRegistrationOptions({
          rpID,
          rpName: 'MCP Gateway',
          userName: 'Owner',
          userID: isoBase64URL.toBuffer(await digest('owner:' + env.RECOVERY_EPOCH)),
          excludeCredentials: keys.map(({ id }) => ({ id })),
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        })
      : await generateAuthenticationOptions({ rpID, userVerification: 'required' })
  const token = random()
  await env.IDENTITY_DB.prepare(`INSERT INTO ceremony
    (hash,challenge,mode,epoch,session_hash,bootstrap_hash,expires) VALUES(?,?,?,?,?,?,?)`)
    .bind(
      await digest(token),
      result.challenge,
      body.mode,
      env.RECOVERY_EPOCH,
      owner?.hash ?? '',
      bootstrap,
      Date.now() + 3 * minute,
    )
    .run()
  return json(result, [setCookie(ceremonyName, token, 180)])
}

async function verify(env: ControlEnv, owner: Owner, body: Body, token: string) {
  const db = env.IDENTITY_DB
  const epoch = env.RECOVERY_EPOCH
  if (!token || !body.response || typeof body.response.id !== 'string') deny()
  // Consume before cryptographic verification, including failed attempts.
  const attempt = await db
    .prepare(`DELETE FROM ceremony WHERE hash=? AND mode=? AND epoch=?
    AND session_hash=? AND expires>? RETURNING challenge,bootstrap_hash`)
    .bind(await digest(token), body.mode, epoch, owner?.hash ?? '', Date.now())
    .first<Ceremony>()
  if (!attempt) deny()
  const expected = {
    expectedChallenge: attempt.challenge,
    expectedOrigin: env.CONTROL_URL,
    expectedRPID: new URL(env.CONTROL_URL).hostname,
    requireUserVerification: true,
  }
  let id = body.response.id
  if (body.mode === 'register') {
    if (attempt.bootstrap_hash) {
      if (!env.BOOTSTRAP_SECRET || attempt.bootstrap_hash !== (await digest(env.BOOTSTRAP_SECRET)))
        deny()
    } else if (!owner?.fresh) deny()
    const result = await verifyRegistrationResponse({
      ...expected,
      response: body.response as RegistrationResponseJSON,
    }).catch(() => deny())
    if (!result.verified || !result.registrationInfo) deny()
    const key = result.registrationInfo.credential
    id = key.id
    const inserted = await db
      .prepare(`INSERT OR IGNORE INTO passkey
      (id,epoch,public_key,counter,created,bootstrap_hash) VALUES(?,?,?,?,?,?) RETURNING id`)
      .bind(
        id,
        epoch,
        isoBase64URL.fromBuffer(key.publicKey),
        key.counter,
        Date.now(),
        attempt.bootstrap_hash,
      )
      .first()
    if (!inserted) deny()
  } else {
    const key = await db
      .prepare('SELECT public_key,counter FROM passkey WHERE id=? AND epoch=?')
      .bind(id, epoch)
      .first<{ public_key: string; counter: number }>()
    if (!key) deny()
    const result = await verifyAuthenticationResponse({
      ...expected,
      response: body.response as AuthenticationResponseJSON,
      credential: { id, publicKey: isoBase64URL.toBuffer(key.public_key), counter: key.counter },
    }).catch(() => deny())
    if (!result.verified) deny()
    const updated = await db
      .prepare('UPDATE passkey SET counter=? WHERE id=? AND counter=? RETURNING id')
      .bind(result.authenticationInfo.newCounter, id, key.counter)
      .first()
    if (!updated) deny()
  }
  const raw = random()
  const now = Date.now()
  await db.batch([
    db.prepare('DELETE FROM owner_session WHERE hash=?').bind(owner?.hash ?? ''),
    db
      .prepare('INSERT INTO owner_session(hash,credential,created,expires) VALUES(?,?,?,?)')
      .bind(await digest(raw), id, now, now + 30 * minute),
  ])
  return json(
    {
      authenticated: true,
      enrolled: true,
      fresh: true,
      csrf: await digest('csrf:' + raw),
    } satisfies Session,
    [setCookie(sessionName, raw, maximum / 1000), setCookie(ceremonyName, '', 0)],
  )
}

export async function handleSession(req: Request, env: ControlEnv): Promise<Response> {
  const path = new URL(req.url).pathname
  const owner = await current(req, env)
  if (req.method === 'GET' && path === '/api/session') {
    return json({
      authenticated: !!owner,
      enrolled: !!owner || !!(await credentials(env)).length,
      csrf: owner?.csrf,
      fresh: owner?.fresh,
    } satisfies Session)
  }
  if (req.method !== 'POST') deny(405)
  if (path === '/api/session/logout') {
    if (!owner) deny(401)
    await env.IDENTITY_DB.prepare('DELETE FROM owner_session WHERE hash=?').bind(owner.hash).run()
    return json({ authenticated: false, enrolled: true } satisfies Session, [
      setCookie(sessionName, '', 0),
      setCookie(ceremonyName, '', 0),
    ])
  }
  const body = await req.json<Body>().catch(() => deny(400))
  if (body?.mode !== 'register' && body?.mode !== 'login') deny(400)
  if (path === '/api/session/options') return options(env, owner, body)
  if (path === '/api/session/verify') return verify(env, owner, body, cookie(req, ceremonyName))
  deny(404)
}

export async function cleanupSessions(env: ControlEnv): Promise<void> {
  const db = env.IDENTITY_DB
  const now = Date.now()
  await db.batch([
    db.prepare('DELETE FROM owner_session WHERE expires<=?').bind(now),
    db.prepare('DELETE FROM ceremony WHERE expires<=?').bind(now),
  ])
}

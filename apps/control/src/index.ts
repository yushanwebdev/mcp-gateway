import { WorkerEntrypoint } from 'cloudflare:workers'
import { z } from 'zod'
import type { ControlEnv, Snapshot, Command } from '../../../packages/contracts/src'
import { handleSession, requireOwner, credentials, cleanupSessions } from './session'
import { applyCommand, getPolicy, cleanupPolicy } from './policy'
import { authorize, oauthRoute, drainRevocations } from './oauth'

const id = z.string().uuid(),
  name = z.string().trim().min(1).max(64),
  key = z.string().max(4096)
const command = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('server.inspect'),
    name,
    url: z.string().max(2048),
    key: key.optional(),
  }),
  z.strictObject({ op: z.literal('server.rotate'), id, key }),
  z.strictObject({ op: z.literal('server.status'), id, paused: z.boolean() }),
  z.strictObject({ op: z.literal('server.refresh'), id }),
  z.strictObject({ op: z.literal('grant.status'), id, status: z.enum(['paused', 'active', 'revoked']) }),
  z.strictObject({
    op: z.literal('profile.publish'),
    id,
    name,
    expectedRev: z.number().int().nonnegative(),
    refs: z
      .array(z.string().regex(/^[a-f0-9]{64}$/))
      .min(1)
      .max(20),
  }),
  z.strictObject({ op: z.literal('registration.open') }),
  z.strictObject({ op: z.literal('pause'), paused: z.boolean() }),
])
// Diagnostics are optional. A logging failure must not interrupt a policy decision or audit write.
function diagnostic(
  level: 'info' | 'warn' | 'error',
  event: { event: string } | { id: string; decision: string; policyRev?: number },
) {
  try {
    console[level](event)
  } catch {
    /* The caller's result remains authoritative. */
  }
}
export class Authz extends WorkerEntrypoint<ControlEnv> {
  async authorizeV1(token: string, resource: string, id: string) {
    const decision = await authorize(this.env, token, resource)
    if (decision.kind === 'unavailable' || decision.kind === 'denied' || Math.random() < 0.02)
      diagnostic('info', {
        id,
        decision: decision.kind,
        policyRev: decision.kind === 'permit' ? decision.rev : undefined,
      })
    return decision
  }
}
const fail = (status: number, error: string) => Response.json({ error }, { status })
async function route(req: Request, env: ControlEnv, ctx: ExecutionContext) {
  const url = new URL(req.url),
    p = url.pathname
  if (url.origin !== env.CONTROL_URL) return fail(403, 'invalid_host')
  if (p === '/authorize' || p.startsWith('/oauth/') || p.startsWith('/api/')) {
    const group =
      p === '/oauth/register'
        ? 'register'
        : p.startsWith('/api/session')
          ? 'login'
          : p.startsWith('/api/')
            ? 'admin'
            : 'oauth'
    const key = group + '-' + (req.headers.get('CF-Connecting-IP') || 'local')
    if (!(await env.INBOUND.limit({ key })).success)
      return new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
  }
  if (req.method === 'POST') {
    if (
      p.startsWith('/api/') &&
      req.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
    )
      return fail(415, 'json_required')
    if (Number(req.headers.get('content-length')) > 65536) return fail(413, 'body_too_large')
    const reader = req.body?.getReader()
    if (!reader) return fail(400, 'body_required')
    const bytes = new Uint8Array(65536)
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (size + value.length > bytes.length) {
        void reader.cancel().catch(() => {})
        return fail(413, 'body_too_large')
      }
      bytes.set(value, size)
      size += value.length
    }
    req = new Request(req.url, { method: 'POST', headers: req.headers, body: bytes.slice(0, size) })
  }
  if (p.startsWith('/api/session')) return handleSession(req, env)
  if (p === '/api/state' && req.method === 'GET') {
    await requireOwner(req, env)
    const [policy, overview, keys] = await Promise.all([
      getPolicy(env),
      env.CATALOG_ADMIN.overview(),
      credentials(env),
    ])
    return Response.json({
      ...policy,
      ...overview,
      credentials: keys,
      gatewayUrl: env.GATEWAY_URL + '/mcp',
    } satisfies Snapshot)
  }
  if (p === '/api/command' && req.method === 'POST') {
    await requireOwner(req, env, true)
    const cmd: Command = command.parse(await req.json())
    await applyCommand(env, cmd)
    if (cmd.op === 'grant.status' && cmd.status === 'revoked')
      ctx.waitUntil(drainRevocations(env).catch(() => diagnostic('warn', { event: 'revoke_deferred' })))
    return Response.json({ ok: true })
  }
  if (
    p === '/authorize' ||
    p === '/api/consent' ||
    p.startsWith('/oauth/') ||
    p.startsWith('/.well-known/')
  )
    return oauthRoute(req, env, ctx)
  if (p.startsWith('/api/') || req.method !== 'GET') return fail(404, 'not_found')
  return env.ASSETS.fetch(req)
}
export default {
  async fetch(req: Request, env: ControlEnv, ctx: ExecutionContext) {
    let response: Response
    try {
      response = await route(req, env, ctx)
    } catch (err) {
      if (err instanceof Response)
        response = fail(
          err.status,
          err.status === 401
            ? 'login_required'
            : err.status === 403
              ? 'session_denied'
              : 'invalid_request',
        )
      else if (err instanceof z.ZodError || err instanceof SyntaxError)
        response = fail(400, 'invalid_input')
      else if (
        err instanceof Error &&
        /^(conflict|paused|invalid_command|inactive_tool|invalid_refs|unknown_server|unsupported_tool|duplicate_server|upstream_timeout|invalid_endpoint)$/.test(
          err.message,
        )
      )
        response = fail(409, err.message)
      else {
        diagnostic('warn', { event: 'control_failure' })
        response = fail(503, 'unavailable')
      }
    }
    const res = new Response(response.body, response)
    res.headers.set('X-Content-Type-Options', 'nosniff')
    res.headers.set('Referrer-Policy', 'no-referrer')
    res.headers.set(
      'Content-Security-Policy',
      "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; object-src 'none'; form-action 'self'",
    )
    res.headers.set('Cache-Control', 'no-store')
    return res
  },
  async scheduled(_controller: ScheduledController, env: ControlEnv) {
    await cleanupSessions(env)
    await cleanupPolicy(env)
    await env.IDENTITY_DB.prepare(
      'DELETE FROM pending_consent WHERE id IN (SELECT id FROM pending_consent WHERE expires<? LIMIT 250)',
    )
      .bind(Date.now())
      .run()
    await drainRevocations(env)
  },
}

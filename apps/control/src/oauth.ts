import {
  OAuthAuthorizationServer,
  OAuthError,
  AuthorizationError,
  authorizationErrorRedirect,
  type AuthRequest,
} from '@cloudflare/workers-oauth-provider'
import { z } from 'zod'
import type { AuthzResult, Consent, ControlEnv } from '../../../packages/contracts/src'
import { applyCommand, createGrant, decide, getPolicy, registrationOpen } from './policy'
import { requireOwner } from './session'

const read = 'mcp:read'
const consentCookie = '__Host-authorization'
const hash = async (s: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
}
function issuer(env: ControlEnv) {
  return new OAuthAuthorizationServer<ControlEnv>({
    issuer: env.CONTROL_URL,
    resources: [env.GATEWAY_URL + '/mcp'],
    scopesSupported: [read, 'offline_access'],
    accessTokenTTL: 900,
    refreshTokenTTL: 2592000,
    clientRegistrationEndpoint: '/oauth/register',
    clientIdMetadataDocumentEnabled: false,
    async tokenExchangeCallback({ userId, clientId, scope, resource, props }) {
      const grant = z.object({ grantId: z.string().uuid(), epoch: z.string() }).safeParse(props)
      if (
        !grant.success ||
        grant.data.grantId !== userId ||
        grant.data.epoch !== env.RECOVERY_EPOCH ||
        resource !== env.GATEWAY_URL + '/mcp'
      )
        throw new OAuthError('invalid_grant', { description: 'Invalid grant' })
      const access = await decide(env, userId, clientId)
      if (access.kind === 'invalid')
        throw new OAuthError('invalid_grant', { description: 'Invalid grant' })
      if (access.kind !== 'permit')
        throw new OAuthError('temporarily_unavailable', {
          description: 'Access unavailable',
          statusCode: 503,
        })
      return { refreshTokenTTL: scope.includes('offline_access') ? 2592000 : 0 }
    },
    allowTokenExchangeGrant: false,
  })
}
export async function authorize(env: ControlEnv, token: string, resource: string): Promise<AuthzResult> {
  if (!env.RECOVERY_EPOCH || resource !== env.GATEWAY_URL + '/mcp' || !token || token.length > 4096)
    return { kind: 'invalid' }
  try {
    const claim = await issuer(env).validateToken<{ grantId: string; epoch: string }>(
      resource,
      token,
      env,
    )
    if (
      !claim ||
      claim.audience !== resource ||
      claim.userId !== claim.props.grantId ||
      claim.props.epoch !== env.RECOVERY_EPOCH
    )
      return { kind: 'invalid' }
    if (!claim.scope.includes(read)) return { kind: 'denied' }
    return await decide(env, claim.userId, claim.clientId)
  } catch {
    return { kind: 'unavailable' }
  }
}
function invalid(): never {
  throw new Response('invalid_authorization', { status: 400 })
}

async function consent(req: Request, env: ControlEnv) {
  const post = req.method === 'POST'
  if (!post && req.method !== 'GET') invalid()
  await requireOwner(req, env, post)
  const body = post
    ? z
        .object({
          tx: z.string().uuid(),
          profileId: z.string().max(100).optional(),
          expectedRev: z.number().int().optional(),
          approved: z.boolean(),
        })
        .parse(await req.json())
    : null
  const tx = body?.tx ?? new URL(req.url).searchParams.get('tx')
  const secret = req.headers
    .get('Cookie')
    ?.split(';')
    .map((x) => x.trim())
    .find((x) => x.startsWith(consentCookie + '='))
    ?.slice(consentCookie.length + 1)
  if (!secret || !tx) invalid()
  const row = await env.IDENTITY_DB.prepare(
    post
      ? 'DELETE FROM pending_consent WHERE id=? AND browser_hash=? AND expires>? RETURNING request_json'
      : 'SELECT request_json FROM pending_consent WHERE id=? AND browser_hash=? AND expires>?',
  )
    .bind(tx, await hash(secret), Date.now())
    .first<{ request_json: string }>()
  if (!row) invalid()
  const request: AuthRequest = JSON.parse(row.request_json)
  const oauth = issuer(env).getOAuthApi(env)
  const client = await oauth.describeConsent(request)
  const label = (client.clientDomain ?? 'Unverified') + ' · ' + client.clientName.slice(0, 100)
  if (!body) {
    const policy = await getPolicy(env)
    if (policy.paused) throw new Error('paused')
    const profiles = await Promise.all(
      policy.profiles
        .slice(0, 20)
        .map(async (p) => ({ ...p, tools: await env.CATALOG_ADMIN.manifest(p.hash) })),
    )
    return Response.json({
      client: label,
      redirect: request.redirectUri,
      loopback: client.redirectIsLoopback,
      offline: request.scope.includes('offline_access'),
      profiles,
    } satisfies Consent)
  }
  if (!body.approved)
    return Response.json({ redirect: authorizationErrorRedirect(request, 'access_denied') })
  if (!body.profileId || !body.expectedRev) invalid()
  const grant = await createGrant(env, request.clientId, label, body.profileId, body.expectedRev)
  try {
    // One provider subject per authorized connection lets us revoke only this installation.
    const { redirectTo } = await oauth.completeAuthorization({
      request,
      userId: grant.id,
      metadata: {},
      scope: request.scope.includes('offline_access') ? [read, 'offline_access'] : [read],
      props: { grantId: grant.id, epoch: env.RECOVERY_EPOCH },
      revokeExistingGrants: false,
    })
    return Response.json({ redirect: redirectTo })
  } catch (e) {
    await applyCommand(env, { op: 'grant.status', id: grant.id, status: 'revoked' })
    throw e
  }
}

export async function oauthRoute(req: Request, env: ControlEnv, ctx: ExecutionContext) {
  const url = new URL(req.url)
  if (url.pathname === '/api/consent') return consent(req, env)
  const server = issuer(env)
  if (url.pathname === '/authorize') {
    if (req.method !== 'GET' || url.search.length > 8192) invalid()
    let auth: AuthRequest
    try {
      auth = await server.getOAuthApi(env).parseAuthRequest(req)
    } catch (e) {
      if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302)
      return invalid()
    }
    if (
      auth.responseType !== 'code' ||
      auth.codeChallengeMethod !== 'S256' ||
      !auth.codeChallenge ||
      auth.resource !== env.GATEWAY_URL + '/mcp'
    )
      invalid()
    if (auth.scope.length && !auth.scope.includes(read))
      return Response.redirect(authorizationErrorRedirect(auth, 'invalid_scope'), 302)
    const tx = crypto.randomUUID(),
      secret = crypto.randomUUID() + crypto.randomUUID()
    await env.IDENTITY_DB.prepare('INSERT INTO pending_consent VALUES(?,?,?,?)')
      .bind(tx, await hash(secret), JSON.stringify(auth), Date.now() + 300000)
      .run()
    return new Response(null, {
      status: 302,
      headers: {
        Location: env.CONTROL_URL + '/consent?tx=' + tx,
        'Set-Cookie':
          consentCookie + '=' + secret + '; Max-Age=300; Path=/; Secure; HttpOnly; SameSite=Lax',
      },
    })
  }
  if (
    !['/oauth/register', '/oauth/token', '/.well-known/oauth-authorization-server'].includes(
      url.pathname,
    )
  )
    return new Response(null, { status: 404 })
  if (url.pathname === '/oauth/register' && req.method === 'POST' && !(await registrationOpen(env)))
    return Response.json({ error: 'registration_closed' }, { status: 403 })
  return server.fetch(req, env, ctx)
}

export async function drainRevocations(env: ControlEnv) {
  const oauth = issuer(env).getOAuthApi(env)
  const queue = await env.IDENTITY_DB.prepare('SELECT grant_id FROM revoke_pending LIMIT 3').all<{
    grant_id: string
  }>()
  for (const { grant_id: id } of queue.results) {
    const list = await oauth.listUserGrants(id)
    for (const item of list.items) await oauth.revokeGrant(item.id, id)
    await env.IDENTITY_DB.prepare('DELETE FROM revoke_pending WHERE grant_id=?').bind(id).run()
  }
}

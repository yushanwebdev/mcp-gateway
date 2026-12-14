import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { domains } from './domains.ts'

// Only query fixed origins. Never follow a URL supplied by a Worker.
export async function smoke(stage: string, request = fetch) {
  const hosts = domains(stage)
  const control = 'https://' + hosts.control
  const gateway = 'https://' + hosts.gateway
  const resource = gateway + '/mcp'
  const metadata = gateway + '/.well-known/oauth-protected-resource/mcp'
  const options = { redirect: 'error', signal: AbortSignal.timeout(30_000) } as const
  // Exercise the same transport as an MCP client. A network failure or a
  // generic authorization error without the resource challenge cannot pass.
  const client = new Client({ name: 'gateway-smoke', version: '1.0.0' })
  let challenged = false
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    fetch: async (url, init) => {
      if (
        String(url) !== resource ||
        init?.method !== 'POST' ||
        new Headers(init.headers).has('Authorization')
      )
        throw Error('Unexpected client request.')
      const response = await request(url, { ...init, ...options })
      challenged =
        response.status === 401 &&
        response.headers.get('www-authenticate')?.includes(`Bearer resource_metadata="${metadata}"`) ===
          true
      return response
    },
  })
  try {
    await client.connect(transport)
    throw Error('Unexpected anonymous MCP connection.')
  } catch {
    if (!challenged) throw Error('Unexpected MCP challenge.')
  } finally {
    await client.close()
  }

  const protectedResource = await request(metadata, options)
  if (!protectedResource.ok) throw Error('Resource metadata unavailable.')
  const { resource: target, authorization_servers: issuers } = await protectedResource.json<{
    resource?: unknown
    authorization_servers?: unknown
  }>()
  if (target !== resource || !Array.isArray(issuers) || issuers.length !== 1 || issuers[0] !== control)
    throw Error('Incorrect resource metadata.')

  const server = await request(control + '/.well-known/oauth-authorization-server', options)
  if (!server.ok) throw Error('Issuer metadata unavailable.')
  const discovery = await server.json<Record<string, unknown>>()
  if (
    discovery.issuer !== control ||
    discovery.authorization_endpoint !== control + '/authorize' ||
    discovery.registration_endpoint !== control + '/oauth/register' ||
    discovery.token_endpoint !== control + '/oauth/token'
  )
    throw Error('Incorrect issuer or OAuth endpoints.')

  const session = await request(control + '/api/session', options)
  if (!session.ok) throw Error('Session unavailable.')
  const state = await session.json<{ authenticated?: unknown; enrolled?: unknown }>()
  if (state.authenticated !== false || state.enrolled !== true)
    throw Error('Unexpected owner session or missing enrollment.')
  if ((await request(control + '/api/state', options)).status !== 401)
    throw Error('Unexpected admin response.')
}

if (import.meta.main) {
  try {
    await smoke(process.argv[2] ?? '')
    console.log(
      'MCP SDK challenge, OAuth discovery, owner enrollment and anonymous denial checks passed.',
    )
  } catch {
    console.error('Smoke check failed. Inspect both Workers before retrying.')
    process.exitCode = 1
  }
}

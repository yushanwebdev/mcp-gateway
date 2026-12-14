// Use only known staging origins. Never follow a URL supplied by a Worker.
export async function smokeStaging(domain: string, request = fetch) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain))
    throw Error('Invalid workers.dev subdomain.')
  const control = `https://mcp-control-staging.${domain}.workers.dev`
  const gateway = `https://mcp-gateway-staging.${domain}.workers.dev`
  const resource = gateway + '/mcp'
  const metadata = gateway + '/.well-known/oauth-protected-resource/mcp'
  const options = { redirect: 'error', signal: AbortSignal.timeout(30_000) } as const
  const challenge = await request(resource, {
    ...options,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  if (
    challenge.status !== 401 ||
    !challenge.headers.get('www-authenticate')?.includes(`Bearer resource_metadata="${metadata}"`)
  )
    throw Error('Unexpected MCP challenge.')

  const protectedResource = await request(metadata, options)
  if (!protectedResource.ok) throw Error('Resource metadata unavailable.')
  const { resource: target, authorization_servers: issuers } = await protectedResource.json<{
    resource?: unknown
    authorization_servers?: unknown
  }>()
  if (target !== resource || !Array.isArray(issuers) || issuers.length !== 1 || issuers[0] !== control)
    throw Error('Incorrect staging resource metadata.')

  const server = await request(control + '/.well-known/oauth-authorization-server', options)
  if (!server.ok || (await server.json<{ issuer?: unknown }>()).issuer !== control)
    throw Error('Incorrect staging issuer.')
}

if (import.meta.main) {
  try {
    await smokeStaging(process.env.WORKERS_SUBDOMAIN ?? '')
    console.log('Staging OAuth discovery and MCP challenge passed.')
  } catch {
    console.error('Staging smoke check failed. Inspect both Workers before retrying.')
    process.exitCode = 1
  }
}

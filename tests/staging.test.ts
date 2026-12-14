import { expect, it, vi } from 'vitest'
import { smokeStaging } from '../scripts/smoke-staging.ts'

const gateway = 'https://mcp-gateway-staging.example.workers.dev'
const control = 'https://mcp-control-staging.example.workers.dev'
const metadata = gateway + '/.well-known/oauth-protected-resource/mcp'

function fixture(status = 401, authorization = control, issuer = control) {
  return vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(null, {
        status,
        headers: { 'www-authenticate': `Bearer resource_metadata="${metadata}"` },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ resource: gateway + '/mcp', authorization_servers: [authorization] }),
    )
    .mockResolvedValueOnce(Response.json({ issuer }))
}

it('probes only staging without credentials or redirects', async () => {
  const request = fixture()
  await smokeStaging('example', request)
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    gateway + '/mcp',
    metadata,
    control + '/.well-known/oauth-authorization-server',
  ])
  for (const [, options] of request.mock.calls) {
    expect(options?.redirect).toBe('error')
    expect(new Headers(options?.headers).has('authorization')).toBe(false)
  }
})

it('rejects anonymous access, cross-environment metadata and malformed targets', async () => {
  const production = control.replace('staging', 'production')
  await expect(smokeStaging('example', fixture(200))).rejects.toThrow('challenge')
  await expect(smokeStaging('example', fixture(401, production))).rejects.toThrow('metadata')
  await expect(smokeStaging('example', fixture(401, control, production))).rejects.toThrow('issuer')
  const request = fixture()
  await expect(smokeStaging('example.invalid/', request)).rejects.toThrow('subdomain')
  expect(request).not.toHaveBeenCalled()
})

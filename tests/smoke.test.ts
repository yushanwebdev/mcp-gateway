import { expect, it, vi } from 'vitest'
import { smoke } from '../scripts/smoke.ts'

const gateway = 'https://mcp-staging.yushanweb.dev'
const control = 'https://mcp-admin-staging.yushanweb.dev'
const production = 'https://mcp-admin.yushanweb.dev'

function fixture({
  host = gateway,
  admin = control,
  status = 401,
  authorization = admin,
  issuer = admin,
  enrolled = true,
  protectedStatus = 401,
}: {
  host?: string
  admin?: string
  status?: number
  authorization?: string
  issuer?: string
  enrolled?: boolean
  protectedStatus?: number
} = {}) {
  return vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(null, {
        status,
        headers: {
          'www-authenticate': `Bearer resource_metadata="${host}/.well-known/oauth-protected-resource/mcp"`,
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ resource: host + '/mcp', authorization_servers: [authorization] }),
    )
    .mockResolvedValueOnce(
      Response.json({
        issuer,
        registration_endpoint: admin + '/oauth/register',
        authorization_endpoint: admin + '/authorize',
        token_endpoint: admin + '/oauth/token',
      }),
    )
    .mockResolvedValueOnce(Response.json({ authenticated: false, enrolled }))
    .mockResolvedValueOnce(new Response(null, { status: protectedStatus }))
}

it.each([
  ['staging', gateway, control],
  ['production', 'https://mcp.yushanweb.dev', production],
] as const)('probes only %s without credentials or redirects', async (stage, host, admin) => {
  const request = fixture({ host, admin })
  await smoke(stage, request)
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    host + '/mcp',
    host + '/.well-known/oauth-protected-resource/mcp',
    admin + '/.well-known/oauth-authorization-server',
    admin + '/api/session',
    admin + '/api/state',
  ])
  for (const [, options] of request.mock.calls) {
    expect(options?.redirect).toBe('error')
    expect(new Headers(options?.headers).has('authorization')).toBe(false)
  }
})

it('rejects anonymous access, missing enrollment and cross-environment metadata', async () => {
  await expect(smoke('staging', fixture({ status: 200 }))).rejects.toThrow('challenge')
  await expect(smoke('staging', fixture({ authorization: production }))).rejects.toThrow('metadata')
  await expect(smoke('staging', fixture({ issuer: production }))).rejects.toThrow('issuer')
  await expect(smoke('staging', fixture({ enrolled: false }))).rejects.toThrow('enrollment')
  await expect(smoke('staging', fixture({ protectedStatus: 200 }))).rejects.toThrow('admin')
  const request = fixture()
  await expect(smoke('example.invalid/', request)).rejects.toThrow('stage')
  expect(request).not.toHaveBeenCalled()
})

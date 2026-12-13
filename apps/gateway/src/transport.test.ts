import { expect, it, vi } from 'vitest'
import { handleMcp } from './transport'
import type { AuthzResult, GatewayEnv, Tool } from '../../../packages/contracts/src'

const site = 'https://gateway.test'
const version = '2026-07-28'
const clientInfo = { name: 'test', version: '1' }
const tool: Tool = {
  ref: 'r',
  alias: 'docs_search',
  name: 'search',
  description: 'Find documents',
  inputSchema: { type: 'object' },
  serverId: 'internal',
}
function setup() {
  const authorizeV1 = vi.fn(async (): Promise<AuthzResult> => ({
    kind: 'permit',
    refs: ['r'],
    grantId: 'g',
    hash: 'h',
    rev: 1,
  }))
  const env = {
    INBOUND: { limit: async () => ({ success: true }) },
    GATEWAY_URL: site,
    CONTROL_URL: 'https://control.test',
    AUTHZ: { authorizeV1 },
  } as unknown as GatewayEnv
  const ports = {
    list: vi.fn(async () => [tool, { ...tool, ref: 's', alias: 'private_tool' }]),
    call: vi.fn(async () => ({ text: 'result', isError: false })),
  }
  const send = (body: string, overrides: Record<string, string> = {}, path = '/mcp') =>
    handleMcp(
      new Request(site + path, {
        method: 'POST',
        body,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer opaque',
          ...overrides,
        },
      }),
      env,
      ports,
    )
  const modern = (
    method: string,
    params: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) =>
    send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'id',
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientInfo': clientInfo,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
      { 'Mcp-Method': method, 'MCP-Protocol-Version': version, ...headers },
    )
  return { send, modern, ports, authorizeV1, env }
}

it('discovers capabilities and filters tools using fresh decisions', async () => {
  const { modern, authorizeV1 } = setup()
  expect(await (await modern('server/discover')).json()).toMatchObject({
    id: 'id',
    result: { supportedVersions: [version], capabilities: { tools: {} } },
  })
  expect(await (await modern('tools/list')).json()).toMatchObject({
    result: { tools: [{ name: tool.alias }] },
  })
  expect(authorizeV1).toHaveBeenCalledTimes(2)
  expect(authorizeV1).toHaveBeenCalledWith('opaque', site + '/mcp', expect.any(String))
  authorizeV1.mockResolvedValueOnce({ kind: 'invalid' })
  expect((await modern('tools/list')).status).toBe(401)
})

it('routes the public alias and denies stale aliases', async () => {
  const { modern, ports } = setup()
  const call = (name: string) =>
    modern('tools/call', { name, arguments: { q: 'test' } }, { 'Mcp-Name': name })
  expect(await (await call(tool.alias)).json()).toMatchObject({
    result: { content: [{ text: 'result' }] },
  })
  expect(await (await call('private_tool')).json()).toMatchObject({ error: { code: -32602 } })
  expect(ports.call).toHaveBeenCalledTimes(1)
  expect(ports.call).toHaveBeenCalledWith(
    expect.anything(),
    tool,
    { q: 'test' },
    expect.anything(),
    expect.any(Number),
  )
})

it('rejects mismatched modern headers before dispatch', async () => {
  const { modern, ports } = setup()
  for (const headers of [
    { 'Mcp-Name': 'other', 'Mcp-Method': 'tools/call' },
    { 'Mcp-Name': tool.alias, 'Mcp-Method': 'tools/list' },
  ]) {
    const response = await modern('tools/call', { name: tool.alias }, headers)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: -32020 } })
  }
  expect(ports.call).not.toHaveBeenCalled()
})

it('initializes legacy clients over a bounded SSE exchange', async () => {
  const { send } = setup()
  const response = await send(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        clientInfo,
        capabilities: {},
      },
    }),
  )
  expect(response.status).toBe(200)
  expect(response.headers.has('Mcp-Session-Id')).toBe(false)
  expect(await response.text()).toContain('"protocolVersion":"2025-11-25"')
})

it('rejects cross-origin, oversized and batched requests before RPC', async () => {
  const { send, authorizeV1 } = setup()
  expect((await send('{}', { Origin: 'https://untrusted.test' })).status).toBe(403)
  expect((await send('{}', { Host: 'untrusted.test' })).status).toBe(403)
  expect((await send('x'.repeat(32769))).status).toBe(413)
  expect((await send('[]')).status).toBe(400)
  expect((await send('{}', {}, '/mcp?access_token=query')).status).toBe(400)
  expect(authorizeV1).not.toHaveBeenCalled()
})

it('advertises canonical OAuth metadata and distinguishes invalid and denied credentials', async () => {
  const { send, env, ports, authorizeV1 } = setup()
  const metadata = site + '/.well-known/oauth-protected-resource/mcp'
  expect(await (await handleMcp(new Request(metadata), env, ports)).json()).toMatchObject({
    resource: site + '/mcp',
    authorization_servers: [env.CONTROL_URL],
  })
  const missing = await send('{}', { Authorization: '' })
  expect(missing.status).toBe(401)
  expect(missing.headers.get('WWW-Authenticate')).toContain(metadata)
  authorizeV1.mockResolvedValueOnce({ kind: 'denied' })
  const denied = await send('{}')
  expect(denied.status).toBe(403)
  expect(denied.headers.get('WWW-Authenticate')).toContain('insufficient_scope')
})

it('rejects an unsupported protocol revision without calling the tool', async () => {
  const { send, ports } = setup()
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: tool.alias },
  })
  const response = await send(body, { 'MCP-Protocol-Version': 'bogus' })
  expect(response.status).toBe(400)
  expect(ports.call).not.toHaveBeenCalled()
})

it('limits unauthenticated pressure before permission RPC and fails closed on limiter loss', async () => {
  const { env, send, authorizeV1 } = setup()
  env.INBOUND.limit = async () => ({ success: false })
  expect((await send('{}')).status).toBe(429)
  env.INBOUND.limit = async () => {
    throw Error('unavailable')
  }
  expect((await send('{}')).status).toBe(503)
  expect(authorizeV1).not.toHaveBeenCalled()
})

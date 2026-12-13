import { afterEach, expect, it, vi } from 'vitest'
import type { GatewayEnv, Tool } from '../packages/contracts/src'
import gateway from '../apps/gateway/src'
import { Catalog } from '../apps/gateway/src/catalog'
import { Admission } from '../apps/gateway/src/admission'
import { invoke } from '../packages/connectors/src'

vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {} }))
vi.mock('../packages/connectors/src', () => ({ invoke: vi.fn(), validateArgs: () => true }))
afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
})
function setup() {
  const tool: Tool = {
    ref: 'rev',
    alias: 'search',
    serverId: 'docs',
    name: 'lookup',
    description: 'Search',
    inputSchema: { type: 'object' },
  }
  const env = {
    GATEWAY_URL: 'https://gateway.example',
    CONTROL_URL: 'https://control.example',
    ALLOWED_ORIGINS: 'https://docs.example',
    RELEASE: 'v1',
    INBOUND: { limit: async () => ({ success: true }) },
    AUTHZ: {
      authorizeV1: vi.fn(async () => ({
        kind: 'permit',
        hash: 'h',
        refs: ['rev'],
        grantId: 'grant',
        rev: 1,
      })),
    },
  } as unknown as GatewayEnv
  const reserve = vi.spyOn(Admission.prototype, 'reserve').mockResolvedValue(true)
  const finish = vi.spyOn(Admission.prototype, 'finish').mockResolvedValue()
  vi.spyOn(Catalog.prototype, 'manifest').mockResolvedValue([tool])
  vi.spyOn(Catalog.prototype, 'visible').mockResolvedValue([tool])
  vi.spyOn(Catalog.prototype, 'resolve').mockResolvedValue({
    url: 'https://docs.example/mcp',
    key: 'sensitive-provider-key',
  })
  const logs = vi.spyOn(console, 'info').mockImplementation(() => {})
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const send = () =>
    gateway.fetch(
      new Request(env.GATEWAY_URL + '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sensitive-client-token',
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'search',
          'MCP-Protocol-Version': '2026-07-28',
        },
        body: JSON.stringify({
          id: 'sensitive-id',
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            name: 'search',
            arguments: { query: 'sensitive-question' },
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      }),
      env,
    )
  return { send, logs, errors, finish, reserve, env }
}
it('reports a tool timeout once and does not put request or provider secrets in diagnostics', async () => {
  const { send, reserve, finish, logs, errors } = setup()
  vi.mocked(invoke).mockRejectedValue(Error('upstream_timeout'))
  const res = await send()
  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({ id: 'sensitive-id', result: { isError: true } })
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(finish).toHaveBeenCalledTimes(1)
  expect(finish.mock.calls[0]?.slice(0, 3)).toEqual([
    res.headers.get('X-Request-Id'),
    'docs',
    'upstream_timeout',
  ])
  expect(
    JSON.stringify([reserve.mock.calls, finish.mock.calls, logs.mock.calls, errors.mock.calls]),
  ).not.toContain('sensitive-')
})
it('cannot replay a completed call after a diagnostic or final audit failure', async () => {
  const { send, finish, logs, errors } = setup()
  vi.mocked(invoke).mockResolvedValue({ text: 'sensitive-response', isError: false })
  vi.spyOn(Math, 'random').mockReturnValue(0)
  logs.mockImplementation(() => {
    throw Error('sink unavailable')
  })
  finish.mockRejectedValue(Error('sensitive-database-error'))
  expect(await (await send()).json()).toMatchObject({ result: { isError: false } })
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(finish).toHaveBeenCalledTimes(1)
  expect(errors).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'audit_incomplete' }))
  expect(JSON.stringify([logs.mock.calls, errors.mock.calls])).not.toContain('sensitive-')
})
it('blocks dispatch when the token is invalid or the reservation fails', async () => {
  const { send, env, reserve, finish } = setup()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(env.AUTHZ.authorizeV1).mockResolvedValueOnce({ kind: 'invalid' })
  expect((await send()).status).toBe(401)
  expect(reserve).not.toHaveBeenCalled()
  reserve.mockRejectedValueOnce(Error('write failure'))
  expect(await (await send()).json()).toMatchObject({ result: { isError: true } })
  expect(invoke).not.toHaveBeenCalled()
  expect(finish).not.toHaveBeenCalled()
})

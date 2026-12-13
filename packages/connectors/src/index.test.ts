import { afterEach, expect, it, vi } from 'vitest'
import { discover, invoke, validateArgs, validateEndpoint } from './index'

const origins = ['https://docs.mcp.cloudflare.com']
const url = origins[0] + '/mcp'
const schema = {
  type: 'object',
  properties: { query: { type: 'string', minLength: 2 } },
  required: ['query'],
}
const tool = {
  name: 'search',
  description: 'Search',
  inputSchema: schema,
  ref: 'r',
  alias: 'a',
  serverId: 's',
}
const rpc = (id: number, result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
const modern = () => rpc(1, { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } })
const call = (signal = new AbortController().signal) =>
  invoke(url, origins, 'secret', tool, { query: 'D1' }, signal)
function mockFetch() {
  const mock = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', mock)
  return mock
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('pins HTTPS origins and docs path even with malicious configuration', () => {
  expect(validateEndpoint(url, origins)).toBe(url)
  for (const value of [
    'http://example.org',
    'https://user@a.org',
    'https://127.1',
    'https://0x7f000001',
    'https://[::1]',
    'https://host.internal',
    'https://host.localhost',
    'https://evil.org:8080',
    url + '?key=x',
    url + '#x',
    url + '/other',
    url + '/../mcp',
  ])
    expect(() => validateEndpoint(value, [new URL(value).origin])).toThrow('invalid_endpoint')
  expect(() => validateEndpoint(url, [])).toThrow()
})
it('rejects unknown arguments, dangerous keys and unsupported schemas', () => {
  expect(validateArgs(schema, { query: 'D1' })).toBe(true)
  for (const value of [
    {},
    { query: 1 },
    { query: 'x' },
    { query: 'D1', extra: true },
    JSON.parse('{"query":"D1","__proto__":{}}'),
  ])
    expect(validateArgs(schema, value)).toBe(false)
  for (const value of [
    { ...schema, $ref: 'https://bad.org' },
    { ...schema, additionalProperties: true },
    { ...schema, properties: { constructor: { type: 'number' } } },
  ])
    expect(validateArgs(value, { query: 'D1' })).toBe(false)
})
it('negotiates current protocol, sends one call and strips untrusted output metadata', async () => {
  const mock = mockFetch()
    .mockResolvedValueOnce(modern())
    .mockResolvedValueOnce(
      rpc(2, { content: [{ type: 'text', text: 'hi\x00secret' }], _meta: { evil: true } }),
    )
  expect(await call()).toEqual({ text: 'hi[redacted]', isError: false })
  expect(mock).toHaveBeenCalledTimes(2)
  expect(mock.mock.calls[1]?.[1]).toMatchObject({
    redirect: 'error',
    credentials: 'omit',
    headers: { Authorization: 'Bearer secret', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'search' },
  })
})
it('performs legacy initialization and consumes SSE notifications followed by the list', async () => {
  const result = { jsonrpc: '2.0', id: 4, result: { tools: [tool] } }
  const mock = mockFetch()
    .mockResolvedValueOnce(new Response(null, { status: 400 }))
    .mockResolvedValueOnce(rpc(2, { protocolVersion: '2025-11-25', capabilities: { tools: {} } }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(
      new Response(
        'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: ' +
          JSON.stringify(result) +
          '\r\n\r\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
    )
  expect(await discover(url, origins)).toEqual([
    { name: 'search', description: 'Search', inputSchema: schema },
  ])
  expect(mock).toHaveBeenCalledTimes(4)
})
it('rejects repeated cursors without publishing partial results', async () => {
  mockFetch()
    .mockResolvedValueOnce(modern())
    .mockResolvedValueOnce(rpc(2, { tools: [tool], nextCursor: 'x' }))
    .mockResolvedValueOnce(rpc(3, { tools: [], nextCursor: 'x' }))
  await expect(discover(url, origins)).rejects.toThrow('upstream_invalid')
})
it('rejects redirects, excessive bytes, binary content and mismatched IDs without retry', async () => {
  for (const response of [
    new Response(null, { status: 302 }),
    rpc(2, { content: [{ type: 'text', text: 'x'.repeat(131072) }] }),
    rpc(2, { content: [{ type: 'image' }] }),
    rpc(3, { content: [] }),
  ]) {
    const mock = mockFetch().mockResolvedValueOnce(modern()).mockResolvedValueOnce(response)
    await expect(call()).rejects.toThrow('upstream_')
    expect(mock).toHaveBeenCalledTimes(2)
  }
})
it('enforces cancellation and the shared deadline', async () => {
  vi.useFakeTimers()
  const mock = mockFetch().mockImplementation(
    (_input, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('hidden'))),
      ),
  )
  const controller = new AbortController()
  controller.abort()
  await expect(call(controller.signal)).rejects.toThrow('upstream_cancelled')
  expect(mock).not.toHaveBeenCalled()
  const pending = expect(call()).rejects.toThrow('upstream_timeout')
  await vi.advanceTimersByTimeAsync(12000)
  await pending
})

it('scopes legacy state to a single invocation and closes it', async () => {
  const init = rpc(2, { protocolVersion: '2025-06-18', capabilities: { tools: {} } })
  init.headers.set('Mcp-Session-Id', 'one')
  const mock = mockFetch()
    .mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601 } }))
    .mockResolvedValueOnce(init)
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(rpc(4, { content: [{ type: 'text', text: 'done' }] }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  expect(await call()).toEqual({ text: 'done', isError: false })
  expect(mock.mock.calls[3]?.[1]?.headers).toMatchObject({ 'Mcp-Session-Id': 'one' })
  expect(mock.mock.calls[4]?.[1]).toMatchObject({
    method: 'DELETE',
    redirect: 'error',
    headers: { 'Mcp-Session-Id': 'one' },
  })
})

import { createMcpHandler } from 'agents/mcp/server'
import { ProtocolError, Server } from '@modelcontextprotocol/server'
import type { Decision, GatewayEnv, Tool } from '../../../packages/contracts/src'

export interface TransportPorts {
  list(decision: Decision): Promise<Tool[]>
  call(
    decision: Decision,
    tool: Tool,
    args: Record<string, unknown>,
    signal: AbortSignal,
    authMs: number,
  ): Promise<{ text: string; isError: boolean }>
}

const limit = 32 * 1024
const metadata = '/.well-known/oauth-protected-resource'
const scope = 'mcp:read'
const empty = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers: { 'Cache-Control': 'no-store', ...headers } })

function challenge(origin: string, error?: 'invalid_token' | 'insufficient_scope') {
  const suffix = error ? `, error="${error}"` : ''
  return empty(error === 'insufficient_scope' ? 403 : 401, {
    'WWW-Authenticate': `Bearer resource_metadata="${origin}${metadata}/mcp", scope="${scope}"${suffix}`,
  })
}

async function readBody(req: Request) {
  const reader = req.body?.getReader()
  const bytes = new Uint8Array(limit)
  let size = 0
  while (reader) {
    const chunk = await reader.read()
    if (chunk.done) break
    if (size + chunk.value.length > limit) {
      void reader.cancel().catch(() => {})
      return empty(413)
    }
    bytes.set(chunk.value, size)
    size += chunk.value.length
  }
  const body: unknown = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)),
  )
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
      { status: 400 },
    )
  }
  return body
}

function buildServer(ports: TransportPorts, decision: Decision, signal: AbortSignal, authMs: number) {
  const server = new Server(
    { name: 'personal-gateway', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  const allowed = new Set(decision.refs)
  async function visible() {
    try {
      return (await ports.list(decision)).filter((tool) => allowed.has(tool.ref))
    } catch {
      throw new ProtocolError(-32603, 'Catalog unavailable')
    }
  }
  server.setRequestHandler('tools/list', async () => ({
    tools: (await visible()).map(({ alias, description, inputSchema }) => ({
      name: alias,
      description,
      inputSchema: { ...inputSchema, type: 'object' as const },
    })),
  }))
  server.setRequestHandler('tools/call', async ({ params }) => {
    const matches = (await visible()).filter((tool) => tool.alias === params.name)
    const tool = matches[0]
    if (!tool || matches.length !== 1) throw new ProtocolError(-32602, 'Unknown tool')
    try {
      const { text, isError } = await ports.call(decision, tool, params.arguments ?? {}, signal, authMs)
      return { content: [{ type: 'text' as const, text }], isError }
    } catch {
      throw new ProtocolError(-32603, 'Tool unavailable')
    }
  })
  return server
}

export async function handleMcp(
  req: Request,
  env: GatewayEnv,
  ports: TransportPorts,
  id: string = crypto.randomUUID(),
): Promise<Response> {
  const url = new URL(req.url)
  const origin = req.headers.get('Origin')
  const host = req.headers.get('Host')
  if (
    url.origin !== env.GATEWAY_URL ||
    (host !== null && host.toLowerCase() !== url.host) ||
    (origin !== null && origin !== url.origin)
  )
    return empty(403)
  if (url.search) return empty(400)
  const resource = url.origin + '/mcp'
  if (url.pathname === metadata || url.pathname === metadata + '/mcp') {
    if (req.method !== 'GET') return empty(405, { Allow: 'GET' })
    return Response.json({
      resource,
      authorization_servers: [env.CONTROL_URL],
      scopes_supported: [scope],
      bearer_methods_supported: ['header'],
    })
  }
  if (url.pathname !== '/mcp') return empty(404)
  if (req.method !== 'POST') return empty(405, { Allow: 'POST' })
  if (req.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    return empty(415)
  if (Number(req.headers.get('Content-Length')) > limit) return empty(413)
  const gate = await env.INBOUND.limit({ key: req.headers.get('CF-Connecting-IP') || 'local' }).catch(
    () => null,
  )
  if (!gate) return empty(503)
  if (!gate.success) return empty(429, { 'Retry-After': '60' })
  const auth = req.headers.get('Authorization')
  const token = auth?.match(/^Bearer +([a-z0-9:._~+/-]+=*)$/i)?.[1]
  if (!token) return challenge(url.origin, auth ? 'invalid_token' : undefined)
  const parsedBody = await readBody(req).catch(() =>
    Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
      { status: 400 },
    ),
  )
  if (parsedBody instanceof Response) return parsedBody

  try {
    const start = Date.now()
    const decision = await env.AUTHZ.authorizeV1(token, resource, id)
    const authMs = Date.now() - start
    if (decision.kind === 'invalid') return challenge(url.origin, 'invalid_token')
    if (decision.kind === 'denied') return challenge(url.origin, 'insufficient_scope')
    if (decision.kind !== 'permit') return empty(503)
    // One factory per request. No bearer, cookies or session data enter the SDK.
    const headers = new Headers(req.headers)
    headers.delete('Authorization')
    headers.delete('Cookie')
    headers.delete('Mcp-Session-Id')
    const request = new Request(resource, { method: 'POST', headers, signal: req.signal })
    const handler = createMcpHandler(() => buildServer(ports, decision, req.signal, authMs), {
      corsOptions: false,
      allowedOriginHostnames: '*',
      legacy: 'stateless',
      maxSubscriptions: 0,
    })
    const response = await handler.fetch(request, { parsedBody })
    const result = new Response(response.body, response)
    result.headers.set('Cache-Control', 'no-store')
    return result
  } catch {
    return empty(503)
  }
}

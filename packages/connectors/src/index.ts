import type { Schema, Tool } from '../../contracts/src'
import { record, supported, validateArgs } from './schema'
export { validateArgs }

const modern = '2026-07-28'
const legacy = ['2025-11-25', '2025-06-18', '2025-03-26']
const clientInfo = { name: 'personal-gateway', version: '1.0' }
const maximum = 128 * 1024
const toolName = /^[a-zA-Z0-9_.-]{1,128}$/
class Failure extends Error {}
function fail(code = 'upstream_invalid'): never {
  throw new Failure(code)
}

export function validateEndpoint(url: string, allowedOrigins: string[]): string {
  if (
    url.length > 2048 ||
    !/^https:\/\/[a-zA-Z0-9.-]+(?::443)?(?:\/[^?#\\\s]*)?$/.test(url) ||
    // oxlint-disable-next-line no-control-regex -- reject or strip unsafe control characters
    /[\x00-\x1f\x7f]|%2e|%2f|%5c|\/\.{1,2}(?:\/|$)/i.test(url)
  )
    fail('invalid_endpoint')
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return fail('invalid_endpoint')
  }
  const host = parsed.hostname
  if (
    !allowedOrigins.includes(parsed.origin) ||
    !host.includes('.') ||
    host.endsWith('.') ||
    /(?:^|\.)(?:\d+|localhost|local|internal|home|lan|test|invalid|example|onion|arpa)$/.test(host) ||
    host
      .split('.')
      .some((part) => !part || part.startsWith('-') || part.endsWith('-') || part.length > 63) ||
    (host === 'docs.mcp.cloudflare.com' && parsed.pathname !== '/mcp')
  )
    fail('invalid_endpoint')
  return parsed.href
}

function parse(data: string, id: number): Schema | undefined {
  let message: unknown
  try {
    message = JSON.parse(data)
  } catch {
    return fail()
  }
  if (!record(message) || message.jsonrpc !== '2.0') fail()
  if (
    !('id' in message) &&
    typeof message.method === 'string' &&
    message.method.startsWith('notifications/')
  )
    return
  if (message.id !== id || 'method' in message) fail()
  if (record(message.error)) {
    if (message.error.code === -32601) fail('upstream_method')
    fail('upstream_rpc')
  }
  if (
    !record(message.result) ||
    ('resultType' in message.result && message.result.resultType !== 'complete')
  )
    fail()
  return message.result
}

async function read(response: Response, id: number): Promise<Schema> {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  const stream = response.body
  if (!stream || (type !== 'application/json' && type !== 'text/event-stream')) fail()
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0,
    buffer = '',
    data: string[] = []
  try {
    while (true) {
      const { value, done } = await reader.read()
      size += value?.byteLength ?? 0
      if (size > maximum) fail('upstream_too_large')
      buffer += decoder.decode(value, { stream: !done })
      if (type === 'text/event-stream') {
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const raw of lines) {
          const line = raw.replace(/\r$/, '')
          if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
          if (!line && data.length) {
            const payload = data.join('\n')
            data = []
            if (payload) {
              const result = parse(payload, id)
              if (result) return result
            }
          }
        }
      }
      if (done) return type === 'application/json' ? (parse(buffer, id) ?? fail()) : fail()
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

type Send = (method: string, params: Schema) => Promise<Schema>
async function run<T>(
  url: string,
  origins: string[],
  key: string | undefined,
  signal: AbortSignal | undefined,
  work: (send: Send) => Promise<T>,
): Promise<T> {
  const endpoint = validateEndpoint(url, origins)
  if (key !== undefined && (key.length > 4096 || !/^[a-zA-Z0-9._~+/-]{1,4096}=*$/.test(key)))
    fail('invalid_key')
  const controller = new AbortController()
  const cancel = () => controller.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, 12000)
  let version = modern,
    session = '',
    sequence = 0
  async function send(method: string, params: Schema): Promise<Schema> {
    const id = ++sequence
    const headers: Record<string, string> = {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    }
    if (key) headers.Authorization = 'Bearer ' + key
    if (session) headers['Mcp-Session-Id'] = session
    if (method !== 'initialize') headers['MCP-Protocol-Version'] = version
    if (version === modern) {
      headers['Mcp-Method'] = method
      if (typeof params.name === 'string') headers['Mcp-Name'] = params.name
      params = {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': clientInfo,
        },
      }
    }
    const notify = method === 'notifications/initialized'
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal: controller.signal,
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: notify ? undefined : id, method, params }),
    })
    if (!response.ok || notify) {
      void response.body?.cancel().catch(() => {})
      if (notify && response.status === 202) return {}
      if (method === 'server/discover' && response.status === 400) fail('upstream_method')
      fail(response.status === 429 ? 'upstream_rate_limit' : 'upstream_http')
    }
    if (method === 'initialize') {
      const assigned = response.headers.get('Mcp-Session-Id') ?? ''
      if (!/^[!-~]{0,256}$/.test(assigned)) fail()
      session = assigned
    }
    return read(response, id)
  }
  try {
    if (signal?.aborted) fail('upstream_cancelled')
    // Only negotiate on discovery. A dispatched tools/call is never retried.
    let info: Schema
    try {
      info = await send('server/discover', {})
      if (!Array.isArray(info.supportedVersions) || !info.supportedVersions.includes(modern)) fail()
    } catch (error) {
      if (!(error instanceof Failure && error.message === 'upstream_method')) throw error
      version = legacy[0]!
      info = await send('initialize', { protocolVersion: version, clientInfo, capabilities: {} })
      if (typeof info.protocolVersion !== 'string' || !legacy.includes(info.protocolVersion)) fail()
      version = info.protocolVersion
      await send('notifications/initialized', {})
    }
    if (!record(info.capabilities) || !record(info.capabilities.tools)) fail()
    return await work(send)
  } catch (error) {
    if (signal?.aborted) fail('upstream_cancelled')
    if (controller.signal.aborted) fail('upstream_timeout')
    if (error instanceof Failure) throw error
    return fail('upstream_network')
  } finally {
    // Stateful legacy providers may accept explicit end-of-session. Cleanup
    // stays within the original deadline and never changes the call result.
    if (session && !controller.signal.aborted) {
      const headers: Record<string, string> = {
        'Mcp-Session-Id': session,
        'MCP-Protocol-Version': version,
      }
      if (key) headers.Authorization = 'Bearer ' + key
      await fetch(endpoint, {
        method: 'DELETE',
        redirect: 'error',
        credentials: 'omit',
        headers,
        signal: controller.signal,
      })
        .then((response) => response.body?.cancel())
        .catch(() => {})
    }
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    cancel()
  }
}

function clean(text: string, key?: string) {
  return (key ? text.replaceAll(key, '[redacted]') : text).replace(
    // oxlint-disable-next-line no-control-regex -- reject or strip unsafe control characters
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
    '',
  )
}

export function discover(url: string, allowedOrigins: string[], key?: string) {
  return run(url, allowedOrigins, key, undefined, async (send) => {
    const tools: Array<Pick<Tool, 'name' | 'description' | 'inputSchema'>> = []
    const cursors = new Set<string>()
    let params: Schema = {}
    for (let page = 0; page < 4; page++) {
      const { tools: list, nextCursor } = await send('tools/list', params)
      if (!Array.isArray(list) || tools.length + list.length > 64) fail()
      for (const candidate of list as unknown[]) {
        if (!record(candidate)) fail()
        const { name, description = '', inputSchema } = candidate
        if (
          typeof name !== 'string' ||
          !toolName.test(name) ||
          tools.some((t) => t.name === name) ||
          typeof description !== 'string' ||
          description.length > 2048 ||
          !supported(inputSchema)
        )
          fail('unsupported_tool')
        const serialized = JSON.stringify(inputSchema)
        if (serialized.length > 8192 || (key && (serialized.includes(key) || name.includes(key))))
          fail('unsupported_tool')
        tools.push({ name, description: clean(description, key), inputSchema })
      }
      if (nextCursor === undefined) return tools
      if (
        typeof nextCursor !== 'string' ||
        !nextCursor ||
        nextCursor.length > 1024 ||
        cursors.has(nextCursor)
      )
        fail()
      cursors.add(nextCursor)
      params = { cursor: nextCursor }
    }
    return fail()
  })
}

export async function invoke(
  url: string,
  allowedOrigins: string[],
  key: string | undefined,
  tool: Tool,
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  if (!toolName.test(tool.name) || !validateArgs(tool.inputSchema, args)) fail('invalid_arguments')
  return run(url, allowedOrigins, key, signal, async (send) => {
    const { content, isError = false } = await send('tools/call', { name: tool.name, arguments: args })
    if (!Array.isArray(content) || typeof isError !== 'boolean') fail()
    const parts: string[] = []
    for (const item of content as unknown[]) {
      if (!record(item) || item.type !== 'text' || typeof item.text !== 'string') fail()
      parts.push(item.text)
    }
    return { text: clean(parts.join('\n'), key), isError }
  })
}

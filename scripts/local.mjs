import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { extname, resolve } from 'node:path'
import { Miniflare, Response, convertV4MiniflareOptions } from 'miniflare'

const loopback = '127.0.0.1'
const fixture = process.env.LOCAL_FIXTURE === '1'
const liveDocs = process.env.LIVE_DOCS === '1'
if (liveDocs && fixture) throw Error('Choose either live docs or the fixture')
const ephemeral = liveDocs || fixture || process.env.NODE_ENV === 'test'
process.umask(0o077)
mkdirSync('.local', { recursive: true, mode: 0o700 })
process.env.XDG_CONFIG_HOME = resolve('.local/config')
process.env.WRANGLER_HIDE_BANNER = 'true'
process.env.WRANGLER_LOG = 'error'
process.env.WRANGLER_LOG_PATH = resolve('.local/logs')
process.env.WRANGLER_SEND_METRICS = 'false'
const { unstable_splitSqlQuery: splitSQL, unstable_readConfig: readConfig } = await import('wrangler')

function secret(name, generate) {
  const path = '.local/' + name
  if (!existsSync(path)) writeFileSync(path, generate(), { flag: 'wx', mode: 0o600 })
  return readFileSync(path, 'utf8').trim()
}
const key = () => randomBytes(32).toString('base64')
const keyring = JSON.stringify({ active: 'v1', keys: { v1: ephemeral ? key() : secret('vault', key) } })
const epoch = ephemeral ? randomUUID() : secret('epoch', randomUUID)
const bootstrap =
  process.env.BOOTSTRAP_SECRET || secret('bootstrap', () => randomBytes(32).toString('base64url'))
if (bootstrap.length < 32) throw Error('BOOTSTRAP_SECRET needs at least 32 characters')

const media = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript'],
  ['.css', 'text/css'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'],
])
function assets(req) {
  let path = new URL(req.url).pathname
  if (/^\/(?:admin|consent)?\/?$/.test(path)) path = '/index.html'
  const type = media.get(extname(path))
  const file = 'apps/console/dist' + path
  if (!type || !/^\/[a-zA-Z0-9_./-]+$/.test(path) || path.includes('..') || !existsSync(file))
    return new Response(null, { status: 404 })
  return new Response(req.method === 'HEAD' ? null : readFileSync(file), {
    headers: { 'Content-Type': type },
  })
}

// In fixture mode no request ever leaves the gateway for a remote provider.
async function upstream(req) {
  if (req.url !== 'https://docs.mcp.cloudflare.com/mcp' || req.method !== 'POST')
    return new Response(null, { status: 403 })
  const { id, method, params } = await req.json()
  const name = 'search_cloudflare_documentation'
  const reply = (result) =>
    Response.json({ jsonrpc: '2.0', id, result: { ...result, resultType: 'complete' } })
  if (method === 'server/discover')
    return reply({ supportedVersions: ['2026-07-28'], capabilities: { tools: {} } })
  if (method === 'tools/list')
    return reply({
      tools: [
        {
          name,
          description: 'Search the local documentation fixture',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
            additionalProperties: false,
          },
        },
      ],
    })
  if (method === 'tools/call' && params.name === name && typeof params.arguments?.query === 'string')
    return reply({ content: [{ type: 'text', text: 'Local documentation result' }], isError: false })
  return Response.json({
    jsonrpc: '2.0',
    id,
    error: { code: -32602, message: 'Invalid fixture request' },
  })
}

function bundle(name, secrets, serviceBindings) {
  const config = 'apps/' + name + '/wrangler.jsonc'
  const options = readConfig({ config })
  const outdir = resolve('.local', name)
  execFileSync(
    'node_modules/.bin/wrangler',
    ['deploy', '--dry-run', '--config', config, '--outdir', outdir],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  )
  return {
    name,
    modules: true,
    scriptPath: outdir + '/index.js',
    compatibilityDate: options.compatibility_date,
    compatibilityFlags: options.compatibility_flags,
    bindings: { ...options.vars, ...secrets },
    serviceBindings,
    ratelimits: Object.fromEntries(options.ratelimits.map(({ name, ...config }) => [name, config])),
    d1Databases: options.d1_databases.map((db) => db.binding),
    kvNamespaces: options.kv_namespaces.map((kv) => kv.binding),
    unsafeDirectSockets: [{ host: loopback, port: 0 }],
  }
}

async function migrate(db, name) {
  const dir = 'infra/migrations/' + name
  await db.prepare('CREATE TABLE IF NOT EXISTS local_migration (name TEXT PRIMARY KEY)').run()
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    if (await db.prepare('SELECT name FROM local_migration WHERE name=?').bind(file).first()) continue
    const sql = readFileSync(dir + '/' + file, 'utf8')
    await db.batch([
      ...splitSQL(sql).map((statement) => db.prepare(statement)),
      db.prepare('INSERT INTO local_migration VALUES (?)').bind(file),
    ])
  }
}

// Stream both ways, preserving SSE and separate Set-Cookie values.
function listen(target, port) {
  const server = createServer((req, res) => {
    if (
      req.headers.host !== 'localhost:' + port ||
      !req.url.startsWith('/') ||
      req.url.startsWith('//')
    ) {
      res.writeHead(403).end()
      return
    }
    const proxy = request(
      { hostname: loopback, port: target.port, method: req.method, path: req.url, headers: req.headers },
      (response) => {
        res.writeHead(response.statusCode, response.headers)
        response.pipe(res)
        response.on('error', () => res.destroy())
      },
    )
    proxy.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    res.on('close', () => proxy.destroy())
    req.on('error', () => proxy.destroy())
    req.pipe(proxy)
  })
  return new Promise((ok, fail) => server.once('error', fail).listen(port, loopback, () => ok(server)))
}

const control = bundle(
  'control',
  { RECOVERY_EPOCH: epoch, BOOTSTRAP_SECRET: bootstrap },
  { ASSETS: assets, CATALOG_ADMIN: { name: 'gateway', entrypoint: 'CatalogAdmin' } },
)
const gateway = bundle(
  'gateway',
  { KEYRING: keyring },
  { AUTHZ: { name: 'control', entrypoint: 'Authz' } },
)
if (fixture) gateway.outboundService = upstream
// Opt-in integration run. Only the anonymous public documentation endpoint can
// leave this local harness. Never forward browser headers or bearer credentials.
if (liveDocs)
  gateway.outboundService = async (req) => {
    if (
      req.url !== 'https://docs.mcp.cloudflare.com/mcp' ||
      req.method !== 'POST' ||
      req.headers.has('authorization')
    )
      return new Response(null, { status: 403 })
    const headers = {}
    for (const name of [
      'accept',
      'content-type',
      'mcp-method',
      'mcp-name',
      'mcp-protocol-version',
      'mcp-session-id',
    ]) {
      if (req.headers.has(name)) headers[name] = req.headers.get(name)
    }
    const upstream = await fetch(req.url, {
      method: 'POST',
      body: await req.arrayBuffer(),
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(12000),
    })
    const out = { 'content-type': upstream.headers.get('content-type') || 'application/octet-stream' }
    if (upstream.headers.has('mcp-session-id'))
      out['mcp-session-id'] = upstream.headers.get('mcp-session-id')
    return new Response(upstream.body, { status: upstream.status, headers: out })
  }
const mf = new Miniflare({
  ...convertV4MiniflareOptions({ host: loopback, cf: false, workers: [control, gateway] }),
  logRequests: false,
  ...(ephemeral ? {} : { resourcePersistencePath: resolve('.local/state') }),
})
const servers = []
async function close() {
  for (const server of servers) {
    server.close()
    server.closeAllConnections()
  }
  await mf.dispose()
}
try {
  await migrate(await mf.getD1Database('IDENTITY_DB', 'control'), 'identity')
  await migrate(await mf.getD1Database('GATEWAY_DB', 'gateway'), 'gateway')
  servers.push(await listen(await mf.unsafeGetDirectURL('gateway'), 8788))
  servers.push(await listen(await mf.unsafeGetDirectURL('control'), 8787))
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
  console.log('Control http://localhost:8787/admin  ·  MCP http://localhost:8788/mcp')
  if (!process.env.BOOTSTRAP_SECRET) console.log('Bootstrap file .local/bootstrap')
  if (fixture) console.log('Using an isolated documentation fixture')
} catch (error) {
  await close()
  throw error
}

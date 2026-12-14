// Run from an exclusive, protected deployment job. No implicit live mode.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { domains } from './domains.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const [stage, ...flags] = process.argv.slice(2)
const live = flags.includes('--apply')
const env = process.env
const stagingCI = env.GITHUB_ACTIONS === 'true' && stage === 'staging' && live
const control = 'mcp-control-' + stage
const gateway = 'mcp-gateway-' + stage
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const hex = /^[a-f0-9]{32}$/i
const release = env.RELEASE || env.GITHUB_SHA || 'dry-run'

class ReleaseError extends Error {}
function check(ok, reason) {
  if (!ok) throw new ReleaseError(reason)
}

function validate() {
  check(['staging', 'production'].includes(stage), 'Choose staging or production.')
  const expected = live ? ['--apply', '--confirm-free'] : ['--dry-run']
  if (live && stage === 'production') expected.push('--staging-verified')
  if (live && flags.includes('--resume-storage')) expected.push('--resume-storage')
  check(
    flags.length === expected.length && expected.every((x) => flags.includes(x)),
    'Required options: ' + expected.join(' '),
  )
  if (!live) return
  check(
    hex.test(env.CLOUDFLARE_ACCOUNT_ID) && env.CLOUDFLARE_API_TOKEN,
    'Missing Cloudflare credentials.',
  )
  check(release !== 'dry-run' && /^[A-Za-z0-9._-]{1,64}$/.test(release), 'Set RELEASE to a build ID.')
}

function checkInitialSecrets() {
  check(
    /^[A-Za-z0-9_-]{43,128}$/.test(env.BOOTSTRAP_SECRET ?? ''),
    'Supply a random base64url BOOTSTRAP_SECRET.',
  )
  let ring
  try {
    ring = JSON.parse(env.KEYRING)
  } catch {
    throw new ReleaseError('Supply a JSON KEYRING.')
  }
  const key = ring?.keys?.[ring.active]
  check(
    typeof ring?.active === 'string' &&
      /^[a-zA-Z0-9_-]{1,32}$/.test(ring.active) &&
      Object.keys(ring).length === 2 &&
      Object.keys(ring.keys ?? {}).length === 1 &&
      typeof key === 'string' &&
      /^[A-Za-z0-9+/]{43}=$/.test(key) &&
      Buffer.from(key, 'base64').toString('base64') === key &&
      Buffer.from(key, 'base64').toString('base64url') !== env.BOOTSTRAP_SECRET,
    'Invalid initial KEYRING. Use one independent base64-encoded 32-byte key.',
  )
}

async function api(path, method = 'GET', data) {
  const upload = data instanceof FormData
  const headers = { Authorization: 'Bearer ' + env.CLOUDFLARE_API_TOKEN }
  if (upload) headers['If-None-Match'] = '*'
  else if (data) headers['Content-Type'] = 'application/json'
  const result = await fetch(
    'https://api.cloudflare.com/client/v4/accounts/' + env.CLOUDFLARE_ACCOUNT_ID + path,
    {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      body: upload ? data : JSON.stringify(data),
    },
  )
  const response = await result.json()
  if (
    method === 'GET' &&
    path.endsWith('/settings') &&
    result.status === 404 &&
    [10007, 10090].includes(response.errors?.[0]?.code)
  )
    return null
  check(
    result.ok && response.success === true,
    `Cloudflare ${method} ${path} failed (HTTP ${result.status}).`,
  )
  return response.result
}

async function list(path) {
  const entries = []
  for (let page = 1; ; page++) {
    const rows = await api(path + '?per_page=100&page=' + page)
    check(Array.isArray(rows), 'Invalid Cloudflare inventory.')
    entries.push(...rows)
    if (rows.length < 100) return entries
  }
}

function workerConfig(role, hosts, epoch, ids) {
  const dir = resolve(root, 'apps', role)
  const config = JSON.parse(readFileSync(join(dir, 'wrangler.jsonc'), 'utf8'))
  const isControl = role === 'control'
  const database = isControl ? 'identity' : 'gateway'
  const db = config.d1_databases[0]
  const name = isControl ? control : gateway
  config.name = name
  if (stage === 'production')
    config.ratelimits[0].namespace_id = String(Number(config.ratelimits[0].namespace_id) + 10)
  config.workers_dev = false
  config.routes = [{ pattern: hosts[role], custom_domain: true, previews_enabled: false }]
  config.preview_urls = false
  config.main = resolve(dir, config.main)
  config.services[0].service = isControl ? gateway : control
  db.database_name = 'mcp-' + database + '-' + stage
  db.database_id = ids[database]
  db.migrations_dir = resolve(dir, db.migrations_dir)
  delete config.$schema
  config.vars = {
    MCP_DEPLOYMENT: name,
    CONTROL_URL: `https://${hosts.control}`,
    GATEWAY_URL: `https://${hosts.gateway}`,
  }
  if (isControl) {
    config.assets.directory = resolve(dir, config.assets.directory)
    config.kv_namespaces[0].id = ids.kv
    config.vars.RECOVERY_EPOCH = epoch
  } else {
    config.vars.ALLOWED_ORIGINS = 'https://docs.mcp.cloudflare.com'
    config.vars.RELEASE = release
  }
  return config
}

function wrangler(dir, config, args, remote = false) {
  const file = join(dir, config.name + '.json')
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 })
  // No shell, inherited bootstrap values, project .env, or persistent Wrangler logs.
  const child = {
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    PATH: env.PATH,
    CI: 'true',
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_LOG_PATH: join(dir, 'logs'),
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    ...(remote && {
      CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN,
    }),
  }
  console.log(config.name, args.join(' '))
  const run = spawnSync(
    process.execPath,
    [resolve(root, 'node_modules/wrangler/bin/wrangler.js'), ...args, '--config', file],
    { cwd: dir, env: child, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  if (!remote && run.status !== 0) console.error(run.stderr?.toString())
  if (!remote) {
    const size = run.stdout.toString().match(/gzip: ([\d.]+) KiB/)
    if (size) {
      console.log('Gzip size:', size[1], 'KiB')
      check(Number(size[1]) <= 3072, 'Bundle exceeds Free limit.')
    }
  }
  check(
    run.status === 0,
    'Wrangler failed. Check the Cloudflare deployment and migration status before retrying.',
  )
}

async function settings(name) {
  const result = await api('/workers/scripts/' + name + '/settings')
  if (!result) return null
  const bindings = new Map(result.bindings.map((b) => [b.name, b]))
  check(bindings.get('MCP_DEPLOYMENT')?.text === name, 'Unmanaged Worker. Stopping.')
  return bindings
}

async function bootstrap(config, entrypoint, secret) {
  // The named entrypoint has no RPC methods. These versions can only return 503.
  check(!(await settings(config.name)), 'Worker already exists. Refusing stub replacement.')
  const form = new FormData()
  const bindings = Object.entries(config.vars).map(([name, text]) => ({
    type: 'plain_text',
    name,
    text,
  }))
  const db = config.d1_databases[0]
  bindings.push(
    { type: 'plain_text', name: 'MCP_STUB', text: 'yes' },
    { type: 'secret_text', name: secret, text: env[secret] },
    { type: 'd1', name: db.binding, id: db.database_id },
  )
  if (config.kv_namespaces)
    bindings.push({ type: 'kv_namespace', name: 'OAUTH_KV', namespace_id: config.kv_namespaces[0].id })
  form.set(
    'metadata',
    JSON.stringify({ main_module: 'stub.js', compatibility_date: config.compatibility_date, bindings }),
  )
  form.set(
    'stub.js',
    new Blob(
      [
        `import { WorkerEntrypoint } from 'cloudflare:workers';
    export class ${entrypoint} extends WorkerEntrypoint {}
    export default { fetch(){return new Response(null,{status:503})} };`,
      ],
      { type: 'application/javascript+module' },
    ),
    'stub.js',
  )
  console.log('Initializing', config.name)
  await api('/workers/scripts/' + config.name, 'PUT', form)
}

async function recordVersions(label) {
  for (const name of [control, gateway]) {
    const { deployments } = await api('/workers/scripts/' + name + '/deployments')
    const versions = deployments[0]?.versions
    check(
      versions?.length === 1 && versions[0].percentage === 100 && uuid.test(versions[0].version_id),
      'Expected one fully deployed version of ' + name,
    )
    console.log(label, name, versions[0].version_id)
  }
}

async function provision(dir, hosts) {
  const c = await settings(control)
  const g = await settings(gateway)
  if (stagingCI) {
    check(
      c && g && !c.has('MCP_STUB') && !g.has('MCP_STUB') && !c.has('BOOTSTRAP_SECRET'),
      'Finish staging enrollment and remove bootstrap access before enabling automation.',
    )
    await recordVersions('Previous')
  }
  // Create control first. A retry may finish the pair only if control is still inert.
  if (!c || !g) {
    check(!g && (!c || c.has('MCP_STUB')), 'Incomplete live deployment. Inspect both Workers manually.')
    checkInitialSecrets()
  }
  const epoch = c ? c.get('RECOVERY_EPOCH')?.text : crypto.randomUUID()
  check(uuid.test(epoch), 'Missing recovery epoch. Inspect control settings.')
  for (const worker of [c, g]) {
    if (worker)
      check(
        worker.get('CONTROL_URL')?.text === 'https://' + hosts.control &&
          worker.get('GATEWAY_URL')?.text === 'https://' + hosts.gateway,
        'Worker origins differ. Complete the domain migration before releasing.',
      )
  }
  if (g) check(g.get('KEYRING')?.type === 'secret_text', 'Gateway KEYRING missing.')
  // Wrangler reconciles the entire set of custom domains on each Worker.
  const current = await list('/workers/domains')
  for (const [role, host] of Object.entries(hosts)) {
    const service = 'mcp-' + role + '-' + stage
    check(
      current.every((d) => {
        if (d.hostname === host) return d.service === service
        return d.service !== service
      }),
      'Unexpected custom domain assignment. Inspect before releasing.',
    )
  }
  const databases = await list('/d1/database')
  const namespaces = await list('/storage/kv/namespaces')
  if (!c && !g && !flags.includes('--resume-storage')) {
    check(
      !databases.some((d) => ['mcp-identity-' + stage, 'mcp-gateway-' + stage].includes(d.name)) &&
        !namespaces.some((n) => n.title === 'mcp-oauth-' + stage),
      'Storage already exists. Inspect before retrying with --resume-storage.',
    )
  }
  const ids = {}
  for (const [key, worker, binding] of [
    ['identity', c, 'IDENTITY_DB'],
    ['gateway', g, 'GATEWAY_DB'],
    ['kv', c, 'OAUTH_KV'],
  ]) {
    const kv = key === 'kv'
    const name = 'mcp-' + (kv ? 'oauth' : key) + '-' + stage
    const existing = kv
      ? namespaces.find((n) => n.title === name)
      : databases.find((d) => d.name === name)
    const record = worker?.get(binding)
    if (worker)
      check(
        existing && (kv ? record?.namespace_id === existing.id : record?.id === existing.uuid),
        'Existing binding drift for ' + binding,
      )
    const row =
      existing ??
      (kv
        ? await api('/storage/kv/namespaces', 'POST', { title: name })
        : await api('/d1/database', 'POST', { name }))
    ids[key] = kv ? row.id : row.uuid
    check((kv ? hex : uuid).test(ids[key]), 'Unexpected storage ID.')
  }
  const ctrl = workerConfig('control', hosts, epoch, ids)
  const gw = workerConfig('gateway', hosts, epoch, ids)
  for (const config of [ctrl, gw]) {
    wrangler(
      dir,
      config,
      ['d1', 'migrations', 'apply', config.d1_databases[0].database_name, '--remote'],
      true,
    )
  }
  if (!c) await bootstrap(ctrl, 'Authz', 'BOOTSTRAP_SECRET')
  if (!g) await bootstrap(gw, 'CatalogAdmin', 'KEYRING')
  const initial = await settings(control)
  check(
    !initial.has('MCP_STUB') || initial.get('BOOTSTRAP_SECRET')?.type === 'secret_text',
    'Bootstrap secret missing.',
  )
  check((await settings(gateway)).get('KEYRING')?.type === 'secret_text', 'Keyring missing.')
  for (const config of [ctrl, gw]) {
    wrangler(dir, config, ['deploy', '--no-autoconfig', '--minify'], true)
    const deployed = await settings(config.name)
    check(!deployed.has('MCP_STUB'), 'Rollout incomplete.')
  }
  if (stagingCI) {
    check((await settings(gateway)).get('RELEASE')?.text === release, 'Staging revision mismatch.')
    await recordVersions('Deployed')
  }
  console.log(ctrl.vars.CONTROL_URL, ctrl.vars.GATEWAY_URL + '/mcp')
}

async function run() {
  validate()
  const hosts = domains(stage)
  const dir = mkdtempSync(join(tmpdir(), 'mcp-release-'))
  try {
    const ids = { identity: crypto.randomUUID(), gateway: crypto.randomUUID(), kv: '0'.repeat(32) }
    for (const role of ['control', 'gateway']) {
      const cfg = workerConfig(role, hosts, crypto.randomUUID(), ids)
      wrangler(dir, cfg, ['deploy', '--dry-run', '--no-autoconfig', '--minify'])
    }
    if (live) await provision(dir, hosts)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
run().catch((error) => {
  console.error(
    error instanceof ReleaseError
      ? error.message
      : 'Release interrupted. Inspect remote state before retrying.',
  )
  process.exitCode = 1
})

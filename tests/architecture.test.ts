import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { parseSync } from 'vite'
import { expect, it } from 'vitest'

// New runtime adapters are reviewed at the layer where they are introduced.
// Internal imports may target only src/ in the same layer or an allowed dependency.
const layers = {
  'packages/contracts': [],
  'packages/domain': ['packages/contracts'],
  'packages/connectors': ['packages/contracts'],
  'apps/control': [
    'packages/contracts',
    'packages/domain',
    'cloudflare:workers',
    '@cloudflare/workers-oauth-provider',
    '@simplewebauthn/server',
    'zod',
  ],
  'apps/gateway': [
    'packages/contracts',
    'packages/domain',
    'packages/connectors',
    'cloudflare:workers',
    '@modelcontextprotocol/server',
    'agents/mcp/server',
    'zod',
  ],
  'apps/console': [
    'packages/contracts',
    'packages/domain',
    'react',
    'react-dom',
    '@simplewebauthn/browser',
    'lucide-react',
  ],
}

for (const [layer, allowed] of Object.entries(layers)) {
  it(`${layer} respects the direction of its dependencies`, () => {
    const src = join(layer, 'src')
    const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
      (file) => /\.[cm]?[jt]sx?$/.test(file) && !/\.(test|spec)\./.test(file),
    )
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const path = join(src, file)
      const code = readFileSync(path, 'utf8')
      const parsed = parseSync(path, code)
      expect(parsed.errors, path).toEqual([])
      const check = (source: string, typeOnly: boolean) => {
        const target = source.startsWith('.')
          ? relative('.', resolve(dirname(path), source))
              .split(sep)
              .join('/')
          : source
        const permitted = [layer, ...allowed].some((dep) => {
          const root = dep in layers ? dep + '/src' : dep
          return target === root || target.startsWith(root + '/')
        })
        expect(permitted, `${path} imports ${source}`).toBe(true)
        if (target.startsWith('packages/contracts/'))
          expect(typeOnly, `${path} needs a type-only DTO import`).toBe(true)
      }
      for (const item of parsed.module.staticImports)
        check(item.moduleRequest.value, item.entries.length > 0 && item.entries.every((e) => e.isType))
      for (const item of parsed.module.staticExports)
        for (const entry of item.entries)
          if (entry.moduleRequest) check(entry.moduleRequest.value, entry.isType)
      for (const {
        moduleRequest: { start, end },
      } of parsed.module.dynamicImports) {
        const literal = code.slice(start, end)
        expect(literal, `${path} needs a literal import`).toMatch(/^(['"])[^'"\\]+\1$/)
        check(literal.slice(1, -1), false)
      }
    }
  })
}

interface WorkerConfig {
  name: string
  vars: Record<string, string>
  d1_databases: { binding: string; database_name: string; database_id: string }[]
  kv_namespaces?: { binding: string }[]
  services: { binding: string; service: string; entrypoint: string }[]
  compatibility_flags: string[]
  workers_dev: boolean
  routes: { pattern: string; custom_domain: boolean; previews_enabled: boolean }[]
  preview_urls: boolean
  observability: { logs: { invocation_logs: boolean }; traces: { enabled: boolean } }
  assets?: { run_worker_first: boolean }
}

// Run the actual dry-run renderer in an isolated child. Intercept Wrangler at
// the process boundary so these tests need neither built assets nor a CF account.
function render(stage: string) {
  const preload = `
    import cp from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    import { readFileSync } from 'node:fs'
    globalThis.fetch = () => { throw Error('Unexpected network request') }
    cp.spawnSync = (_,args,opts) => {
      if (!args.includes('--dry-run') || !args.includes('--config')) throw Error('Unexpected command')
      for (const key of ['CLOUDFLARE_API_TOKEN','BOOTSTRAP_SECRET','KEYRING'])
        if (key in opts.env) throw Error('Secret passed to dry run')
      console.log('CONFIG ' + readFileSync(args[args.indexOf('--config')+1],'utf8'))
      return {status:0,stdout:''}
    }
    syncBuiltinESMExports()
  `
  const output = execFileSync(
    process.execPath,
    [
      '--import',
      'data:text/javascript;base64,' + Buffer.from(preload).toString('base64'),
      'scripts/release.mjs',
      stage,
      '--dry-run',
    ],
    {
      encoding: 'utf8',
      env: { CLOUDFLARE_API_TOKEN: 'sentinel', KEYRING: 'sentinel', BOOTSTRAP_SECRET: 'sentinel' },
    },
  )
  expect(output).not.toContain('sentinel')
  return output
    .split('\n')
    .filter((line) => line.startsWith('CONFIG '))
    .map((line) => JSON.parse(line.slice(7)) as WorkerConfig)
}

it.each(['staging', 'production'])(
  '%s isolates Worker authority and suppresses request tracing',
  (stage) => {
    const workers = render(stage)
    expect(workers).toHaveLength(2)
    const control = workers.find((w) => w.name === 'mcp-control-' + stage)!
    const gateway = workers.find((w) => w.name === 'mcp-gateway-' + stage)!
    expect(control.assets?.run_worker_first).toBe(true)
    expect(gateway.assets).toBeUndefined()
    expect(control.kv_namespaces?.map((k) => k.binding)).toEqual(['OAUTH_KV'])
    expect(gateway.kv_namespaces ?? []).toEqual([])
    expect(control.services).toEqual([
      { binding: 'CATALOG_ADMIN', service: gateway.name, entrypoint: 'CatalogAdmin' },
    ])
    expect(gateway.services).toEqual([{ binding: 'AUTHZ', service: control.name, entrypoint: 'Authz' }])
    expect(control.d1_databases[0]?.database_id).not.toBe(gateway.d1_databases[0]?.database_id)
    for (const worker of workers) {
      const issuer = worker === control
      expect(worker.d1_databases).toEqual([
        expect.objectContaining({
          binding: issuer ? 'IDENTITY_DB' : 'GATEWAY_DB',
          database_name: (issuer ? 'mcp-identity-' : 'mcp-gateway-') + stage,
        }),
      ])
      const suffix = stage === 'staging' ? '-staging' : ''
      const adminHost = 'mcp-admin' + suffix + '.yushanweb.dev'
      const gatewayHost = 'mcp' + suffix + '.yushanweb.dev'
      expect(worker.vars.CONTROL_URL).toBe('https://' + adminHost)
      expect(worker.vars.GATEWAY_URL).toBe('https://' + gatewayHost)
      expect(worker.workers_dev).toBe(false)
      expect(worker.routes).toEqual([
        {
          pattern: issuer ? adminHost : gatewayHost,
          custom_domain: true,
          previews_enabled: false,
        },
      ])
      expect(worker.vars).not.toHaveProperty('KEYRING')
      expect(worker.vars).not.toHaveProperty('BOOTSTRAP_SECRET')
      expect(worker.preview_urls).toBe(false)
      expect(worker.compatibility_flags).toContain('global_fetch_strictly_public')
      expect(worker.observability.logs.invocation_logs).toBe(false)
      expect(worker.observability.traces.enabled).toBe(false)
    }
    expect(gateway.vars.ALLOWED_ORIGINS).toBe('https://docs.mcp.cloudflare.com')
    expect(gateway.vars).not.toHaveProperty('RECOVERY_EPOCH')
    expect(control.vars.RECOVERY_EPOCH).toMatch(/^[a-f0-9-]{36}$/)
  },
)

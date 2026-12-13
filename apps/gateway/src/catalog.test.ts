import { readFileSync } from 'node:fs'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import type { GatewayEnv } from '../../../packages/contracts/src'
import { Catalog } from './catalog'
import { Vault } from './vault'

const discover = vi.hoisted(() => vi.fn())
vi.mock('../../../packages/connectors/src', () => ({
  discover,
  validateEndpoint: (url: string) => url,
}))

function fixture() {
  const db = new DatabaseSync(':memory:')
  db.exec(readFileSync('infra/migrations/gateway/001_catalog.sql', 'utf8'))
  const binding = {
    prepare(sql: string) {
      const stmt = db.prepare(sql)
      const bind = (...args: SQLInputValue[]) => ({
        first: () => stmt.get(...args),
        all: () => ({ results: stmt.all(...args) }),
        run: () => ({ meta: stmt.run(...args) }),
      })
      return { bind, ...bind() }
    },
  }
  return new Catalog({
    GATEWAY_DB: binding,
    KEYRING: ring,
    GATEWAY_URL: 'https://test.example',
    ALLOWED_ORIGINS: 'https://docs.example',
  } as unknown as GatewayEnv)
}

const ring = JSON.stringify({ active: 'a', keys: { a: btoa('a'.repeat(32)) } })
const url = 'https://docs.example/mcp'
const definition = {
  name: 'search',
  description: 'Search docs',
  inputSchema: { type: 'object', properties: {} },
}

it('binds randomized ciphertext to environment, route, server and key version', async () => {
  const vault = new Vault(ring, 'preview')
  const sealed = await vault.seal('a', url, 'topsecret')
  expect(sealed).not.toContain('topsecret')
  expect(await vault.seal('a', url, 'topsecret')).not.toBe(sealed)
  await expect(vault.open('b', url, sealed)).rejects.toThrow('vault_unavailable')
  await expect(vault.open('a', url + '/other', sealed)).rejects.toThrow('vault_unavailable')
  await expect(new Vault(ring, 'production').open('a', url, sealed)).rejects.toThrow('vault_unavailable')
  await expect(
    vault.open('a', url, JSON.stringify({ ...JSON.parse(sealed), version: 'other' })),
  ).rejects.toThrow()
})

it('pins immutable manifests, rechecks visibility and blocks changed tools after approval', async () => {
  discover.mockResolvedValue([definition])
  const catalog = fixture()
  await catalog.command({ op: 'server.inspect', url, name: 'Docs', key: 'topsecret' })
  const server = (await catalog.servers())[0]!
  const { id, tools } = server
  const tool = tools[0]!
  expect(JSON.stringify(server)).not.toContain('topsecret')
  await expect(catalog.stage([tool.ref])).rejects.toThrow('inactive_tool')
  await catalog.command({ op: 'server.status', id, paused: false })
  const hash = await catalog.stage([tool.ref])
  expect(await catalog.stage([tool.ref])).toBe(hash)
  await expect(catalog.stage(Array(21).fill(tool.ref))).rejects.toThrow('invalid_refs')
  expect(await catalog.visible(tools)).toEqual(tools)
  await expect(catalog.resolve({ ...tool, name: 'other' })).rejects.toThrow('inactive_tool')
  await catalog.command({ op: 'server.rotate', id, key: 'newsecret' })
  expect(await catalog.resolve(tool)).toEqual({ url, key: 'newsecret' })
  discover.mockResolvedValue([{ ...definition, description: 'New description' }])
  await catalog.checkDrift()
  const changed = (await catalog.servers())[0]!
  expect(changed.status).toBe('quarantined')
  expect(await catalog.visible(tools)).toEqual([])
  expect(await catalog.manifest(hash)).toEqual(tools)
  await catalog.command({ op: 'server.status', id, paused: false })
  await expect(catalog.resolve(tool)).rejects.toThrow('inactive_tool')
  expect(await catalog.visible(changed.tools)).toEqual(changed.tools)
  expect(changed.tools[0]!.alias).toBe(tool.alias)
  discover.mockRejectedValue(Error('offline'))
  await catalog.checkDrift()
  await expect(catalog.command({ op: 'server.status', id, paused: false })).rejects.toThrow(
    'refresh_required',
  )
})

it('does not overwrite an owner pause when discovery finishes late', async () => {
  discover.mockResolvedValue([definition])
  const catalog = fixture()
  await catalog.command({ op: 'server.inspect', url, name: 'Docs' })
  const { id } = (await catalog.servers())[0]!
  await catalog.command({ op: 'server.status', id, paused: false })
  let notify!: () => void
  const started = new Promise<void>((resolve) => {
    notify = resolve
  })
  let finish!: (tools: (typeof definition)[]) => void
  const remote = new Promise<(typeof definition)[]>((resolve) => {
    finish = resolve
  })
  discover.mockImplementationOnce(() => {
    notify()
    return remote
  })
  const probe = catalog.checkDrift()
  await started
  await catalog.command({ op: 'server.status', id, paused: true })
  finish([definition])
  await probe
  expect((await catalog.servers())[0]!.status).toBe('paused')
})

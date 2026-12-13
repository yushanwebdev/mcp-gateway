import type {
  CatalogPort,
  GatewayEnv,
  Server,
  ServerCommand,
  Tool,
} from '../../../packages/contracts/src'
import { discover, validateEndpoint } from '../../../packages/connectors/src'
import { Vault } from './vault'

interface Row extends Pick<Server, 'id' | 'name' | 'url' | 'status' | 'failures'> {
  retry_at: number | null
  credential: string | null
  revision: number
  inventory: string
}

const utf8 = new TextEncoder()
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  )
}
async function digest(value: unknown) {
  const bytes = await crypto.subtle.digest('SHA-256', utf8.encode(canonical(value)))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}
const revision = (url: string, tool: Tool) => digest({ url, ...tool, ref: '' })
const toolsOf = (row: Row): Tool[] => JSON.parse(row.inventory)
const validHash = /^[0-9a-f]{64}$/

export class Catalog implements Omit<CatalogPort, 'overview'> {
  private readonly db: D1Database
  private readonly vault: Vault
  private readonly origins: string[]
  constructor(env: GatewayEnv) {
    this.db = env.GATEWAY_DB
    this.vault = new Vault(env.KEYRING, env.GATEWAY_URL)
    this.origins = env.ALLOWED_ORIGINS.split(',')
      .map((o) => o.trim())
      .filter(Boolean)
  }

  async servers(): Promise<Server[]> {
    const rows = await this.db.prepare('SELECT * FROM server ORDER BY name,id').all<Row>()
    return rows.results.map((row) => ({
      id: row.id,
      name: row.name,
      url: row.url,
      status: row.status,
      failures: row.failures,
      retryAt: row.retry_at,
      hasKey: !!row.credential,
      tools: toolsOf(row),
    }))
  }

  private async row(id: string) {
    const row = await this.db.prepare('SELECT * FROM server WHERE id=?').bind(id).first<Row>()
    if (!row) throw Error('unknown_server')
    return row
  }

  private async inspect(id: string, url: string, key?: string) {
    const remote = await discover(url, this.origins, key)
    const tools: Tool[] = []
    const names = new Set<string>()
    for (const { name, description, inputSchema } of remote) {
      const normalized = name.normalize('NFC')
      if (normalized !== name || names.has(name)) throw Error('ambiguous_name')
      names.add(name)
      const slug = normalized.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 39)
      const suffix = (await digest([id, name])).slice(0, 16)
      const tool = {
        serverId: id,
        name,
        description,
        inputSchema,
        alias: 'mcp_' + slug + '_' + suffix,
        ref: '',
      }
      tool.ref = await revision(url, tool)
      tools.push(tool)
    }
    const inventory = canonical(tools.sort((a, b) => a.ref.localeCompare(b.ref)))
    if (utf8.encode(inventory).length > 1_000_000) throw Error('inventory_too_large')
    return inventory
  }

  private async refresh(row: Row, replacement?: string) {
    let inventory: string
    let credential: string | null
    try {
      const url = validateEndpoint(row.url, this.origins)
      credential =
        replacement === undefined
          ? row.credential
          : replacement
            ? await this.vault.seal(row.id, url, replacement)
            : null
      const key = credential ? await this.vault.open(row.id, url, credential) : undefined
      inventory = await this.inspect(row.id, url, key)
    } catch {
      // Never approve an incomplete inventory. A failed rotation keeps the old binding.
      if (replacement === undefined) {
        await this.db
          .prepare(`UPDATE server SET status='quarantined', inventory='[]',
          revision=revision+1, checked=? WHERE id=? AND revision=?`)
          .bind(Date.now(), row.id, row.revision)
          .run()
      }
      throw Error('inspection_failed')
    }
    const status = row.inventory === inventory ? row.status : 'quarantined'
    const result = await this.db
      .prepare(`UPDATE server SET inventory=?,credential=?,status=?,
      checked=?,revision=revision+1 WHERE id=? AND revision=?`)
      .bind(inventory, credential, status, Date.now(), row.id, row.revision)
      .run()
    if (!result.meta.changes) throw Error('catalog_conflict')
  }

  async command(cmd: ServerCommand): Promise<void> {
    if (cmd.op === 'server.inspect') {
      const id = crypto.randomUUID()
      const url = validateEndpoint(cmd.url, this.origins)
      const credential = cmd.key ? await this.vault.seal(id, url, cmd.key) : null
      const inventory = await this.inspect(id, url, cmd.key || undefined)
      const result = await this.db
        .prepare(`INSERT INTO server(id,name,url,status,inventory,credential,checked)
        VALUES(?,?,?,'paused',?,?,?) ON CONFLICT(url) DO NOTHING`)
        .bind(id, cmd.name, url, inventory, credential, Date.now())
        .run()
      if (!result.meta.changes) throw Error('duplicate_server')
      return
    }
    const row = await this.row(cmd.id)
    switch (cmd.op) {
      case 'server.refresh':
        return this.refresh(row)
      case 'server.rotate':
        return this.refresh(row, cmd.key)
      case 'server.status': {
        if (!cmd.paused) {
          validateEndpoint(row.url, this.origins)
          if (!toolsOf(row).length) throw Error('refresh_required')
        }
        const result = await this.db
          .prepare('UPDATE server SET status=?,revision=revision+1 WHERE id=? AND revision=?')
          .bind(cmd.paused ? 'paused' : 'active', row.id, row.revision)
          .run()
        if (!result.meta.changes) throw Error('catalog_conflict')
        return
      }
      default:
        throw Error('invalid_command')
    }
  }

  async checkDrift() {
    const rows = await this.db
      .prepare("SELECT * FROM server WHERE status='active' ORDER BY checked,id LIMIT 3")
      .all<Row>()
    for (const row of rows.results) {
      try {
        await this.refresh(row)
      } catch {
        /* isolate failed probes */
      }
    }
  }

  private async current(refs: string[]) {
    const rows = await this.db
      .prepare(`SELECT * FROM server WHERE status='active' AND EXISTS
      (SELECT 1 FROM json_each(inventory) WHERE json_extract(value,'$.ref') IN (SELECT value FROM json_each(?)))`)
      .bind(JSON.stringify(refs))
      .all<Row>()
    const map = new Map<string, Tool>()
    for (const row of rows.results) {
      try {
        validateEndpoint(row.url, this.origins)
      } catch {
        continue
      }
      for (const tool of toolsOf(row)) {
        if (
          refs.includes(tool.ref) &&
          tool.serverId === row.id &&
          (await revision(row.url, tool)) === tool.ref
        )
          map.set(tool.ref, tool)
      }
    }
    return map
  }

  async visible(tools: Tool[]) {
    const current = await this.current(tools.map((t) => t.ref))
    return tools.filter((t) => current.has(t.ref) && canonical(current.get(t.ref)) === canonical(t))
  }

  async stage(refs: string[]): Promise<string> {
    if (
      !refs.length ||
      refs.length > 20 ||
      new Set(refs).size !== refs.length ||
      refs.some((ref) => !validHash.test(ref))
    )
      throw Error('invalid_refs')
    const current = await this.current(refs)
    if (current.size !== refs.length) throw Error('inactive_tool')
    const tools = refs.map((ref) => current.get(ref)!)
    if (new Set(tools.map((t) => t.alias)).size !== tools.length) throw Error('alias_collision')
    const body = canonical(tools)
    if (utf8.encode(body).length > 1_000_000) throw Error('manifest_too_large')
    const hash = await digest(tools)
    await this.db
      .prepare('INSERT INTO manifest(hash,tools) VALUES(?,?) ON CONFLICT(hash) DO NOTHING')
      .bind(hash, body)
      .run()
    await this.manifest(hash)
    return hash
  }

  async manifest(hash: string): Promise<Tool[]> {
    if (!validHash.test(hash)) throw Error('invalid_manifest')
    const row = await this.db
      .prepare('SELECT tools FROM manifest WHERE hash=?')
      .bind(hash)
      .first<{ tools: string }>()
    if (!row) throw Error('missing_manifest')
    const tools: Tool[] = JSON.parse(row.tools)
    if ((await digest(tools)) !== hash) throw Error('invalid_manifest')
    return tools
  }

  async resolve(tool: Tool): Promise<{ url: string; key?: string }> {
    const row = await this.row(tool.serverId)
    const url = validateEndpoint(row.url, this.origins)
    if (
      row.status !== 'active' ||
      !toolsOf(row).some((t) => canonical(t) === canonical(tool)) ||
      (await revision(url, tool)) !== tool.ref
    )
      throw Error('inactive_tool')
    return {
      url,
      key: row.credential ? await this.vault.open(row.id, url, row.credential) : undefined,
    }
  }
}

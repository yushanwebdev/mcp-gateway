import { useState } from 'react'
import { Check, KeyRound, Pause, Play, Plus, RefreshCw, Server as ServerIcon } from 'lucide-react'
import type { Profile, Server, Snapshot } from '../../../packages/contracts/src'
import { date, Dialog, Empty, Status, ToolInfo, type Execute, type View } from './shared'

function Inspect({ execute }: { execute: Execute }) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        const fields = new FormData(e.currentTarget)
        const key = String(fields.get('key'))
        execute({
          op: 'server.inspect',
          name: String(fields.get('name')).trim(),
          url: String(fields.get('url')).trim(),
          key: key || undefined,
        })
      }}
    >
      <label>
        Server name
        <input required name="name" maxLength={64} autoComplete="off" />
      </label>
      <label>
        MCP endpoint
        <input
          type="url"
          required
          name="url"
          maxLength={2048}
          placeholder="https://docs.mcp.cloudflare.com/mcp"
          defaultValue="https://docs.mcp.cloudflare.com/mcp"
        />
      </label>
      <label>
        Bearer token (optional)
        <input type="password" name="key" maxLength={4096} autoComplete="new-password" />
      </label>
      <p>
        Cloudflare Docs needs no token. For other approved servers, use a dedicated read-only credential.
        Inspection sends the token to the server and saves the connection paused.
      </p>
      <button className="primary">Inspect server</button>
    </form>
  )
}

function Connection({ server: s, execute }: { server: Server; execute: Execute }) {
  const [mode, setMode] = useState<'rotate' | 'enable' | null>(null)
  return (
    <section>
      <div className="line">
        <div className="row">
          <ServerIcon />
          <h2>{s.name}</h2>
          <Status value={s.status} />
        </div>
        <div className="row">
          <button onClick={() => execute({ op: 'server.refresh', id: s.id })}>
            <RefreshCw />
            Refresh tools
          </button>
          <button onClick={() => setMode('rotate')}>
            <KeyRound />
            {s.hasKey ? 'Rotate key' : 'Add key'}
          </button>
          {s.status === 'active' ? (
            <button onClick={() => execute({ op: 'server.status', id: s.id, paused: true })}>
              <Pause />
              Pause
            </button>
          ) : (
            <button className="primary" onClick={() => setMode('enable')}>
              <Play />
              Enable
            </button>
          )}
        </div>
      </div>
      <code>{s.url}</code>
      <p>
        {s.hasKey ? 'Bearer token stored' : 'No token'} · {s.failures} failures{' '}
        {s.retryAt ? ' · Retry after ' + date(s.retryAt) : ''}
      </p>
      {s.status === 'quarantined' && (
        <p className="notice">
          The inventory changed. Review the current tool descriptions and schemas before approving it.
        </p>
      )}
      <h3>Tool inventory · {s.tools.length}</h3>
      {s.tools.map((tool) => (
        <ToolInfo key={tool.ref} tool={tool} />
      ))}
      {mode && (
        <Dialog
          title={(mode === 'rotate' ? 'Update credential for ' : 'Enable ') + s.name}
          close={() => setMode(null)}
        >
          {mode === 'rotate' ? (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                execute({
                  op: 'server.rotate',
                  id: s.id,
                  key: String(new FormData(e.currentTarget).get('key')),
                })
              }}
            >
              <p>
                Use the same account and read-only permissions. Check the destination before continuing.
              </p>
              <code>{s.url}</code>
              <label>
                New bearer token
                <input
                  type="password"
                  autoComplete="new-password"
                  name="key"
                  maxLength={4096}
                  required
                />
              </label>
              <button className="primary">Save credential</button>
            </form>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                execute({ op: 'server.status', id: s.id, paused: false })
              }}
            >
              <p>
                This approves the current inventory and resumes eligible calls from existing clients.
              </p>
              <label className="row">
                <input type="checkbox" required />I reviewed the endpoint and tools.
              </label>
              <button className="primary">Enable server</button>
            </form>
          )}
        </Dialog>
      )}
    </section>
  )
}

export function Servers({ data, execute }: View) {
  const [inspect, setInspect] = useState(false)
  return (
    <>
      <section>
        <div className="line">
          <h2>Allowed origins</h2>
          <button className="primary" onClick={() => setInspect(true)}>
            <Plus />
            Inspect server
          </button>
        </div>
        {data.allowedOrigins.length ? (
          data.allowedOrigins.map((origin) => <code key={origin}>{origin}</code>)
        ) : (
          <p>Configure ALLOWED_ORIGINS on the gateway before inspecting a server.</p>
        )}
      </section>
      {data.servers.map((server) => (
        <Connection key={server.id} server={server} execute={execute} />
      ))}
      {!data.servers.length && (
        <section>
          <Empty title="No connected servers">Inspect an MCP endpoint to discover its tools.</Empty>
        </section>
      )}
      {inspect && (
        <Dialog title="Inspect server" close={() => setInspect(false)}>
          <Inspect execute={execute} />
        </Dialog>
      )}
    </>
  )
}

function Editor({ data, execute, original }: { data: Snapshot; execute: Execute; original?: Profile }) {
  const servers = data.servers.filter((s) => s.status === 'active')
  const available = servers.flatMap((s) => s.tools.map((t) => t.ref))
  const [refs, setRefs] = useState(original?.refs.filter((ref) => available.includes(ref)) ?? [])
  const [name, setName] = useState(original?.name ?? '')
  const affected = data.grants.filter(
    (g) => original && g.profileId === original.id && g.status !== 'revoked',
  )
  const missing = original?.refs.filter((ref) => !available.includes(ref)) ?? []
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        execute({
          op: 'profile.publish',
          id: original?.id ?? crypto.randomUUID(),
          name: name.trim(),
          expectedRev: original?.rev ?? 0,
          refs,
        })
      }}
    >
      <label>
        Profile name
        <input required maxLength={64} value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {missing.length > 0 && (
        <div className="notice">
          Unavailable tools will be removed from this revision. Check paused servers before publishing.
          {missing.map((ref) => (
            <code key={ref}>{ref}</code>
          ))}
        </div>
      )}
      {!available.length && <p>Enable a server with tools first.</p>}
      {servers.map((server) => (
        <div key={server.id}>
          <h3>{server.name}</h3>
          {server.tools.map((tool) => (
            <div className="tool" key={tool.ref}>
              <input
                type="checkbox"
                checked={refs.includes(tool.ref)}
                disabled={refs.length >= 20 && !refs.includes(tool.ref)}
                aria-label={tool.alias}
                onChange={(e) =>
                  setRefs(e.target.checked ? [...refs, tool.ref] : refs.filter((r) => r !== tool.ref))
                }
              />
              <ToolInfo tool={tool} />
            </div>
          ))}
        </div>
      ))}
      <p>
        {refs.length} of 20 selected · Revision {(original?.rev ?? 0) + 1}
      </p>
      {!!affected.length && (
        <details open>
          <summary>Access after publishing</summary>
          <p>
            Only tools included in both this revision and the original consent are eligible. New tools
            require fresh consent.
          </p>
          {affected.map((g) => (
            <div className="item" key={g.id}>
              <strong>{g.name}</strong> · {g.status}
              {refs
                .filter((ref) => g.refs.includes(ref))
                .map((ref) => (
                  <code key={ref}>
                    {servers.flatMap((s) => s.tools).find((t) => t.ref === ref)?.alias}
                  </code>
                ))}
              {!refs.some((ref) => g.refs.includes(ref)) && <small>No eligible tools</small>}
            </div>
          ))}
        </details>
      )}
      <label className="tool">
        <input key={JSON.stringify(refs)} type="checkbox" required />I reviewed the selected tools and
        confirmed they are read-only.
      </label>
      <button className="primary" disabled={!refs.length || !name.trim()}>
        <Check />
        Publish profile
      </button>
    </form>
  )
}

export function Profiles({ data, execute }: View) {
  const [edit, setEdit] = useState<Profile | 'new' | null>(null)
  const tools = data.servers.flatMap((s) => s.tools)
  return (
    <>
      <div className="line">
        <p>Publish a selection of read-only tools for client consent.</p>
        <button className="primary" onClick={() => setEdit('new')}>
          <Plus />
          New profile
        </button>
      </div>
      {data.profiles.map((profile) => (
        <section key={profile.id}>
          <div className="line">
            <h2>{profile.name}</h2>
            <button onClick={() => setEdit(profile)}>Edit profile</button>
          </div>
          <p>
            Revision {profile.rev} · {profile.refs.length} tools
          </p>
          {profile.refs.map((ref) => {
            const tool = tools.find((t) => t.ref === ref)
            return tool ? <ToolInfo key={ref} tool={tool} /> : <code key={ref}>Unavailable · {ref}</code>
          })}
          <details>
            <summary>Manifest hash</summary>
            <code>{profile.hash}</code>
          </details>
        </section>
      ))}
      {!data.profiles.length && (
        <section>
          <Empty title="No published profiles">
            Enable a server, then choose tools for your first profile.
          </Empty>
        </section>
      )}
      {edit && (
        <Dialog title={edit === 'new' ? 'New profile' : 'Edit profile'} close={() => setEdit(null)}>
          <Editor original={edit === 'new' ? undefined : edit} data={data} execute={execute} />
        </Dialog>
      )}
    </>
  )
}

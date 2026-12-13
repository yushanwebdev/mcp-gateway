import { useState } from 'react'
import { Fingerprint, KeyRound } from 'lucide-react'
import type { Consent, Session } from '../../../packages/contracts/src'
import { date, Empty, Status, ToolInfo, type View } from './shared'

export function Login({ session, auth }: { session: Session; auth: (secret?: string) => void }) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        auth(session.enrolled ? undefined : String(new FormData(e.currentTarget).get('secret')))
      }}
    >
      <div className="emblem">
        <Fingerprint />
      </div>
      <h1>{session.enrolled ? 'Owner sign-in' : 'Set up owner access'}</h1>
      <p>
        {session.enrolled
          ? 'Use your passkey to access the gateway.'
          : 'Enter the one-time bootstrap secret and register your first passkey.'}
      </p>
      {!session.enrolled && (
        <label>
          Bootstrap secret
          <input name="secret" required type="password" autoComplete="off" />
        </label>
      )}
      <button className="primary">
        <KeyRound />
        {session.enrolled ? 'Sign in with passkey' : 'Create passkey'}
      </button>
    </form>
  )
}

export function Authorize({
  consent,
  decide,
}: {
  consent: Consent
  decide: (approved: boolean, id: string, rev: number) => void
}) {
  const [id, setId] = useState('')
  const profile = consent.profiles.find((p) => p.id === id)
  return (
    <>
      <h1>Authorize client</h1>
      <p>
        Check the client name and redirect address before sharing tools. Client names are self-reported.
      </p>
      <small>Client</small>
      <code>{consent.client}</code>
      <small>Redirect address</small>
      <code>{consent.redirect}</code>
      {consent.loopback && (
        <p className="notice">
          A local app will receive the code. Only continue if you just started this connection on this
          device.
        </p>
      )}
      <p>
        {consent.offline
          ? 'The client can renew access for up to 30 days, even when you are away.'
          : 'Access expires after 15 minutes.'}{' '}
        You can revoke access in Grants.
      </p>
      {consent.profiles.length ? (
        <label>
          Access profile
          <select value={id} onChange={(e) => setId(e.target.value)}>
            <option value="">Select a profile</option>
            {consent.profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · Revision {p.rev}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p>No profiles available. Publish one in the console and restart authorization.</p>
      )}
      {profile && (
        <>
          <p>This client may call the following tools and receive their results.</p>
          {profile.tools.map((t) => (
            <ToolInfo key={t.ref} tool={t} />
          ))}
        </>
      )}
      <div className="line">
        <button onClick={() => decide(false, id, profile?.rev ?? 0)}>Deny</button>
        <button
          disabled={!profile?.tools.length}
          className="primary"
          onClick={() => decide(true, id, profile!.rev)}
        >
          Allow access
        </button>
      </div>
    </>
  )
}

export function Grants({ data, execute }: View) {
  const tools = data.servers.flatMap((s) => s.tools)
  return (
    <>
      {data.grants.length === 0 && (
        <section>
          <Empty title="No client grants">
            Connect your client to the MCP URL and approve a profile when prompted.
          </Empty>
        </section>
      )}
      {data.grants.map((g) => {
        const profile = data.profiles.find((p) => p.id === g.profileId)
        const recent = data.events.find((e) => e.grant === g.id)
        const enabled = data.servers
          .filter((s) => s.status === 'active')
          .flatMap((s) => s.tools)
          .filter((t) => g.refs.includes(t.ref) && profile?.refs.includes(t.ref))
        return (
          <section key={g.id}>
            <div className="line">
              <div className="row">
                <h2>{g.name}</h2>
                <Status value={g.status} />
              </div>
              {g.status !== 'revoked' && (
                <div className="row">
                  <button
                    onClick={() =>
                      execute({
                        op: 'grant.status',
                        id: g.id,
                        status: g.status === 'active' ? 'paused' : 'active',
                      })
                    }
                  >
                    {g.status === 'active' ? 'Pause' : 'Resume'}
                  </button>
                  <button
                    className="danger"
                    onClick={() => {
                      if (
                        confirm('Permanently revoke this grant? The client will need new authorization.')
                      )
                        execute({ op: 'grant.status', id: g.id, status: 'revoked' })
                    }}
                  >
                    Revoke
                  </button>
                </div>
              )}
            </div>
            <p>
              {profile?.name ?? g.profileId} · Approved {date(g.created)}
            </p>
            <code>{g.id}</code>
            <p>
              Current revision {profile?.rev ?? '—'} · Last call in recent activity{' '}
              {recent ? date(recent.at) : '—'}
            </p>
            <h3>Currently permitted tools</h3>
            {data.paused || g.status !== 'active' || !enabled.length ? (
              <p>None</p>
            ) : (
              enabled.map((t) => <code key={t.ref}>{t.alias}</code>)
            )}
            <h3>Originally approved tools</h3>
            {g.refs.map((ref) => {
              const tool = tools.find((t) => t.ref === ref)
              return (
                <code key={ref}>
                  {tool?.alias ?? ref}
                  {!profile?.refs.includes(ref) ? ' · removed' : !tool ? ' · unavailable' : ''}
                </code>
              )
            })}
          </section>
        )
      })}
    </>
  )
}

export function Security({
  data,
  execute,
  register,
  stamp,
}: { stamp: number; register: () => void } & View) {
  const open = data.registrationUntil > stamp
  return (
    <>
      <section>
        <div className="line">
          <h2>Passkeys</h2>
          <button onClick={register}>
            <Fingerprint />
            Add backup passkey
          </button>
        </div>
        {data.credentials.map((c, i) => (
          <div className="item" key={c.id}>
            Passkey {i + 1} · {date(c.created)}
            <code>{c.id}</code>
          </div>
        ))}
        <h3>Account recovery</h3>
        <p>
          Enroll a second passkey on another device and test it before signing out everywhere. If all
          keys are lost, use the deployment recovery procedure to invalidate old sessions and grants
          before enrolling again.
        </p>
      </section>
      <section>
        <div className="line">
          <h2>Dynamic client registration</h2>
          <Status value={open ? 'enabled' : 'closed'} />
        </div>
        <p>
          Open registration only if your client requires it. Anyone can register a client during this
          window. Tool access still requires your approval.
        </p>
        {open ? (
          <p>Open until {date(data.registrationUntil)}. Refresh to check status.</p>
        ) : (
          <button onClick={() => execute({ op: 'registration.open' })}>
            Open registration for 10 minutes
          </button>
        )}
      </section>
    </>
  )
}

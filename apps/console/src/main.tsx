import { Component, useEffect, useEffectEvent, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import {
  Activity,
  ChartColumn,
  Copy,
  Layers,
  LayoutDashboard,
  LogOut,
  Menu,
  Network,
  Pause,
  Play,
  RefreshCw,
  Server,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react'
import type { Command, Consent, Session, Snapshot } from '../../../packages/contracts/src'
import { Authorize, Grants, Login, Security } from './access'
import { Profiles, Servers } from './catalog'
import { ActivityLog, Budget, Incidents, Metrics } from './monitor'
import { date, Dialog, number, Pending, Status, Steps } from './shared'
import './style.css'

const pages = {
  Overview: LayoutDashboard,
  Servers: Server,
  Profiles: Layers,
  Grants: Users,
  Activity,
  Usage: ChartColumn,
  Security: ShieldCheck,
}
type Page = keyof typeof pages
const consentRoute = location.pathname === '/consent'
const tx = new URLSearchParams(location.search).get('tx') ?? ''

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}
async function api<T>(path: string, body?: unknown, csrf?: string): Promise<T> {
  const res = await fetch('/api/' + path, {
    cache: 'no-store',
    redirect: 'error',
    ...(body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
          body: JSON.stringify(body),
        }),
  })
  const value = (await res.json().catch(() => null)) as (T & { error?: string }) | null
  if (!res.ok || value === null)
    throw new ApiError(
      res.status,
      typeof value?.error === 'string' ? value.error : 'Request failed (' + res.status + ')',
    )
  return value
}

function App() {
  const [session, setSession] = useState<Session>()
  const [data, setData] = useState<Snapshot>()
  const [consent, setConsent] = useState<Consent>()
  const [page, setPage] = useState<Page>('Overview')
  const [busy, setBusy] = useState(true)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [verify, setVerify] = useState(false)
  const [menu, setMenu] = useState(false)
  const [stamp, setStamp] = useState(0)
  const [stale, setStale] = useState(false)
  const post = <T,>(path: string, body: unknown) => api<T>(path, body, session?.csrf)

  async function run(job: () => Promise<void>) {
    setBusy(true)
    setError('')
    setMessage('')
    setVerify(false)
    try {
      await job()
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setData(undefined)
        setConsent(undefined)
        setSession({ authenticated: false, enrolled: true })
      }
      if (e instanceof ApiError && e.status === 403 && session?.authenticated) setVerify(true)
      setError(
        e instanceof ApiError
          ? e.message.replaceAll('_', ' ')
          : e instanceof DOMException
            ? 'Passkey or browser action cancelled or unavailable.'
            : 'Could not complete the request. Check your connection and try again.',
      )
    } finally {
      setBusy(false)
    }
  }
  async function load() {
    try {
      if (consentRoute) setConsent(await api<Consent>('consent?tx=' + encodeURIComponent(tx)))
      else setData(await api<Snapshot>('state'))
      setStamp(Date.now())
      setStale(false)
    } catch (error) {
      setStale(true)
      throw error
    }
  }
  async function init() {
    const current = await api<Session>('session')
    setSession(current)
    if (current.authenticated) await load()
  }
  const start = useEffectEvent(() => run(init))
  useEffect(() => {
    void Promise.resolve().then(() => start())
  }, [])
  useEffect(() => {
    if (message) {
      const timer = setTimeout(() => setMessage(''), 3500)
      return () => clearTimeout(timer)
    }
  }, [message])

  function auth(mode: 'login' | 'register', secret?: string, step = false) {
    void run(async () => {
      const options = { mode, secret }
      const response =
        mode === 'login'
          ? await startAuthentication({ optionsJSON: await post('session/options', options) })
          : await startRegistration({ optionsJSON: await post('session/options', options) })
      const updated = await post<Session>('session/verify', { mode, response })
      setSession(updated)
      if (step && (data || consent)) {
        setMessage('Verified. Retry your action.')
        return
      }
      await load()
    })
  }
  function execute(cmd: Command) {
    if (
      stale &&
      (cmd.op === 'profile.publish' ||
        (cmd.op === 'server.status' && !cmd.paused) ||
        (cmd.op === 'grant.status' && cmd.status === 'active') ||
        (cmd.op === 'pause' && !cmd.paused))
    ) {
      setError('Refresh before changing access.')
      return
    }
    void run(async () => {
      await post('command', cmd)
      try {
        await load()
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) throw e
        throw new ApiError(
          503,
          'Change saved. Refresh the page to see the latest state before continuing.',
        )
      }
      setMessage('Changes saved')
    })
  }
  const brand = (
    <div className="brand">
      <Network />
      MCP Gateway
    </div>
  )
  const navigate = (next: Page) => {
    setPage(next)
    setMenu(false)
    window.scrollTo(0, 0)
  }
  const view = data && { data, execute }
  const shell = session?.authenticated && view && data && !consentRoute
  return (
    <>
      <Pending value={busy}>
        <div inert={busy}>
          {shell ? (
            <div className="shell">
              <aside className={menu ? 'shown' : ''}>
                <div className="line">
                  {brand}
                  <button className="mobile" aria-label="Close menu" onClick={() => setMenu(false)}>
                    <X />
                  </button>
                </div>
                <nav>
                  {Object.entries(pages).map(([name, Icon]) => (
                    <button
                      key={name}
                      aria-current={page === name ? 'page' : undefined}
                      onClick={() => navigate(name as Page)}
                    >
                      <Icon />
                      {name}
                    </button>
                  ))}
                </nav>
                <button
                  onClick={() =>
                    void run(async () => {
                      await post('session/logout', {})
                      location.reload()
                    })
                  }
                >
                  <LogOut />
                  Sign out
                </button>
              </aside>
              <main>
                <header className="line">
                  <div className="row">
                    <button className="mobile" aria-label="Menu" onClick={() => setMenu(true)}>
                      <Menu />
                    </button>
                    <h1>{page}</h1>
                    <Status value={data.paused ? 'paused' : 'enabled'} />
                  </div>
                  <div className="row">
                    <button aria-label="Refresh" onClick={() => void run(load)}>
                      <RefreshCw />
                    </button>
                    <button
                      className={data.paused ? 'primary' : 'danger'}
                      onClick={() => {
                        if (
                          confirm(
                            data.paused
                              ? 'Resume eligible calls across the gateway?'
                              : 'Pause new calls for every client?',
                          )
                        )
                          execute({ op: 'pause', paused: !data.paused })
                      }}
                    >
                      {data.paused ? (
                        <>
                          <Play />
                          Resume all
                        </>
                      ) : (
                        <>
                          <Pause />
                          Pause all
                        </>
                      )}
                    </button>
                  </div>
                </header>
                {stale && (
                  <p className="notice">
                    Refresh failed. This view may be out of date. Refresh before making changes.
                  </p>
                )}
                <div className="stack" key={stamp}>
                  {page === 'Overview' && (
                    <>
                      <section className="line endpoint">
                        <div>
                          <small>MCP endpoint</small>
                          <code>{data.gatewayUrl}</code>
                        </div>
                        <button
                          onClick={() =>
                            void run(async () => {
                              await navigator.clipboard.writeText(data.gatewayUrl)
                              setMessage('MCP URL copied')
                            })
                          }
                        >
                          <Copy />
                          Copy MCP URL
                        </button>
                      </section>
                      <Metrics data={data} />
                      <Budget writes={data.usage.writes} />
                      <Incidents data={data} stamp={stamp} inspect={() => navigate('Servers')} />
                      {(!data.profiles.length || data.credentials.length < 2) && (
                        <Steps data={data} navigate={navigate} />
                      )}
                      <ActivityLog data={data} expand={() => navigate('Activity')} />
                    </>
                  )}
                  {page === 'Servers' && <Servers {...view} />}
                  {page === 'Profiles' && <Profiles {...view} />}
                  {page === 'Grants' && <Grants {...view} />}
                  {page === 'Activity' && <ActivityLog data={data} />}
                  {page === 'Usage' && (
                    <>
                      <Metrics data={data} />
                      <Budget writes={data.usage.writes} />
                      <section>
                        <h2>Estimated gateway D1 usage</h2>
                        <p>Since midnight UTC · Refreshed {date(stamp)}</p>
                        <div className="line item">
                          Reads<strong>{number(data.usage.reads)}</strong>
                        </div>
                        <div className="line item">
                          Writes<strong>{number(data.usage.writes)}</strong>
                        </div>
                        <p>
                          The gateway estimates 16 writes per admitted call. Compare them with Cloudflare
                          metrics for all databases sharing your account. The gateway warns at 70% of
                          100,000 daily writes. At 85%, the gateway limits each server to one call at a
                          time. New calls stop at 95%.
                        </p>
                      </section>
                    </>
                  )}
                  {page === 'Security' && (
                    <Security stamp={stamp} {...view} register={() => auth('register')} />
                  )}
                </div>
                <footer>Updated {date(stamp)} · Daily totals reset at midnight UTC</footer>
              </main>
            </div>
          ) : (
            <div className="gate">
              {brand}
              <section>
                {session && !session.authenticated ? (
                  <Login
                    session={session}
                    auth={(secret) => auth(session.enrolled ? 'login' : 'register', secret)}
                  />
                ) : consent ? (
                  <Authorize
                    consent={consent}
                    decide={(approved, profileId, expectedRev) =>
                      void run(async () => {
                        const result = await post<{ redirect: string }>('consent', {
                          tx,
                          profileId,
                          expectedRev,
                          approved,
                        })
                        location.assign(result.redirect)
                      })
                    }
                  />
                ) : busy ? (
                  'Loading…'
                ) : (
                  <button onClick={() => void run(init)}>Try again</button>
                )}
              </section>
            </div>
          )}
        </div>
      </Pending>
      {busy && (
        <div className="progress" role="status">
          Working…
        </div>
      )}
      {message && (
        <div className="toast" role="status">
          {message}
        </div>
      )}
      {error && (
        <Dialog
          title={verify ? 'Verify your passkey' : 'Request unsuccessful'}
          close={() => setError('')}
        >
          <p role="alert">{error}</p>
          {verify ? (
            <>
              <p>Verify with your passkey, then retry your action.</p>
              <button className="primary" onClick={() => auth('login', undefined, true)}>
                Verify passkey
              </button>
            </>
          ) : (
            <button onClick={() => setError('')}>Dismiss</button>
          )}
        </Dialog>
      )}
    </>
  )
}

class Boundary extends Component<{ children: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <main>
        <h1>Unable to display the console</h1>
        <button onClick={() => location.reload()}>Reload</button>
      </main>
    ) : (
      this.props.children
    )
  }
}
createRoot(document.getElementById('root')!).render(
  <Boundary>
    <App />
  </Boundary>,
)

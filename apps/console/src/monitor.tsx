import { useState } from 'react'
import { Activity, ArrowRight, ChevronRight, CircleAlert, Gauge, Users } from 'lucide-react'
import type { CallEvent, Snapshot } from '../../../packages/contracts/src'
import { date, Dialog, duration, Empty, number, Status } from './shared'

export function Metrics({ data }: { data: Snapshot }) {
  const { calls, failed, active } = data.usage
  return (
    <div className="metrics">
      {(
        [
          [Activity, 'Calls today', calls],
          [CircleAlert, 'Failed today', failed],
          [Gauge, 'In flight', active],
          [Users, 'Active grants', data.grants.filter((g) => g.status === 'active').length],
        ] as const
      ).map(([Icon, label, value]) => (
        <section key={label}>
          <div className="line">
            {label}
            <Icon />
          </div>
          <b>{number(value)}</b>
        </section>
      ))}
    </div>
  )
}

const countLabel = (n: number, label: string) => number(n) + ' ' + label + (n === 1 ? '' : 's')

export function Budget({ writes }: { writes: number }) {
  const limit = 100_000
  const used = writes / limit
  if (used < 0.7) return null
  const warning =
    used >= 0.95 ? 'New calls stopped' : used >= 0.85 ? 'Concurrency reduced' : 'Daily write warning'
  return (
    <section className="notice" role="status">
      <div className="line">
        <h2>{warning}</h2>
        <strong>{Math.floor(used * 1000) / 10}% of daily D1 writes</strong>
      </div>
      Estimated gateway usage is {number(writes)} of {number(limit)} writes.
      {used >= 0.95
        ? ' Calls resume after the UTC daily reset.'
        : ' At 85%, the gateway limits each server to one call at a time. New calls stop at 95%.'}{' '}
      Other databases share this allowance. Compare estimates with your Cloudflare account metrics.
    </section>
  )
}

export function Incidents({
  data,
  stamp,
  inspect,
}: {
  data: Snapshot
  stamp: number
  inspect: () => void
}) {
  const incidents = data.servers.filter(
    (s) => s.status === 'quarantined' || (s.retryAt !== null && s.failures >= 3),
  )
  if (!incidents.length) return null
  return (
    <section className="notice">
      <div className="line">
        <h2>Servers needing attention</h2>
        <button onClick={inspect}>Review servers</button>
      </div>
      {incidents.map((server) => (
        <div key={server.id} className="incident">
          <strong>{server.name}</strong>
          {server.status === 'quarantined' && (
            <div>Quarantined · Review the changed inventory before enabling this server.</div>
          )}
          {server.retryAt !== null && server.failures >= 3 && (
            <div>
              Circuit breaker · {countLabel(server.failures, 'failure')} ·{' '}
              {server.retryAt > stamp
                ? 'Cooling down until ' + date(server.retryAt)
                : 'Cooldown ended at ' + date(server.retryAt) + '. Awaiting a successful call.'}
            </div>
          )}
        </div>
      ))}
    </section>
  )
}

export function RecentStats({ events }: { events: Pick<CallEvent, 'ms' | 'outcome'>[] }) {
  const recent = events.slice(0, 100)
  const durations = recent.flatMap((e) => (e.ms === null ? [] : [e.ms])).sort((a, b) => a - b)
  const percentile = (p: number) => duration(durations[Math.ceil(p * durations.length) - 1] ?? null)
  const outcomes = new Map<string, number>()
  for (const { outcome } of recent) outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1)
  return (
    <section>
      <div className="line">
        <h2>Call performance</h2>
        <small>Latest {countLabel(recent.length, 'call')}</small>
      </div>
      <dl className="samples">
        <div>
          <dt>p50 latency</dt>
          <dd>{percentile(0.5)}</dd>
        </div>
        <div>
          <dt>p95 latency</dt>
          <dd>{percentile(0.95)}</dd>
        </div>
        <div>
          <dt>Timed calls</dt>
          <dd>{durations.length}</dd>
        </div>
        <div>
          <dt>Unknown outcomes</dt>
          <dd>{outcomes.get('unknown') ?? 0}</dd>
        </div>
      </dl>
      <small>
        Percentiles use the nearest rank of total durations before filtering. Calls without a duration
        are excluded.
      </small>
      <h3>Outcomes</h3>
      <div className="row">
        {[...outcomes.entries()].map(([outcome, total]) => (
          <div className="row outcome" key={outcome}>
            <Status value={outcome} />
            <strong>{total}</strong>
          </div>
        ))}
      </div>
    </section>
  )
}

function Traffic({ events }: { events: CallEvent[] }) {
  const [range, setRange] = useState(24)
  const [focus, setFocus] = useState<number>()
  const end = events[0]!.at + 1
  const step = (range * 3600000) / 24
  const bins = Array.from({ length: 24 }, (_, i) => {
    const start = end - (24 - i) * step
    const calls = events.filter((e) => e.at >= start && e.at < start + step)
    return {
      start,
      total: calls.length,
      failed: calls.filter((e) => !['ok', 'started'].includes(e.outcome)).length,
    }
  })
  const max = Math.max(...bins.map((b) => b.total))
  const current = bins[focus ?? 23]!
  const label = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return (
    <section>
      <div className="line">
        <h2>Recent traffic</h2>
        <div className="row">
          {[1, 6, 24].map((h) => (
            <button key={h} aria-pressed={range === h} onClick={() => setRange(h)}>
              {h}h
            </button>
          ))}
        </div>
      </div>
      <small>
        {date(current.start)} – {label(current.start + step)} · {countLabel(current.total, 'call')} ·{' '}
        {current.failed} failed
      </small>
      <div className="chart" onMouseLeave={() => setFocus(undefined)}>
        {bins.map(({ start, total, failed }, i) => (
          <button
            key={start}
            aria-label={date(start) + ', ' + countLabel(total, 'call') + ', ' + failed + ' failed'}
            onFocus={() => setFocus(i)}
            onMouseEnter={() => setFocus(i)}
            onClick={() => setFocus(i)}
          >
            <svg viewBox="0 0 1 100" preserveAspectRatio="none" aria-hidden="true">
              <rect
                y={100 - (100 * total) / max}
                height={(100 * total) / max}
                width="1"
                fill="currentColor"
              />
              <rect
                y={100 - (100 * failed) / max}
                height={(100 * failed) / max}
                width="1"
                fill="#e79b43"
              />
            </svg>
          </button>
        ))}
      </div>
      <div className="line">
        {[0, 6, 12, 18, 24].map((i) => (
          <small key={i}>{label(end - (24 - i) * step)}</small>
        ))}
      </div>
      <small>
        Based on the latest {countLabel(events.length, 'record')}, ending at the most recent call. Amber
        indicates failures.
      </small>
    </section>
  )
}

export function ActivityLog({ data, expand }: { data: Snapshot; expand?: () => void }) {
  const [query, setQuery] = useState('')
  const [detail, setDetail] = useState<CallEvent>()
  const all = [...data.events].sort((a, b) => b.at - a.at)
  const client = (e: CallEvent) => data.grants.find((g) => g.id === e.grant)?.name ?? e.grant
  const server = (e: CallEvent) => data.servers.find((s) => s.id === e.serverId)?.name
  const rows = expand
    ? all.slice(0, 5)
    : all.filter((e) =>
        [
          e.id,
          e.alias,
          e.grant,
          client(e),
          e.serverId,
          server(e),
          e.toolRev,
          e.manifestHash,
          e.outcome,
          e.release,
        ]
          .join(' ')
          .toLowerCase()
          .includes(query.toLowerCase()),
      )
  return (
    <>
      {!expand && all.length > 0 && <RecentStats events={all} />}
      {expand && all.length > 0 && <Traffic events={all} />}
      <section>
        <div className="line">
          <h2>Recent calls</h2>
          {expand ? (
            <button onClick={expand}>
              View all <ArrowRight />
            </button>
          ) : (
            <input
              type="search"
              placeholder="Filter by server, tool, ID…"
              aria-label="Filter calls"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
        </div>
        {!rows.length ? (
          <Empty title={query ? 'No matches' : 'No calls yet'}>
            {query
              ? 'Try another tool, server, grant or outcome.'
              : 'Request details appear when a client calls a tool.'}
          </Empty>
        ) : (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>Client</th>
                  <th>Outcome</th>
                  <th>Duration</th>
                  <th>Local time</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((e) => (
                  <tr key={e.id} onClick={() => setDetail(e)}>
                    <td>
                      <button className="plain">{e.alias || e.id}</button>
                      {server(e) && <small>{server(e)}</small>}
                    </td>
                    <td>{client(e)}</td>
                    <td>
                      <Status value={e.outcome} />
                    </td>
                    <td>{duration(e.ms)}</td>
                    <td>{date(e.at)}</td>
                    <td>
                      <ChevronRight />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {detail && (
        <Dialog title="Request details" close={() => setDetail(undefined)}>
          <h3>{detail.alias}</h3>
          <Status value={detail.outcome} />
          <div className="timing">
            <div className="line">
              <b>Call duration</b>
              <b>{duration(detail.ms)}</b>
            </div>
            {(
              [
                ['Authorization', detail.authMs],
                ['Routing', detail.routeMs],
                ['Admission', detail.admissionMs],
                ['Upstream', detail.upstreamMs],
              ] as const
            ).map(([label, ms]) => (
              <div className="phase" key={label}>
                <small>{label}</small>
                {ms === null ? (
                  <span />
                ) : (
                  <progress aria-label={label} value={ms} max={Math.max(detail.ms ?? 0, ms, 1)} />
                )}
                <code>{duration(ms)}</code>
              </div>
            ))}
          </div>
          <dl className="record">
            {[
              ['Request ID', detail.id],
              ['Time', date(detail.at)],
              ['Client', client(detail)],
              ['Server', server(detail)],
              ['Policy revision', String(detail.policyRev ?? '—')],
              ['Release', detail.release],
            ].map(([name, value]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          <details>
            <summary>Grant, server and catalog identifiers</summary>
            {[
              ['Grant ID', detail.grant],
              ['Server ID', detail.serverId],
              ['Tool revision', detail.toolRev],
              ['Manifest hash', detail.manifestHash],
            ].map(([name, value]) => (
              <div className="item" key={name}>
                <small>{name}</small>
                <code>{value || '—'}</code>
              </div>
            ))}
          </details>
        </Dialog>
      )}
      {!expand && (
        <section>
          <h2>Administrative activity</h2>
          {data.audit.length ? (
            data.audit.map((a, i) => (
              <div className="item" key={i}>
                <small>{date(a.at)}</small>
                {a.action}
                <code>{a.target}</code>
              </div>
            ))
          ) : (
            <p>No changes recorded.</p>
          )}
        </section>
      )}
    </>
  )
}

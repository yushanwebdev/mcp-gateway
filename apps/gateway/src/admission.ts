import type { CallEvent, Decision, Tool } from '../../../packages/contracts/src'

const writesPerCall = 16
const dailyWriteBudget = 100_000

// Predicate and insertion execute as one SQLite write, including the last available slot.
// Once cooldown expires, allow only one request through the recovering connector.
export const reserveSQL = `INSERT INTO call_event
 (id,at,grant_ref,server_id,alias,tool_rev,policy_rev,manifest_hash,outcome,auth_ms,lease_until,release)
 SELECT ?1,?2,?3,?4,?5,?6,?7,?8,'started',?9,?2+20000,?10 FROM server s
 LEFT JOIN daily_admission d ON d.utc_day=CAST(?2 / 86400000 AS INTEGER)
 WHERE COALESCE(d.calls,0)*${writesPerCall}<${dailyWriteBudget * 0.95} AND s.id=?4 AND s.status='active' AND COALESCE(s.retry_at,0)<=?2
 AND (SELECT COUNT(*) FROM call_event WHERE grant_ref=?3 AND at>?2-60000)<30
 AND (SELECT COUNT(*) FROM call_event WHERE server_id=?4 AND lease_until>?2) <
   CASE WHEN s.failures>=3 OR COALESCE(d.calls,0)*${writesPerCall}>=${dailyWriteBudget * 0.85} THEN 1 ELSE 2 END`

export class Admission {
  constructor(private db: D1Database) {}
  async reserve(id: string, tool: Tool, d: Decision, authMs: number, release: string) {
    const r = await this.db
      .prepare(reserveSQL)
      .bind(
        id,
        Date.now(),
        d.grantId,
        tool.serverId,
        tool.alias,
        tool.ref,
        d.rev,
        d.hash,
        authMs,
        release,
      )
      .run()
    return r.meta.changes > 0
  }
  async finish(
    id: string,
    serverId: string,
    outcome: string,
    ms: number,
    upstream: number | null,
    routeMs?: number | null,
    admissionMs?: number | null,
  ) {
    const now = Date.now()
    const writes: D1PreparedStatement[] = []
    // D1 runs this batch atomically. Check the same live lease before touching
    // server health and consume it last, so retries cannot alter the breaker.
    const live = "id=? AND server_id=? AND outcome='started' AND lease_until>?"
    const guard = `WHERE id=? AND EXISTS (SELECT 1 FROM call_event WHERE ${live})`
    if (outcome === 'ok' || outcome === 'tool_error')
      writes.push(
        this.db
          .prepare(`UPDATE server SET failures=0,retry_at=NULL ${guard}`)
          .bind(serverId, id, serverId, now),
      )
    else if (
      [
        'upstream_timeout',
        'upstream_network',
        'upstream_failure',
        'upstream_rate_limit',
        'upstream_http',
      ].includes(outcome)
    )
      writes.push(
        this.db
          .prepare(`UPDATE server SET failures=failures+1,
 retry_at=CASE WHEN failures>=2 THEN ? ELSE NULL END ${guard}`)
          .bind(now + 60000, serverId, id, serverId, now),
      )
    writes.push(
      this.db
        .prepare(
          `UPDATE call_event SET outcome=?,ms=?,upstream_ms=?,route_ms=?,admission_ms=?,lease_until=0 WHERE ${live}`,
        )
        .bind(outcome, ms, upstream, routeMs ?? null, admissionMs ?? null, id, serverId, now),
    )
    await this.db.batch(writes)
  }
  async overview() {
    const now = Date.now()
    const events = (
      await this.db
        .prepare(
          `SELECT id,at,grant_ref AS "grant",alias,outcome,ms,upstream_ms AS upstreamMs,
          auth_ms AS authMs,route_ms AS routeMs,admission_ms AS admissionMs,release,
          server_id AS serverId,policy_rev AS policyRev,manifest_hash AS manifestHash,tool_rev AS toolRev
          FROM call_event ORDER BY at DESC LIMIT 100`,
        )
        .all<CallEvent>()
    ).results
    const totals = await this.db
      .prepare(
        `SELECT COUNT(*) AS calls,COALESCE(SUM(outcome NOT IN ('started','ok')),0) AS failed,(SELECT COUNT(*) FROM call_event WHERE outcome='started' AND lease_until>?) AS active FROM call_event WHERE at>=?`,
      )
      .bind(now, now - (now % 86400000))
      .first<{ calls: number; failed: number; active: number }>()
    if (!totals) throw Error('usage_unavailable')
    // Planning estimates using the per-call budget. Actual account-wide consumption is in Cloudflare.
    return {
      events,
      usage: { ...totals, reads: totals.calls * 20, writes: totals.calls * writesPerCall },
    }
  }
  async sweep() {
    const now = Date.now()
    await this.db.batch([
      this.db
        .prepare(
          "UPDATE call_event SET outcome='unknown',lease_until=0 WHERE outcome='started' AND lease_until<=?",
        )
        .bind(now),
      this.db
        .prepare(
          'DELETE FROM call_event WHERE id IN (SELECT id FROM call_event WHERE at<? ORDER BY at LIMIT 300)',
        )
        .bind(now - 14 * 86400000),
      this.db
        .prepare('DELETE FROM daily_admission WHERE utc_day < ?')
        .bind(Math.floor(now / 86400000) - 14),
    ])
  }
}

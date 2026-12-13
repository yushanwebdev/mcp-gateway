import type {
  AdminEvent,
  AuthzResult,
  Command,
  ControlEnv,
  Grant,
  Profile,
  Snapshot,
} from '../../../packages/contracts/src'
import { evaluate, isDigest, validRefs } from '../../../packages/domain/src/policy'

type Policy = Pick<Snapshot, 'profiles' | 'grants' | 'audit' | 'paused' | 'registrationUntil'>
type State = { paused: number; registrationUntil: number }
type Stored<T> = Omit<T, 'refs'> & { refs: string }

function decode(value: string): string[] {
  const refs: unknown = JSON.parse(value)
  if (!validRefs(refs)) throw new Error('unavailable')
  return refs
}

function primary(env: ControlEnv) {
  return env.IDENTITY_DB.withSession('first-primary')
}

export async function registrationOpen(env: ControlEnv): Promise<boolean> {
  const state = await primary(env).prepare('SELECT * FROM policy_state WHERE singleton=1').first<State>()
  return state?.paused === 0 && state.registrationUntil > Date.now()
}

export async function getPolicy(env: ControlEnv): Promise<Policy> {
  const db = primary(env)
  const [state, profiles, grants, audit] = await db.batch([
    db.prepare('SELECT * FROM policy_state WHERE singleton=1'),
    db.prepare(`SELECT id,name,rev,hash,refs FROM profile_revision p
      WHERE rev=(SELECT max(rev) FROM profile_revision WHERE id=p.id) ORDER BY name,id`),
    db
      .prepare(`SELECT g.id,g.name,g.profileId,g.created,g.status,p.refs FROM app_grant g
      JOIN profile_revision p ON p.id=g.profileId AND p.rev=g.approvedRev
      WHERE g.epoch=? ORDER BY g.created DESC`)
      .bind(env.RECOVERY_EPOCH),
    db.prepare('SELECT at,action,target FROM admin_event ORDER BY at DESC,id DESC LIMIT 100'),
  ])
  const settings = state?.results[0] as State | undefined
  if (!settings || !profiles || !grants || !audit) throw new Error('unavailable')
  return {
    paused: settings.paused !== 0,
    registrationUntil: settings.registrationUntil,
    profiles: (profiles.results as Stored<Profile>[]).map((p) => ({ ...p, refs: decode(p.refs) })),
    grants: (grants.results as Stored<Grant>[]).map((g) => ({ ...g, refs: decode(g.refs) })),
    audit: audit.results as AdminEvent[],
  }
}

// Input shape and owner authentication are checked at the HTTP boundary.
// invalid_command = malformed draft, conflict = stale revision or terminal grant,
// paused = registration or consent disabled, unavailable = incomplete policy or staging failure.
export async function applyCommand(env: ControlEnv, cmd: Command): Promise<void> {
  const db = primary(env)
  const now = Date.now()
  const event = (action: string, target: string) =>
    db.prepare('INSERT INTO admin_event(at,action,target) VALUES(?,?,?)').bind(now, action, target)
  switch (cmd.op) {
    case 'server.inspect':
    case 'server.rotate':
    case 'server.status':
    case 'server.refresh':
      // Remote operations cannot share an identity transaction. Record intent
      // before RPC so a lost reply cannot be reported as confirmed success.
      await event(cmd.op + '.requested', 'id' in cmd ? cmd.id : 'catalog').run()
      await env.CATALOG_ADMIN.command(cmd)
      await event(cmd.op, 'id' in cmd ? cmd.id : 'catalog').run()
      return
    case 'profile.publish': {
      const { id, name, expectedRev, refs } = cmd
      if (!validRefs(refs) || !Number.isSafeInteger(expectedRev + 1) || expectedRev < 0)
        throw new Error('invalid_command')
      const hash = await env.CATALOG_ADMIN.stage(refs)
      if (!isDigest(hash)) throw new Error('unavailable')
      const inserted = await db
        .prepare(`INSERT INTO profile_revision(id,rev,name,hash,refs,created)
        SELECT ?,?,?,?,?,? WHERE COALESCE((SELECT max(rev) FROM profile_revision WHERE id=?),0)=?
        RETURNING rev`)
        .bind(id, expectedRev + 1, name, hash, JSON.stringify(refs), Date.now(), id, expectedRev)
        .first()
      if (!inserted) throw new Error('conflict')
      return
    }
    case 'grant.status': {
      const updated = await db
        .prepare(`UPDATE app_grant SET status=?, changed=?
        WHERE id=? AND epoch=? AND status!='revoked' RETURNING id`)
        .bind(cmd.status, now, cmd.id, env.RECOVERY_EPOCH)
        .first()
      if (!updated) throw new Error('conflict')
      return
    }
    case 'pause':
      await db.batch([
        db
          .prepare(`UPDATE policy_state SET paused=?,
          registrationUntil=CASE WHEN ? THEN 0 ELSE registrationUntil END WHERE singleton=1`)
          .bind(Number(cmd.paused), Number(cmd.paused)),
        event(cmd.paused ? 'pause' : 'resume', 'gateway'),
      ])
      return
    case 'registration.open': {
      const opened = await db
        .prepare(`UPDATE policy_state SET registrationUntil=?
        WHERE singleton=1 AND paused=0 RETURNING registrationUntil`)
        .bind(now + 600_000)
        .first()
      if (!opened) throw new Error('paused')
      return
    }
    default:
      throw new Error('invalid_command')
  }
}

export async function createGrant(
  env: ControlEnv,
  clientId: string,
  name: string,
  profileId: string,
  expectedRev: number,
): Promise<Grant> {
  if (!clientId || !env.RECOVERY_EPOCH) throw new Error('invalid_command')
  const id = crypto.randomUUID()
  const created = Date.now()
  const db = primary(env)
  const result = await db
    .prepare(`INSERT INTO app_grant
      (id,clientId,name,profileId,approvedRev,epoch,created,status,changed)
    SELECT ?,?,?,?,?,?,?,'active',? FROM policy_state
    WHERE singleton=1 AND paused=0 AND (SELECT max(rev) FROM profile_revision WHERE id=?)=?
    RETURNING (SELECT refs FROM profile_revision WHERE id=? AND rev=?) AS refs`)
    .bind(
      id,
      clientId,
      name,
      profileId,
      expectedRev,
      env.RECOVERY_EPOCH,
      created,
      created,
      profileId,
      expectedRev,
      profileId,
      expectedRev,
    )
    .first<{ refs: string }>()
  if (!result) {
    const state = await db.prepare('SELECT paused FROM policy_state WHERE singleton=1').first<State>()
    throw new Error(state?.paused === 0 ? 'conflict' : 'paused')
  }
  return { id, name, profileId, created, status: 'active', refs: decode(result.refs) }
}

export async function decide(env: ControlEnv, id: string, clientId: string): Promise<AuthzResult> {
  if (!id || !clientId || !env.RECOVERY_EPOCH) return { kind: 'invalid' }
  try {
    const row = await primary(env)
      .prepare(`SELECT g.status,s.paused,a.refs AS ceiling,p.refs,p.rev,p.hash
      FROM app_grant g JOIN policy_state s ON s.singleton=1
      JOIN profile_revision a ON a.id=g.profileId AND a.rev=g.approvedRev
      JOIN profile_revision p ON p.id=g.profileId AND p.rev=(
        SELECT max(rev) FROM profile_revision WHERE id=g.profileId)
      WHERE g.id=? AND g.clientId=? AND g.epoch=?`)
      .bind(id, clientId, env.RECOVERY_EPOCH)
      .first<{
        status: Grant['status']
        paused: number
        ceiling: string
        refs: string
        rev: number
        hash: string
      }>()
    if (!row) return { kind: 'invalid' }
    return evaluate(
      { id, status: row.status, refs: decode(row.ceiling) },
      { rev: row.rev, hash: row.hash, refs: decode(row.refs) },
      row.paused !== 0,
    )
  } catch {
    return { kind: 'unavailable' }
  }
}

export async function cleanupPolicy(env: ControlEnv): Promise<void> {
  const db = primary(env)
  const cutoff = Date.now() - 30 * 86_400_000
  await db.batch([
    db
      .prepare('DELETE FROM admin_event WHERE id IN (SELECT id FROM admin_event WHERE at<? LIMIT 200)')
      .bind(cutoff),
    db
      .prepare(`DELETE FROM app_grant WHERE id IN
      (SELECT id FROM app_grant WHERE status='revoked' AND changed<? LIMIT 200)`)
      .bind(cutoff),
  ])
}

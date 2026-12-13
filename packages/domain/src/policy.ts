import type { AuthzResult, Grant, Profile } from '../../contracts/src'

export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

export function validRefs(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 20 &&
    new Set(value).size === value.length &&
    Array.from(value).every(isDigest)
  )
}

export function effectiveRefs(current: string[], approved: string[]): string[] {
  const ceiling = new Set(approved)
  return current.filter((ref) => ceiling.has(ref))
}

export function evaluate(
  grant: Pick<Grant, 'id' | 'status' | 'refs'>,
  profile: Pick<Profile, 'rev' | 'refs' | 'hash'>,
  paused: boolean,
): AuthzResult {
  if (grant.status === 'revoked') return { kind: 'invalid' }
  if (paused || grant.status !== 'active') return { kind: 'denied' }
  if (
    !isDigest(profile.hash) ||
    !Number.isSafeInteger(profile.rev) ||
    profile.rev < 1 ||
    !validRefs(profile.refs) ||
    !validRefs(grant.refs)
  )
    return { kind: 'unavailable' }

  const refs = effectiveRefs(profile.refs, grant.refs)
  if (!refs.length) return { kind: 'denied' }
  return { kind: 'permit', grantId: grant.id, rev: profile.rev, hash: profile.hash, refs }
}

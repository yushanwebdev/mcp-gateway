import { expect, test } from 'vitest'
import fc from 'fast-check'
import { evaluate, validRefs } from './policy'

const refs = fc
  .uniqueArray(fc.integer({ min: 0, max: 35 }), { minLength: 1, maxLength: 20 })
  .map((ids) => ids.map((id) => id.toString(16).padStart(64, '0')))

test('exact intersection preserves manifest order and never grants a new revision', () => {
  fc.assert(
    fc.property(refs, refs, (approved, current) => {
      const grant = { id: 'a', status: 'active' as const, refs: approved }
      const profile = { rev: 2, hash: 'a'.repeat(64), refs: current }
      const result = evaluate(grant, profile, false)
      const allowed = current.filter((ref) => approved.includes(ref))
      expect(result).toEqual(
        allowed.length
          ? { kind: 'permit', grantId: 'a', rev: 2, hash: profile.hash, refs: allowed }
          : { kind: 'denied' },
      )
      expect(evaluate(grant, profile, true).kind).toBe('denied')
      expect(evaluate({ ...grant, status: 'revoked' }, profile, false).kind).toBe('invalid')
    }),
  )
})

test('rejects malformed or ambiguous manifests', () => {
  const ref = 'a'.repeat(64)
  for (const value of [
    null,
    [],
    ['bad'],
    [ref, ref],
    Array(2),
    Array.from({ length: 21 }, (_, i) => String(i).padStart(64, '0')),
  ])
    expect(validRefs(value)).toBe(false)
})

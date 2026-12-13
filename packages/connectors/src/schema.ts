import type { Schema } from '../../contracts/src'

export function record(value: unknown): value is Schema {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || prototype === Object.prototype
}
const safeName = (name: string) =>
  /^[a-zA-Z0-9_.-]{1,128}$/.test(name) && !['constructor', 'prototype', '__proto__'].includes(name)
const limits: Record<string, string[]> = {
  object: ['properties', 'required', 'additionalProperties'],
  array: ['items', 'minItems', 'maxItems'],
  string: ['minLength', 'maxLength', 'enum'],
  number: ['minimum', 'maximum', 'enum'],
  integer: ['minimum', 'maximum', 'enum'],
  boolean: [],
  null: [],
}
function scalar(type: string, value: unknown) {
  if (type === 'integer') return Number.isSafeInteger(value)
  if (type === 'number') return Number.isFinite(value)
  if (type === 'null') return value === null
  return typeof value === type
}

export function supported(schema: unknown): schema is Schema {
  let nodes = 0
  function visit(s: unknown, depth: number): boolean {
    if (
      ++nodes > 128 ||
      depth > 6 ||
      !record(s) ||
      typeof s.type !== 'string' ||
      !Object.hasOwn(limits, s.type)
    )
      return false
    const keys = limits[s.type]!
    for (const [key, value] of Object.entries(s)) {
      if (key === 'type') continue
      if (key === '$schema' && depth === 0 && value === 'https://json-schema.org/draft/2020-12/schema')
        continue
      if (key === 'description' || key === 'title') {
        if (typeof value !== 'string' || value.length > 1024) return false
        continue
      }
      if (!keys.includes(key)) return false
      if (key === 'enum') {
        const type = s.type
        if (
          !Array.isArray(value) ||
          !value.length ||
          value.length > 64 ||
          !value.every((v: unknown) => scalar(type, v))
        )
          return false
      } else if (key === 'additionalProperties') {
        if (value !== false) return false
      } else if (key === 'minimum' || key === 'maximum') {
        if (!Number.isFinite(value)) return false
      } else if (
        !['items', 'properties', 'required'].includes(key) &&
        (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      )
        return false
    }
    if (s.type === 'array') return visit(s.items, depth + 1)
    if (s.type !== 'object') return true
    const props = s.properties === undefined ? {} : s.properties
    return (
      record(props) &&
      Object.entries(props).every(([k, v]) => safeName(k) && visit(v, depth + 1)) &&
      (s.required === undefined ||
        (Array.isArray(s.required) &&
          s.required.every((k: unknown) => typeof k === 'string' && Object.hasOwn(props, k))))
    )
  }
  return record(schema) && schema.type === 'object' && visit(schema, 0)
}

export function validateArgs(schema: Schema, args: unknown): boolean {
  if (!supported(schema)) return false
  let nodes = 0
  function check(s: Schema, value: unknown): boolean {
    if (++nodes > 2048) return false
    if (s.type === 'object') {
      if (!record(value)) return false
      const props = (s.properties ?? {}) as Schema
      return (
        ((s.required ?? []) as string[]).every((k) => Object.hasOwn(value, k)) &&
        Object.entries(value).every(([k, v]) => Object.hasOwn(props, k) && check(props[k] as Schema, v))
      )
    }
    if (s.type === 'array')
      return (
        Array.isArray(value) &&
        value.length <= 512 &&
        value.length >= Number(s.minItems ?? 0) &&
        value.length <= Number(s.maxItems ?? 512) &&
        value.every((v: unknown) => check(s.items as Schema, v))
      )
    if (!scalar(s.type as string, value) || (Array.isArray(s.enum) && !s.enum.includes(value)))
      return false
    if (typeof value === 'number')
      return value >= Number(s.minimum ?? -Infinity) && value <= Number(s.maximum ?? Infinity)
    if (typeof value === 'string') {
      if (value.length > 32768) return false
      const length = [...value].length
      return length >= Number(s.minLength ?? 0) && length <= Number(s.maxLength ?? 32768)
    }
    return true
  }
  return check(schema, args) && new TextEncoder().encode(JSON.stringify(args)).length <= 32768
}

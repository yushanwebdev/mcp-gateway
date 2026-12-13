// Shared wire DTOs. Times in Unix milliseconds. No credentials in read models.
export type Schema = Record<string, unknown>
export interface Tool {
  ref: string
  alias: string
  name: string
  description: string
  inputSchema: Schema
  serverId: string
}
export interface Server {
  id: string
  name: string
  url: string
  status: 'active' | 'paused' | 'quarantined'
  hasKey: boolean
  failures: number
  retryAt: number | null
  tools: Tool[]
}
export interface Profile {
  id: string
  name: string
  rev: number
  hash: string
  refs: string[]
}
export interface Grant {
  id: string
  name: string
  profileId: string
  refs: string[]
  created: number
  status: 'active' | 'revoked' | 'paused'
}
export interface CallEvent {
  serverId: string
  toolRev: string
  policyRev: number
  manifestHash: string
  routeMs: number | null
  admissionMs: number | null
  id: string
  at: number
  grant: string
  alias: string
  outcome: string
  ms: number | null
  upstreamMs: number | null
  authMs: number | null
  release: string
}
export interface AdminEvent {
  at: number
  action: string
  target: string
}
export interface CredentialInfo {
  id: string
  created: number
}
export interface Snapshot {
  servers: Server[]
  profiles: Profile[]
  grants: Grant[]
  events: CallEvent[]
  audit: AdminEvent[]
  credentials: CredentialInfo[]
  paused: boolean
  gatewayUrl: string
  allowedOrigins: string[]
  usage: { calls: number; failed: number; active: number; reads: number; writes: number }
  registrationUntil: number
}
export type Command =
  | { op: 'server.inspect'; url: string; name: string; key?: string }
  | { op: 'server.status'; id: string; paused: boolean }
  | { op: 'server.rotate'; id: string; key: string }
  | { op: 'server.refresh'; id: string }
  | { op: 'profile.publish'; id: string; name: string; expectedRev: number; refs: string[] }
  | { op: 'grant.status'; id: string; status: 'paused' | 'active' | 'revoked' }
  | { op: 'pause'; paused: boolean }
  | { op: 'registration.open' }
export interface Session {
  authenticated: boolean
  enrolled: boolean
  csrf?: string
  fresh?: boolean
}
export interface Consent {
  loopback: boolean
  offline: boolean
  client: string
  redirect: string
  profiles: Array<Profile & { tools: Tool[] }>
}
export interface Decision {
  kind: 'permit'
  grantId: string
  hash: string
  refs: string[]
  rev: number
}
export type AuthzResult = Decision | { kind: 'invalid' | 'unavailable' | 'denied' }
export interface AuthzPort {
  authorizeV1(token: string, resource: string, id: string): Promise<AuthzResult>
}
export type ServerCommand = Extract<Command, { op: `server.${string}` }>
export interface CatalogPort {
  overview(): Promise<Pick<Snapshot, 'servers' | 'events' | 'usage' | 'allowedOrigins'>>
  command(cmd: ServerCommand): Promise<void>
  stage(refs: string[]): Promise<string>
  manifest(hash: string): Promise<Tool[]>
}
export interface GatewayEnv {
  INBOUND: RateLimit
  GATEWAY_DB: D1Database
  AUTHZ: AuthzPort
  KEYRING: string
  GATEWAY_URL: string
  CONTROL_URL: string
  ALLOWED_ORIGINS: string
  RELEASE: string
}
export interface ControlEnv {
  INBOUND: RateLimit
  IDENTITY_DB: D1Database
  CATALOG_ADMIN: CatalogPort
  OAUTH_KV: KVNamespace
  ASSETS: Fetcher
  CONTROL_URL: string
  GATEWAY_URL: string
  RECOVERY_EPOCH: string
  BOOTSTRAP_SECRET?: string
}

# Architecture and security decisions

## Why two Workers

The gateway accepts untrusted MCP requests and holds upstream credentials. Control owns passkeys, client grants, and OAuth records. Separate database bindings limit the damage of a bug in one Worker. Control can request catalog mutations and the gateway can ask for a decision only through named service bindings. A compromised control plane can change permissions. A compromised gateway can misuse its upstream credentials. Both deployment identities are sensitive.

| Location            | Responsibility                                                                             | Key dependencies                                    |
| ------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| apps/control        | HTTP authorization server, owner sessions, consent, profile revisions and admin API        | Workers OAuth Provider, SimpleWebAuthn, D1, KV, Zod |
| apps/gateway        | Streamable HTTP, transport negotiation, routing, admission, AES-GCM vault, outcome logging | Agents SDK, MCP server SDK, D1, Web Crypto          |
| apps/console        | Same-origin owner console and authorization screen                                         | React, Vite, SimpleWebAuthn browser                 |
| packages/domain     | Pure permission intersection and policy validation                                         | Type-only contracts                                 |
| packages/contracts  | Private RPC ports and typed read models                                                    | TypeScript                                          |
| packages/connectors | Pinned outbound endpoint, protocol negotiation, schema and response validation             | Fetch and AbortSignal                               |
| infra/migrations    | Separate SQLite histories for the two Workers                                              | Wrangler D1 migrations                              |

One private pnpm workspace centralizes dependency versions. TypeScript checks across projects. Oxlint denies cycles and restricted imports. Architecture tests inspect parsed imports and both rendered deployment configurations.

## Request lifecycle

```mermaid
sequenceDiagram
  participant C as MCP client
  participant G as Gateway
  participant A as Control
  participant I as KV and identity D1
  participant D as Gateway D1
  participant S as Docs
  C->>G: tools/call with resource-bound bearer
  G->>A: authorizeV1(token, resource, request ID)
  A->>I: Verify token and read current policy from primary
  I-->>A: Grant ceiling, live revision, pause state
  A-->>G: Decision and allowed tool revisions
  alt Denied, invalid or unavailable
    G-->>C: 403, 401 or 503
  else Permitted
    G->>D: Verify manifest and active inventory
    G->>D: Reserve request ID with expiring lease
    G->>D: Recheck server and read sealed credential
    G->>S: Negotiate then invoke one tool
    S-->>G: Bounded JSON or SSE result
    G->>D: Finalize outcome and health in one batch
    G-->>C: JSON-RPC response with client ID
  end
```

The caller's JSON-RPC ID only correlates its response. The gateway generates its own support ID. Outbound exchanges have independent IDs. No client bearer, cookie or internal grant ID goes to the provider. Tool errors can arrive inside an HTTP 200 response. The admin UI uses JSON over same-origin HTTP. Private Worker RPC does not expose public authorization methods.

## Identity and catalog consistency

- The owner registers using a single-use random setup secret and a user-verified passkey. Challenges are single use and expire after three minutes. Sessions use hashed random identifiers, secure HttpOnly host cookies, origin and CSRF checks, a 30-minute idle timeout and an eight-hour maximum. Admin writes and approval require verification within five minutes.
- The issuer requires S256 PKCE, an exact gateway resource, validated redirect addresses, explicit browser consent and a five-minute browser-bound transaction. The pilot disables arbitrary client metadata URL fetching. Dynamic registration is closed until the owner opens a ten-minute window. Registration alone confers no access. Access lasts 15 minutes. The offline scope can issue refresh credentials with a fixed 30-day lifetime.
- Each approval creates an independent application grant. An OAuth token must match that grant, its client, the active recovery epoch and the gateway audience. D1 intersects the original profile revision with the latest revision on every access. Added tools require fresh consent. Removing a tool takes effect at the next check. Re-adding the identical revision can restore an original approval. Revoke the grant for permanent removal.
- An admin publishes a content-addressed manifest before committing a new profile revision by conditional insert. Stale edits fail. An interrupted publish can leave an unused manifest. Old manifests are retained. Revocation commits locally before deferred OAuth cleanup. A call already authorized can finish. KV propagation can delay token availability, but stale KV data cannot reopen a revoked local grant.
- Aliases contain a server-derived suffix. A revision hash covers the endpoint, server identity, tool name, description, alias and schema. The 15-minute discovery job quarantines changed or incomplete inventory. Identical metadata cannot prove unchanged upstream behavior. Use trusted read-only providers and narrowly scoped credentials. Review actual permissions before expanding the allowlist.
- The pilot pins HTTPS and the exact Cloudflare Docs path, checks the target on every use, disables redirects, enables strictly public fetches and caps outbound results at 128 KiB. A shared 12-second deadline covers negotiation and invocation. Local JSON-RPC input is capped at 32 KiB and control POSTs at 64 KiB. Only supported schema subsets and text content are accepted. Returned text is untrusted data and may contain misleading instructions.
- Optional upstream bearer credentials use AES-256-GCM with a random 96-bit nonce. Associated data binds the gateway origin, server ID, endpoint, key ID and ciphertext version. The keyring stays in a gateway Worker secret. Rotation verifies a replacement before updating the current ciphertext. Preserve old keys for recovery. The public pilot needs no upstream token.

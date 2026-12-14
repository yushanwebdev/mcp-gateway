# Personal MCP Gateway

One Streamable HTTP endpoint for independently authorized MCP clients. The pilot exposes reviewed Cloudflare documentation tools. New endpoints require an allowlist change. The gateway does not transfer chats, share client sessions, run local stdio servers or buy access to third-party products.

```mermaid
flowchart LR
  Clients["Codex / Claude / other MCP clients"] -->|HTTPS · /mcp| Gateway
  Owner["Owner + passkeys"] -->|Browser| Control
  Clients -->|PKCE and consent| Control
  subgraph Workers
    Control["Control + React console"]
    Gateway["Gateway"]
    Gateway -->|private Authz RPC| Control
    Control -->|private CatalogAdmin RPC| Gateway
  end
  Control --> Identity[("Identity D1")]
  Control --> Tokens[("OAuth KV")]
  Gateway --> Routes[("Catalog and activity D1")]
  Gateway -->|approved reads| Docs["Cloudflare Docs"]
```

## Local start

Use Node 24 and pnpm 11.25.0 on Linux or macOS. The local runner builds both Workers, applies pending migrations, and serves the prebuilt console.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm dev
```

1. Open [the local console](http://localhost:8787/admin) on the machine running the process. Use localhost exactly for WebAuthn. Read the generated bootstrap value privately from `.local/bootstrap`. Enroll a passkey and add another on a separate device under **Security**. Local state and keys under `.local` are private to this checkout.
2. Choose **Servers → Inspect server**. Name the prefilled endpoint Cloudflare Docs, leave the token blank, inspect the inventory and enable the reviewed connection.
3. Under **Profiles**, publish a read-only profile containing only `search_cloudflare_documentation`. The public alias includes a stable server suffix.
4. Under **Security**, open registration for ten minutes immediately before adding a client. Use the MCP URL on Overview. Verify the callback address, approve the profile, and try a documentation lookup. Confirm the result in **Activity**. Revoke that client under **Grants** and check that its next request fails.

For a deterministic demonstration, use `LOCAL_FIXTURE=1 pnpm dev`. It creates fresh, ephemeral storage and serves a synthetic docs result. Keep the local service on loopback. Cloud-hosted clients need a public HTTPS deployment.

## Verification

```sh
pnpm exec oxfmt --check .
pnpm check
pnpm exec playwright install chromium
pnpm e2e
LIVE_DOCS=1 pnpm e2e
pnpm audit --prod
pnpm release staging --dry-run
pnpm release production --dry-run
```

Stop any process using ports 8787 and 8788 before Playwright. The default browser run uses an isolated local provider. The opt-in live run uses an anonymous, endpoint-restricted Node fetch adapter for the public query “How do Workers bindings work?” Both run the actual Worker bundles, local D1 and KV, private RPC, WebAuthn with Chromium's virtual authenticator, OAuth code exchange and refresh, SDK discovery, JSON-RPC, audit checks, pause and revocation. Production network routing, real client accounts and remote persistence require separate staging evidence.

## Operating guide

- [Deployment and recovery](docs/deployment.md) covers release gates, account access, first enrollment, and rollback.
- [Architecture and security](docs/architecture.md) explains the trust boundaries and request lifecycle.
- [Client onboarding and operations](docs/operations.md) covers the pilot, observability, retention, and failure handling.
- [Maintenance instructions](AGENTS.md) define how to extend and verify the system.

GitHub Actions verifies pull requests and pushes to `main` without deployment secrets. After [one-time staging setup](docs/deployment.md#automatic-staging-from-main), successful pushes to `main` also deploy and smoke-test the staging pair in a separate job. Keep paid Actions usage blocked on the account and use the local commands when included minutes run out. Production releases remain manual through the release CLI. No domain purchase, paid log sink, or third-party monitoring service is required.

# Release to Workers Free

Run from the repository root with Node 24, the pinned pnpm version and a clean, reviewed commit. The release command uses Cloudflare Workers Custom Domains on the active `yushanweb.dev` zone. Each stage has its own two Workers, two D1 databases, OAuth KV namespace, passkeys, recovery epoch and vault key. Use independent secrets and no real upstream credentials in staging.

| Resource                                      | Name for stage `staging` or `production` |
| --------------------------------------------- | ---------------------------------------- |
| Owner console, OAuth issuer, Authz entrypoint | `mcp-control-<stage>`                    |
| MCP endpoint, CatalogAdmin entrypoint         | `mcp-gateway-<stage>`                    |
| Identity D1                                   | `mcp-identity-<stage>`                   |
| Catalog and call history D1                   | `mcp-gateway-<stage>`                    |
| OAuth KV                                      | `mcp-oauth-<stage>`                      |

| Environment | Console and OAuth issuer                  | MCP resource                            |
| ----------- | ----------------------------------------- | --------------------------------------- |
| Staging     | `https://mcp-admin-staging.yushanweb.dev` | `https://mcp-staging.yushanweb.dev/mcp` |
| Production  | `https://mcp-admin.yushanweb.dev`         | `https://mcp.yushanweb.dev/mcp`         |

### Migrating an existing environment

The [hostname map](../scripts/domains.ts) drives both Wrangler and public checks. Routine releases refuse to change existing origins. Migrate staging first and verify owner access and the [pilot checks](operations.md#release-evidence) before changing production.

1. Suspend automatic deployments, record both Worker versions, bindings and recovery points, and check for DNS or route conflicts. Attach each custom domain to its matching Worker and verify TLS. Keep preview routing disabled.
2. Check the gateway D1 `server` table for non-null credentials. The vault authenticates the gateway origin. Stop and arrange credential migration if any exist. Freeze admin changes and client traffic during the switch.
3. Follow [owner recovery](operations.md#owner-recovery) for the new hostname. Install a fresh one-time `BOOTSTRAP_SECRET` as an encrypted control Worker secret. Update both URL variables on both Workers to the matching HTTPS origins above (omit `/mcp`). Change the control `RECOVERY_EPOCH` to a fresh UUID with the new origins. Preserve all storage, keyring and RPC bindings. Old passkeys, sessions and grants cannot be used for this new origin.
4. Enroll new passkeys on the new admin hostname, remove the bootstrap secret and test a fresh sign-in. Run `node scripts/smoke.ts staging` or `node scripts/smoke.ts production` for the environment being migrated. Verify the custom domains and disable both workers.dev endpoints. Reauthorize clients with the new MCP URL. If interrupted, keep traffic paused and inspect the pair before resuming. Never restore an older epoch.
5. The **Check custom domains** workflow also runs the public checks on demand from GitHub Actions once on the default branch. For checks before merge, apply `smoke-staging` or `smoke-production` to an in-repository PR. The separate `tls-production` label verifies the HTTPS connection before the production switch. HTTP 403 is expected while the old origin policy is active. Only the full smoke check verifies the application. These checks need no deployment credentials. They verify the challenge, resource, issuer, OAuth endpoints, owner enrollment and anonymous admin denial. The owner must separately verify passkey login and consent.

## Rehearse without account access

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm release staging --dry-run
pnpm release production --dry-run
```

The build must populate `apps/console/dist`. Both dry runs bundle real entrypoints using temporary configurations derived from the two JSON-formatted `wrangler.jsonc` files, placeholder storage IDs and the actual custom hostnames. Dry runs check bundling, not remote permissions, runtime CPU usage or client support.

## Prepare a protected job

1. Confirm the zone is active and each hostname is free or already attached to the intended Worker. Check account billing, the [Workers Free limits](https://developers.cloudflare.com/workers/platform/limits/), D1 and KV usage, remaining cron capacity for **four** schedules across both stages, logs and daily traffic headroom. Stop if paid features or a plan change are required. The confirmation flag records the operator's check. The script cannot enforce a billing cap on a paid account.
2. Use a short-lived API token restricted to the intended account with Workers Scripts Edit, Workers KV Storage Edit and D1 Edit, with access to list Workers domains and manage the custom domains on `yushanweb.dev`. Set masked `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Keep any zone permissions restricted to `yushanweb.dev`. Use a protected runner, disable shell tracing, and serialize all changes to the same account and stage, including dashboard edits. Never provide credentials to untrusted PR builds.
3. Pin `RELEASE` to the reviewed commit SHA (`GITHUB_SHA` is the fallback). Run the tests and build before injecting deployment credentials. Deploy the same revision verified on staging. Keep fail-fast job steps and protected approval for production.
4. For the first deploy only, inject two independent secrets directly from a password manager. Generate `BOOTSTRAP_SECRET` from 32 random bytes encoded as unpadded base64url. Set `KEYRING` to a single JSON object shaped like `{"active":"v1","keys":{"v1":"<32 random bytes as padded standard base64>"}}`. Keep an encrypted, separately recoverable backup of the keyring. Do not put either secret in command arguments, build assets, dotenv files or logs.

## Automatic staging from main

The [Verify workflow](../.github/workflows/verify.yml) runs formatting, type checks, lint, tests, the console build, browser tests, both dry runs and the production dependency audit. Only a successful push run for the current tip of `main` can deploy. Pull requests and manual verification runs have no deployment step.

For an existing staging pair, complete owner enrollment, remove bootstrap access and check account capacity as described above. Protect `main` and review changes to workflow files, scripts and dependencies. A token with Workers Scripts Edit can also affect other Workers in the same account. Use a dedicated, account-restricted token with the permissions above and rotate it before expiry.

From a trusted checkout, run `bash scripts/setup-staging.sh` once using an administrator's authenticated GitHub CLI. Check the repository name it prints. The script requires support for GitHub environments with deployment branch rules. It prompts for missing secrets through GitHub CLI. The script applies these settings.

1. Create the `staging` environment under repository Settings → Environments. Allow only the selected branch `main` and no tags.
2. Add environment secrets `STAGING_CLOUDFLARE_ACCOUNT_ID` and `STAGING_CLOUDFLARE_API_TOKEN`. Keep bootstrap and vault secrets out of Actions.
3. Set the **repository** Actions variable `STAGING_FREE_CONFIRMED` to `true` after checking Workers Free capacity. Clear it to pause future deployments when limits or billing change. This switch records an operator check and cannot enforce a spending cap.

The next push to `main` starts verification. The staging job rebuilds the verified SHA on a fresh runner and checks the branch tip before releasing. It updates both databases and Workers, logs previous and deployed version IDs, checks the gateway release SHA and probes the public OAuth metadata and anonymous MCP challenge without credentials. Keep manual releases and dashboard edits out of that window. A newer push can cancel verification while an active release runs to completion.

If a deployment or smoke check fails, inspect both Workers and migrations before rerunning the push job for the current commit. There is no automatic rollback. Complete the [manual pilot](operations.md#release-evidence) before promoting that same commit to production.

## Publish and verify

```sh
pnpm release staging --apply --confirm-free
```

The script checks the existing Worker markers, origins and custom domain assignments, creates missing stage storage and applies pending migrations from `infra/migrations/identity` and `infra/migrations/gateway`. On initial setup it uploads temporary Workers with empty named RPC classes and HTTP 503 responses to establish both sides of the binding cycle. Secrets go directly to the Cloudflare API in those initial uploads. Wrangler deploys control first and gateway second, retaining secrets. Later releases reuse the control Worker's random UUID `RECOVERY_EPOCH` and ignore initial secrets. The gateway allowlist is restricted to `https://docs.mcp.cloudflare.com`. The rendered configuration disables workers.dev and preview URLs.

1. Open the printed control URL. Enroll a passkey, add a backup passkey and test sign-in from a separate session. Delete the control Worker's `BOOTSTRAP_SECRET` in the dashboard and remove it from CI. Remove the initial `KEYRING` from CI while keeping the Worker's secret and the encrypted backup.
2. Confirm an unauthenticated MCP request gets a challenge. Inspect the allowed docs server, publish a small profile and authorize a test client against the printed gateway URL ending in `/mcp`. Open the ten-minute registration window only when required. Verify tool listing and one harmless read. Confirm grant pause, resume, revoke and global pause take effect on subsequent requests. Check failures, CPU and storage metrics and both scheduled jobs. Record both deployed version IDs and evidence for the approved release.
3. With independent production credentials, after staging verification and approval, run the following command. Repeat the enrollment and smoke checks on production.

```sh
pnpm release production --apply --confirm-free --staging-verified
```

## Interruption and rollback

- Stop on the first error. Inspect deployment versions, secret **names**, service bindings, D1 migration history and storage IDs in the dashboard. A release is not atomic across services. Never delete a database or namespace to clear an error.
- Re-run the same command after resolving the problem. If the first attempt left storage before creating either Worker, confirm the names and IDs belong exclusively to that failed setup and contain no prior deployment data before appending `--resume-storage`. Keep the same initial secrets during retries. A partial live pair, missing keyring, unmanaged Worker or changed resource binding requires manual investigation. Restore the original Worker and binding before continuing.
- Before upgrading, record the last healthy pair of version IDs, origins, resource IDs, epoch, key identifiers and D1 recovery points. Use backward-compatible migrations. For a bad rollout, pause globally if possible and block traffic at the account if control is unavailable. Restore the previous compatible gateway and control versions in the dashboard, or release the reviewed prior commit against the current schema. Avoid rollback to a stub or a version that restores bootstrap access, stale keys or a prior epoch. Verify both bindings, schedules, secrets and denial checks before resuming.
- Code rollback leaves D1 and KV unchanged. Prefer a corrective migration. If restoring data, keep traffic blocked, reconcile both databases, verify the original vault key versions and exact gateway origin, and rotate the control recovery epoch to a fresh UUID before re-opening. This invalidates earlier sessions and grants and requires owner recovery and new client authorizations. Do not reuse an old epoch. For key rotation, retain old key IDs alongside the new active key until all live credentials and retained backups can be recovered.

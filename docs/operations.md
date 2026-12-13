# Pilot and operations

## Connect one client at a time

Use the HTTPS gateway URL ending in /mcp. Copy it from Overview. The control hostname serves OAuth and the admin UI. Enable registration immediately before onboarding a new client. Compare the exact redirect shown in consent to the app that initiated login. A local callback can be claimed by a different process. Deny unexpected prompts.

| Target              | Onboarding path                                                                   | Evidence required                                           |
| ------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Codex CLI           | `codex mcp add gateway --url "$MCP_URL"` then `codex mcp login gateway` if needed | Verify browser return, tool list, read and grant revocation |
| Claude Code         | `claude mcp add --transport http --scope user gateway "$MCP_URL"` then use `/mcp` | Compare with a separate Codex grant                         |
| Claude Desktop      | Add a custom remote connector when the plan permits                               | Check callback domain and catalog refresh                   |
| ChatGPT web         | Add a custom remote MCP server when the workspace permits                         | Verify available OAuth flow and tool refresh rules          |
| Antigravity CLI     | Use the installed version's remote HTTP MCP configuration                         | Verify OAuth discovery, resource parameter and PKCE         |
| Antigravity desktop | Use its remote server UI if available                                             | Verify token storage and independence from CLI              |

The six rows are rollout targets. A client needs Streamable HTTP, compatible registration, exact resource binding, browser consent and S256 PKCE. Clients that only accept static credentials or local processes remain unsupported. A client asking for no offline scope may require sign-in again after 15 minutes. Avoid unapproved bridges, paid upgrades and static shared gateway tokens.

## Release evidence

1. Verify a clean commit with the local suite and both release dry runs. Use the deployment guide to create an isolated staging pair. Check scheduled jobs and free headroom, including existing account activity. Never mirror client queries into staging.
2. Confirm an anonymous POST with JSON content receives a 401 challenge. Confirm closed registration, a failed consent attempt, then successful passkey consent and a single visible docs tool. Test refresh and revoke while the original access token is still unexpired.
3. On production, limit access to one pilot grant. Use 20 harmless reads with known expected results. Verify server pause, client pause, global pause and access removal. Confirm a second independent client remains functional after revoking the first. Record client versions, dates, observed behavior and safe request IDs only.
4. Halt expansion on any policy mismatch, unintended data exposure or three gateway failures in a 20-call window. Pause access, inspect request outcomes and follow the rollback guide. Client rollout is manual through grants. Existing grants use the new Worker code as soon as it deploys.

## Observability

**Overview** shows UTC daily totals, in-flight calls, health notices, estimated usage warnings and a chart based on the newest 100 admissions. **Activity** provides nearest-rank p50 and p95 for timed samples, counts incomplete results, and searches request IDs, aliases, clients, servers, releases and outcomes. Use Refresh to update the snapshot. Select a row to compare authorization, route lookup, admission and upstream time. Total duration also includes local overhead and credential loading. It excludes the final audit write and delivery to the client.

| Signal                | Interpretation and action                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 401                   | Missing, invalid, expired or revoked token. Check the grant before reconnecting.                                  |
| 403                   | Scope, origin or policy denied. Check pause state and original approval.                                          |
| 429                   | A per-location edge limiter applied. Wait a minute before retrying.                                               |
| 503                   | Authorization or storage unavailable. Check Worker errors and storage availability.                               |
| Tool error or timeout | Use the support ID and outcome to locate the stage. Check provider health.                                        |
| Unknown outcome       | A started call did not finalize before the lease expired. Do not replay automatically.                            |
| Quarantined           | Check the endpoint and schema change. Refresh, inspect, enable, publish affected tools and approve new revisions. |

Five-minute-to-hourly operational checks should use the Cloudflare dashboard when the console is unavailable. Workers Logs keeps bounded diagnostic codes and a small sample of successes. Request invocation logs and tracing are disabled. Check the plan's actual retention and ingestion allowance in Cloudflare. The target is seven days for provider-managed logs. D1 cleanup targets 14 days for calls and 30 days for admin events, with bounded batch deletes. Profiles, passkeys, catalog manifests and current grants persist separately. The built-in activity view covers admitted calls. Earlier rejections use diagnostics and platform metrics. No external paging service is configured. Never share bearer tokens, queries, results or raw logs.

## Capacity and safety

Cloudflare limits are shared by other applications and stages. The pilot assumes Workers Free, a daily 100,000 D1 write allowance and no paid overages. Verify current limits in the account. The local estimate uses 16 writes and 20 reads per admitted call. It excludes registration churn, cleanup, admin traffic and other workloads. One account can exhaust KV, read, write, request or log quotas earlier.

| Guard            | Behavior                                                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public entry     | Per-location rate bindings limit each client IP to 120 gateway requests and 30 requests per control endpoint group per minute. No address is added to the activity record. |
| Call admission   | A single conditional insert permits up to 30 starts per grant in a rolling minute and two active calls per server. A lease expires after 20 seconds.                       |
| Estimated writes | Warn at 70%, reduce concurrency to one at 85%, and stop new calls at 95% until UTC midnight. The counter is local to each gateway database.                                |
| Connector health | Three consecutive transport failures start a 60-second cooldown. The next eligible read acts as a single probe. Completed calls clear the breaker.                         |
| Admin emergency  | Use Pause all. If control is unavailable, disable public traffic at Cloudflare and keep it disabled during recovery.                                                       |

## Owner recovery

Use the backup passkey first. On loss or suspected compromise, disable gateway traffic and restrict access to the control Worker during recovery. Secure Cloudflare account access, record resource and key IDs, rotate the control RECOVERY_EPOCH to a fresh UUID and install a newly generated one-time BOOTSTRAP_SECRET. Enroll fresh passkeys on the original control hostname. Delete the bootstrap secret and test login. Old owner credentials and client grants fail the epoch check. Inspect retained profiles, credentials, server inventory and admin events. Rotate affected upstream credentials. Reauthorize each client independently before resuming traffic. Confirm old tokens are denied. Never restore an old recovery epoch during rollback.

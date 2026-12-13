import { WorkerEntrypoint } from 'cloudflare:workers'
import type { GatewayEnv, CatalogPort, ServerCommand } from '../../../packages/contracts/src'
import { invoke, validateArgs } from '../../../packages/connectors/src'
import { Admission } from './admission'
import { Catalog } from './catalog'
import { handleMcp } from './transport'

// Diagnostics are optional. A logging failure must not interrupt a policy decision or audit write.
function diagnostic(
  level: 'info' | 'warn' | 'error',
  event: { id: string; outcome?: string; release?: string; ms?: number; status?: number },
) {
  try {
    console[level](event)
  } catch {
    /* The caller's result remains authoritative. */
  }
}
export class CatalogAdmin extends WorkerEntrypoint<GatewayEnv> implements CatalogPort {
  async overview() {
    const [servers, activity] = await Promise.all([
      new Catalog(this.env).servers(),
      new Admission(this.env.GATEWAY_DB).overview(),
    ])
    return {
      servers,
      ...activity,
      allowedOrigins: this.env.ALLOWED_ORIGINS.split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    }
  }
  command(cmd: ServerCommand) {
    return new Catalog(this.env).command(cmd)
  }
  stage(refs: string[]) {
    return new Catalog(this.env).stage(refs)
  }
  manifest(hash: string) {
    return new Catalog(this.env).manifest(hash)
  }
}
export default {
  async fetch(req: Request, env: GatewayEnv) {
    const id = crypto.randomUUID(),
      start = Date.now()
    let routeMs: number | null = null
    const admission = new Admission(env.GATEWAY_DB)
    const failure = (text: string) => ({ text: text + ' · Reference ' + id, isError: true })
    const response = await handleMcp(
      req,
      env,
      {
        async list(d) {
          const store = new Catalog(env)
          const before = Date.now()
          try {
            return await store.visible(
              (await store.manifest(d.hash)).filter((t) => d.refs.includes(t.ref)),
            )
          } catch {
            diagnostic('warn', { id, outcome: 'catalog_unavailable' })
            throw Error('catalog_unavailable')
          } finally {
            routeMs = Date.now() - before
          }
        },
        async call(d, tool, args, signal, authMs) {
          if (!validateArgs(tool.inputSchema, args)) {
            diagnostic('info', { id, outcome: 'invalid_input' })
            return failure('Invalid arguments')
          }
          const before = Date.now()
          const admitted = await admission.reserve(id, tool, d, authMs, env.RELEASE).catch(() => null)
          const admissionMs = Date.now() - before
          if (!admitted) {
            diagnostic('warn', {
              id,
              outcome: admitted === null ? 'admission_unavailable' : 'admission_denied',
            })
            return failure(
              admitted === null ? 'Gateway unavailable' : 'Connector paused or call limit reached',
            )
          }
          let outcome = 'unavailable',
            sent: number | undefined
          try {
            const { url, key } = await new Catalog(env).resolve(tool)
            sent = Date.now()
            const result = await invoke(
              url,
              env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()),
              key,
              tool,
              args,
              signal,
            )
            outcome = result.isError ? 'tool_error' : 'ok'
            return result.isError ? failure('Provider reported a tool error') : result
          } catch (e) {
            if (sent !== undefined)
              outcome =
                e instanceof Error &&
                [
                  'upstream_timeout',
                  'upstream_network',
                  'upstream_cancelled',
                  'upstream_http',
                  'upstream_invalid',
                  'upstream_rate_limit',
                ].includes(e.message)
                  ? e.message
                  : 'upstream_failure'
            return failure('Remote tool unavailable')
          } finally {
            const elapsed = Date.now() - start
            if (outcome !== 'ok' || Math.random() < 0.02)
              diagnostic('info', { id, outcome, ms: elapsed, release: env.RELEASE })
            await admission
              .finish(
                id,
                tool.serverId,
                outcome,
                elapsed,
                sent === undefined ? null : Date.now() - sent,
                routeMs,
                admissionMs,
              )
              .catch(() => diagnostic('error', { id, outcome: 'audit_incomplete' }))
          }
        },
      },
      id,
    )
    if (response.status >= 400 && (response.status !== 401 || Math.random() < 0.02))
      diagnostic('info', { id, status: response.status, release: env.RELEASE })
    const safe = new Response(response.body, response)
    safe.headers.set('X-Request-Id', id)
    safe.headers.set('X-Content-Type-Options', 'nosniff')
    return safe
  },
  async scheduled(_controller: ScheduledController, env: GatewayEnv) {
    await new Admission(env.GATEWAY_DB).sweep()
    await new Catalog(env).checkDrift()
  },
}

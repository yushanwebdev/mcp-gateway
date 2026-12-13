import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { expect, test, type APIResponse } from '@playwright/test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Command, Session, Snapshot } from '../packages/contracts/src'

const control = 'http://localhost:8787'
const gateway = 'http://localhost:8788'
const resource = gateway + '/mcp'
const redirect = 'http://127.0.0.1:43210/callback'
const scope = 'mcp:read offline_access'

async function read<T>(response: APIResponse): Promise<T> {
  expect(response.ok(), new URL(response.url()).pathname + ' HTTP ' + response.status()).toBe(true)
  return response.json() as Promise<T>
}

test('owner publishes a profile and revokes a client while its bearer token is live', async ({
  page,
  request,
}, testInfo) => {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  await page.goto('/')
  await page.getByLabel('Bootstrap secret').fill(process.env.PLAYWRIGHT_LOCAL_SECRET!)
  await page.getByRole('button', { name: 'Create passkey' }).click()
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await page.getByRole('button', { name: 'Sign in with passkey' }).click()
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible()

  // Only the owner's context carries the session cookie. MCP and OAuth clients are separate.
  const owner = page.request
  const session = await read<Session>(await owner.get('/api/session'))
  expect(session).toMatchObject({
    authenticated: true,
    enrolled: true,
    fresh: true,
    csrf: expect.any(String),
  })
  const headers = { Origin: control, 'X-CSRF-Token': session.csrf! }
  const state = async () => read<Snapshot>(await owner.get('/api/state'))
  const command = async (data: Command) => {
    const response = await owner.post('/api/command', { headers, data })
    expect(response.ok(), data.op + ' HTTP ' + response.status()).toBe(true)
  }
  expect(
    (
      await owner.post('/api/command', {
        headers: { Origin: control },
        data: { op: 'registration.open' },
      })
    ).status(),
  ).toBe(403)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  await button('Servers').click()
  await button('Inspect server').click()
  await dialog.getByLabel('Server name').fill('Cloudflare Docs')
  await dialog.getByLabel('MCP endpoint').fill('https://docs.mcp.cloudflare.com/mcp')
  await dialog.getByRole('button', { name: 'Inspect server' }).click()
  await expect(dialog).toHaveCount(0)
  const [server] = (await state()).servers
  if (!server) throw Error('Missing inspected server')
  expect(server.status).toBe('paused')
  await button('Enable').click()
  await dialog.getByRole('checkbox').check()
  await button('Enable server').click()
  await expect(dialog).toHaveCount(0)
  const tool = server.tools.find((t) => t.name === 'search_cloudflare_documentation')
  if (!tool) throw Error('Missing documentation tool')
  const name = 'Documentation search'
  await button('Profiles').click()
  await button('New profile').click()
  await dialog.getByLabel('Profile name').fill(name)
  await dialog.getByLabel(tool.alias).check()
  await dialog.getByLabel(/I reviewed the selected tools/).check()
  await button('Publish profile').click()
  await expect(dialog).toHaveCount(0)
  const [profile] = (await state()).profiles
  if (!profile) throw Error('Missing published profile')
  const profileId = profile.id
  expect(profile).toMatchObject({ rev: 1, refs: [tool.ref] })

  const metadata = gateway + '/.well-known/oauth-protected-resource/mcp'
  const missing = await request.post(resource, { data: {} })
  expect(missing.status()).toBe(401)
  expect(missing.headers()['www-authenticate']).toContain(metadata)
  expect(await read(await request.get(metadata))).toMatchObject({
    resource,
    authorization_servers: [control],
  })
  const discovery = await read<{
    issuer: string
    registration_endpoint: string
    authorization_endpoint: string
    token_endpoint: string
  }>(await request.get(control + '/.well-known/oauth-authorization-server'))
  expect(discovery.issuer).toBe(control)
  for (const endpoint of [
    discovery.registration_endpoint,
    discovery.authorization_endpoint,
    discovery.token_endpoint,
  ])
    expect(new URL(endpoint).origin).toBe(control)
  const register = () =>
    request.post(discovery.registration_endpoint, {
      data: {
        client_name: 'Research client',
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope,
      },
    })
  expect((await register()).status()).toBe(403)
  await button('Security').click()
  await button('Open registration for 10 minutes').click()
  await expect(page.getByText(/Open until/)).toBeVisible()
  const client = await read<{ client_id: string }>(await register())
  const verifier = randomBytes(48).toString('base64url')
  const nonce = randomUUID()
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirect,
    resource,
    scope,
    state: nonce,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  await page.goto(discovery.authorization_endpoint + '?' + params.toString())
  await expect(page.getByRole('heading', { name: 'Authorize client' })).toBeVisible()
  const consent = new URL(page.url())
  expect(consent.pathname).toBe('/consent')
  const tx = consent.searchParams.get('tx')
  expect(tx).toBeTruthy()
  await page.getByLabel('Access profile').selectOption(profileId)
  await expect(page.getByText(tool.alias, { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Allow access' })).toBeEnabled()
  await page.route(redirect + '?**', (route) =>
    route.fulfill({ status: 200, body: 'Authorization complete' }),
  )
  await page.getByRole('button', { name: 'Allow access' }).click()
  await page.waitForURL(redirect + '?**')
  const callback = new URL(page.url())
  expect(callback.origin + callback.pathname).toBe(redirect)
  expect(callback.searchParams.get('state')).toBe(nonce)
  const code = callback.searchParams.get('code')
  if (!code) throw Error('Missing authorization code')
  const initial = await read<{ access_token: string; refresh_token: string }>(
    await request.post(discovery.token_endpoint, {
      form: {
        grant_type: 'authorization_code',
        client_id: client.client_id,
        redirect_uri: redirect,
        resource,
        code,
        code_verifier: verifier,
      },
    }),
  )
  if (!initial.refresh_token || !initial.access_token) throw Error('Missing offline access')
  const token = await read<{ access_token: string }>(
    await request.post(discovery.token_endpoint, {
      form: {
        grant_type: 'refresh_token',
        refresh_token: initial.refresh_token,
        client_id: client.client_id,
        resource,
      },
    }),
  )
  expect(token.access_token !== initial.access_token).toBe(true)
  const sdk = new Client({ name: 'pilot-client', version: '1.0' })
  try {
    await sdk.connect(
      new StreamableHTTPClientTransport(new URL(resource), {
        requestInit: { headers: { Authorization: 'Bearer ' + token.access_token }, redirect: 'error' },
      }),
    )
    expect((await sdk.listTools()).tools.map((t) => t.name)).toEqual([tool.alias])
  } finally {
    await sdk.close()
  }
  const version = '2026-07-28'
  const rpc = (method: 'tools/list' | 'tools/call') =>
    request.post(resource, {
      headers: {
        Authorization: 'Bearer ' + token.access_token,
        Accept: 'application/json, text/event-stream',
        'Mcp-Method': method,
        'MCP-Protocol-Version': version,
        ...(method === 'tools/call' ? { 'Mcp-Name': tool.alias } : {}),
      },
      data: {
        jsonrpc: '2.0',
        id: randomUUID(),
        method,
        params: {
          ...(method === 'tools/call'
            ? { name: tool.alias, arguments: { query: 'How do Workers bindings work?' } }
            : {}),
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientInfo': { name: 'Research client', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
    })
  expect(await read(await rpc('tools/list'))).toMatchObject({
    result: { tools: [{ name: tool.alias }] },
  })
  const result = await rpc('tools/call')
  const ref = result.headers()['x-request-id']
  expect(ref).toBeTruthy()
  const answer = await read<{ result: { content: { text: string }[]; isError: boolean } }>(result)
  const overview = await state()
  const [event] = overview.events
  expect(event).toMatchObject({
    id: ref,
    outcome: 'ok',
    manifestHash: profile?.hash,
    policyRev: 1,
    toolRev: tool.ref,
    authMs: expect.any(Number),
    admissionMs: expect.any(Number),
    routeMs: expect.any(Number),
    upstreamMs: expect.any(Number),
  })
  expect(answer.result.isError).toBe(false)
  const text = answer.result.content[0]?.text ?? ''
  if (process.env.LIVE_DOCS === '1') expect(text.toLowerCase().includes('binding')).toBe(true)
  else expect(text).toBe('Local documentation result')
  const stored = JSON.stringify(overview)
  for (const value of [
    token.access_token,
    initial.refresh_token,
    verifier,
    session.csrf!,
    text,
    'How do Workers bindings work?',
  ]) {
    expect(stored.includes(value)).toBe(false)
  }

  const capture = async (file: string) => {
    const path = existsSync('/workspace/output')
      ? join('/workspace/output', file)
      : testInfo.outputPath(file)
    await page.screenshot({ path, fullPage: !file.includes('activity'), animations: 'disabled' })
  }
  await page.goto('/')
  await expect(page.getByText(tool.alias, { exact: true }).first()).toBeVisible()
  await capture('gateway-overview.png')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await capture('gateway-mobile.png')
  await page.setViewportSize({ width: 1440, height: 960 })
  await page.getByRole('button', { name: 'Activity', exact: true }).click()
  await expect(page.getByText('p95 latency')).toBeVisible()
  await page.getByRole('button', { name: tool.alias }).click()
  await expect(page.getByRole('dialog')).toContainText(ref!)
  await capture('gateway-activity.png')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('button', { name: 'Profiles', exact: true }).click()
  await expect(page.getByRole('heading', { name })).toBeVisible()
  await page.getByText(tool.alias, { exact: true }).click()
  await capture('gateway-profile.png')
  const grant = (await state()).grants.find((g) => g.profileId === profileId)
  if (!grant) throw Error('Missing client grant')
  const checkPaused = async (pause: Command, resume: Command) => {
    await command(pause)
    expect((await rpc('tools/list')).status()).toBe(403)
    expect((await rpc('tools/call')).status()).toBe(403)
    await command(resume)
    expect(await read(await rpc('tools/list'))).toMatchObject({
      result: { tools: [{ name: tool.alias }] },
    })
  }
  await checkPaused({ op: 'pause', paused: true }, { op: 'pause', paused: false })
  await checkPaused(
    { op: 'grant.status', id: grant.id, status: 'paused' },
    { op: 'grant.status', id: grant.id, status: 'active' },
  )
  await command({ op: 'server.status', id: server.id, paused: true })
  expect(await read(await rpc('tools/list'))).toMatchObject({ result: { tools: [] } })
  await command({ op: 'server.status', id: server.id, paused: false })
  expect(await read(await rpc('tools/list'))).toMatchObject({
    result: { tools: [{ name: tool.alias }] },
  })
  await button('Grants').click()
  page.once('dialog', (d) => d.accept())
  await button('Revoke').click()
  await expect(page.getByText('revoked', { exact: true })).toBeVisible()
  expect((await rpc('tools/list')).status()).toBe(401)
  expect((await rpc('tools/call')).status()).toBe(401)
})

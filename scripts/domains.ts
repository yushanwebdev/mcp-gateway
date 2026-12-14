// The control origin is also the WebAuthn RP and OAuth issuer. The gateway
// origin authenticates encrypted credentials. Changes require a migration.
export function domains(stage: string) {
  if (stage === 'staging')
    return { control: 'mcp-admin-staging.yushanweb.dev', gateway: 'mcp-staging.yushanweb.dev' }
  if (stage === 'production') return { control: 'mcp-admin.yushanweb.dev', gateway: 'mcp.yushanweb.dev' }
  throw Error('Unknown deployment stage.')
}

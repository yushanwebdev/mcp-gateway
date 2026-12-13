interface Envelope {
  kid: string
  version: string
  nonce: string
  ciphertext: string
}

const utf8 = new TextEncoder()
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

export class Vault {
  constructor(
    private readonly ring: string,
    private readonly environment: string,
  ) {}

  private async params(id: string, url: string, envelope?: Envelope) {
    const { active, keys } = JSON.parse(this.ring) as {
      active: string
      keys: Record<string, string>
    }
    const kid = envelope ? envelope.kid : active
    if (!kid || typeof kid !== 'string' || !Object.hasOwn(keys, kid)) throw Error()
    const raw = decode(keys[kid]!)
    if (raw.length !== 32) throw Error()
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
    const iv = envelope ? decode(envelope.nonce) : crypto.getRandomValues(new Uint8Array(12))
    const version = envelope ? envelope.version : crypto.randomUUID()
    if (iv.length !== 12 || typeof version !== 'string') throw Error()
    const additionalData = utf8.encode(JSON.stringify([this.environment, id, url, kid, version]))
    return { key, kid, version, algorithm: { name: 'AES-GCM', iv, additionalData } }
  }

  async seal(id: string, url: string, secret: string): Promise<string> {
    if (!/^[!-~]{1,4096}$/.test(secret)) throw Error('invalid_key')
    try {
      const { key, kid, version, algorithm } = await this.params(id, url)
      const bytes = await crypto.subtle.encrypt(algorithm, key, utf8.encode(secret))
      const value = JSON.stringify({
        kid,
        version,
        nonce: encode(algorithm.iv),
        ciphertext: encode(new Uint8Array(bytes)),
      })
      if ((await this.open(id, url, value)) !== secret) throw Error()
      return value
    } catch {
      throw Error('vault_unavailable')
    }
  }

  async open(id: string, url: string, value: string): Promise<string> {
    try {
      const envelope = JSON.parse(value) as Envelope
      const { key, algorithm } = await this.params(id, url, envelope)
      return new TextDecoder().decode(
        await crypto.subtle.decrypt(algorithm, key, decode(envelope.ciphertext)),
      )
    } catch {
      throw Error('vault_unavailable')
    }
  }
}

// Only sign internally constructed, authenticated requests to the wallet DO.
export async function sendWallet(
  stub: DurableObjectStub,
  request: Request,
  env: { WALLET_HMAC_SECRET?: string }
) {
  if (request.method === 'POST') {
    const secret = env.WALLET_HMAC_SECRET
    if (!secret) throw new Error('Wallet signing key missing')
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    )
    const signature = await crypto.subtle.sign('HMAC', key, await request.clone().arrayBuffer())
    request.headers.set(
      'X-Wallet-Signature',
      Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('')
    )
    request.headers.set('X-Wallet-Timestamp', String(Date.now()))
    request.headers.set('X-Wallet-Nonce', crypto.randomUUID())
  }
  return stub.fetch(request)
}

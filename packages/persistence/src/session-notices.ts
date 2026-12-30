// D1 is authoritative. A notification failure must never turn a committed
// revocation into an apparent failure or evict a newly issued session.
export async function disconnectSessions(
  ns: DurableObjectNamespace | undefined,
  player: string,
  sessions: string[]
) {
  if (!ns || sessions.length === 0) return;
  try {
    const result = await ns.get(ns.idFromName('main-lobby')).fetch('https://internal/sessions/revoked', {
      method: 'POST',
      body: JSON.stringify({ player, sessions }),
    });
    if (!result.ok) throw Error('Delivery failed');
  } catch {
    console.warn('Session notification unavailable. Connection checks remain active.');
  }
}

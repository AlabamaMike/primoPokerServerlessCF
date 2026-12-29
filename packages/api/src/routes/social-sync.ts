import type { WorkerEnvironment } from '@primo-poker/shared';

// Relationship triggers persist the changes atomically. A missed live update
// is recovered from the authenticated inbox on reconnect.
export async function syncSocial(env: WorkerEnvironment, players: string[], ref?: string) {
  const ns = env.LOBBY_COORDINATOR;
  if (!ns || !players.length) return;
  try {
    const res = await ns.get(ns.idFromName('main-lobby')).fetch('https://internal/inbox/push', {
      method: 'POST',
      body: JSON.stringify({
        players,
        change: ref ? { type: 'friendship_changed', ref } : undefined,
      }),
    });
    if (!res.ok) throw Error('Unavailable');
  } catch {
    console.warn('Friend notification sync unavailable');
  }
}

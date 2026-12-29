import type { Card } from '@primo-poker/shared';

const utf8 = new TextEncoder();
const context = (game: string, player: string) => utf8.encode(JSON.stringify([game, player]));

// A domain-separated per-game key. Each seat also authenticates its owner.
// Only the envelope may leave the table, including in the activity retry queue.
async function gameKey(secret: string, game: string) {
  const source = await crypto.subtle.importKey('raw', utf8.encode(secret), 'HKDF', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: utf8.encode(game),
      info: utf8.encode('primo.private-replay.v1'),
    },
    source,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function sealCards(
  secret: string,
  game: string,
  seats: { id: string; holeCards: Card[] }[]
) {
  const key = await gameKey(secret, game);
  const entries = await Promise.all(
    seats.map(async ({ id, holeCards }) => {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: context(game, id) },
        key,
        utf8.encode(JSON.stringify(holeCards))
      );
      return [id, btoa(String.fromCharCode(...iv, ...new Uint8Array(cipher)))] as const;
    })
  );
  return Object.fromEntries(entries);
}

export async function openCards(
  secret: string,
  game: string,
  player: string,
  envelope: string
): Promise<Card[] | null> {
  try {
    const data = Uint8Array.from(atob(envelope), c => c.charCodeAt(0));
    const clear = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: data.slice(0, 12),
        additionalData: context(game, player),
      },
      await gameKey(secret, game),
      data.slice(12)
    );
    return JSON.parse(new TextDecoder().decode(clear));
  } catch {
    // A rotated key or damaged envelope must never block public replay.
    return null;
  }
}

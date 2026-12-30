import type { Card } from '@primo-poker/shared';

const domain = 'primo.deal.v1';
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const hex = (b: ArrayBuffer) =>
  Array.from(new Uint8Array(b), n => n.toString(16).padStart(2, '0')).join('');
const hash = async (v: unknown) => hex(await crypto.subtle.digest('SHA-256', bytes(v)));
type Header = {
  tableId: string;
  gameId: string;
  gameType: string;
  dealerId: string;
  seats: { id: string; seat: number; openingStack?: number }[];
  blindPosts: { playerId: string; type: string; amount: number }[];
};

async function openings(secret: string, game: string, indices: number[]) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return Promise.all(
    indices.map(async index => ({
      index,
      salt: hex(await crypto.subtle.sign('HMAC', key, bytes([domain, 'salt', game, index]))),
    }))
  );
}

// Groups follow the engine's pop order. The last group contains the burns and
// untouched tail. Its opening, like a mucked opponent's, is never exported.
export async function commitDeal(secret: string, h: Header, order: Card[]) {
  const width = h.gameType === 'omaha' ? 4 : 2;
  const cards = order.map(c => [c.rank, c.suit]);
  if (cards.length !== 52 || new Set(cards.map(c => c.join('/'))).size !== 52)
    throw Error('Invalid deal');
  const groups = h.seats.map((_, i) => cards.slice(i * width, (i + 1) * width));
  const rest = cards.slice(groups.length * width);
  if (rest.length < 8) throw Error('Not enough cards');
  groups.push(rest.slice(1, 4), rest.slice(5, 6), rest.slice(7, 8), [
    rest[0]!,
    rest[4]!,
    rest[6]!,
    ...rest.slice(8),
  ]);
  const salts = await openings(
    secret,
    h.gameId,
    groups.map((_, i) => i)
  );
  const digests = await Promise.all(
    salts.map(({ index, salt }) => hash([domain, 'group', h.gameId, index, salt, groups[index]]))
  );
  const commitment = await hash([
    domain,
    h.tableId,
    h.gameId,
    h.gameType,
    h.dealerId,
    h.seats.map(p => [p.id, p.seat, p.openingStack]),
    h.blindPosts.map(b => [b.playerId, b.type, b.amount]),
    digests,
  ]);
  return { commitment, digests };
}

// Invoked only after the lobby enforces participation and the API builds
// the caller-specific projection. No client-selected opening indices.
export async function dealReceipt(
  secret: string,
  commitment: string,
  digests: string[],
  replay: {
    gameId: string;
    seats: { id: string }[];
    hero: { playerId: string; cards: Card[] };
    settlement: { showdown: { playerId: string }[]; communityCards: Card[] };
  }
) {
  const reveal = new Set(replay.settlement.showdown.map(p => p.playerId));
  if (replay.hero.cards.length) reveal.add(replay.hero.playerId);
  const indices = replay.seats.flatMap((p, i) => (reveal.has(p.id) ? [i] : []));
  [3, 4, 5].forEach((required, i) => {
    if (replay.settlement.communityCards.length >= required) indices.push(replay.seats.length + i);
  });
  if (!indices.length || digests.length !== replay.seats.length + 4) return null;
  return {
    protocol: domain,
    commitment,
    digests,
    openings: await openings(secret, replay.gameId, indices),
  };
}

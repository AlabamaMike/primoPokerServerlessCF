import type { WalletManagerState } from './wallet-manager-do';

export function chatAllowed(text: string) {
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200b-\u200f\ufeff]/g, '');
  return (
    !!normalized.trim() &&
    !/[\x00-\x1f\x7f]/.test(normalized) &&
    !/(?:https?:\/\/|www\.|discord\.gg\/|\b(?:fuck(?:ing|er)?|shit|bitch|asshole|kill yourself)\b)/.test(
      normalized
    )
  );
}

// Reconstruct spendable chips from signed movements. Old rows reported gross
// chips during a hold. Do not infer an opening balance from a truncated suffix.
export function inspectLedger(state: WalletManagerState, maximum: number, filter = '') {
  const findings: {
    playerId: string;
    status: string;
    rows: number;
    legacy: boolean;
    transactionId?: string;
  }[] = [];
  const counts = { verified: 0, legacyVerified: 0, partial: 0, anomalies: 0 };
  for (const [playerId, w] of state.wallets) {
    if (filter && playerId !== filter) continue;
    const rows = state.transactions.get(playerId) ?? [];
    const holds = state.frozenAmounts.get(playerId) ?? [];
    const held = holds.reduce((s, h) => s + h.amount, 0);
    const complete =
      rows.length < maximum && rows[0]?.type === 'deposit' && rows[0]?.amount === rows[0]?.balance;
    let running = complete ? 0 : undefined;
    let legacy = false,
      status = '',
      transactionId: string | undefined;
    const ids = new Set<string>();
    for (const t of rows) {
      if (t.playerId !== playerId || ids.has(t.id) || !Number.isFinite(t.amount)) {
        status = 'Invalid or duplicate entry';
        transactionId = t.id;
        break;
      }
      ids.add(t.id);
      if (running !== undefined) running += t.amount;
      if (t.totalBalance === undefined) {
        legacy = true;
        // Gross may exceed spendable until a historical buy-in settles.
        if (running !== undefined && (running < 0 || running > t.balance))
          status = 'Legacy balance mismatch';
      } else {
        if (
          !Number.isSafeInteger(t.frozenAmount) ||
          t.frozenAmount! < 0 ||
          t.totalBalance !== t.balance + t.frozenAmount! ||
          t.balance < 0 ||
          (running !== undefined && running !== t.balance)
        )
          status = 'Running balance mismatch';
        running = t.balance;
      }
      if (status) {
        transactionId = t.id;
        break;
      }
    }
    if (
      !status &&
      (!Number.isSafeInteger(w.balance) ||
        held > w.balance ||
        holds.some(h => !Number.isSafeInteger(h.amount) || h.amount <= 0) ||
        (running !== undefined && running !== w.balance - held))
    )
      status = 'Closing balance mismatch';
    if (status) counts.anomalies++;
    else if (!complete) {
      status = 'Partial history';
      counts.partial++;
    } else if (legacy) counts.legacyVerified++;
    else counts.verified++;
    if (status || filter)
      findings.push({
        playerId,
        status: status || 'Verified',
        legacy,
        rows: rows.length,
        ...(transactionId ? { transactionId } : {}),
      });
  }
  return { counts, findings };
}

type Hand = {
  gameId: string;
  format: string;
  bigBlind: number;
  players: { id: string; award: number; paid: number }[];
  actions: { playerId: string; action: string }[];
};
// Heads-up net losses can be attributed to the sole opponent. In a
// multi-way pot the recipient is ambiguous, so only flag repeated co-play.
export function pairSignals(hands: Iterable<Hand>, filter = '') {
  type Pair = {
    first: string;
    second: string;
    hands: number;
    netBB: number;
    largeFolds: number;
    examples: string[];
  };
  const pairs = new Map<string, Pair>();
  for (const h of hands) {
    if (h.format !== 'cash' || !(h.bigBlind > 0) || h.players.length > 10) continue;
    for (const a of h.players)
      for (const b of h.players) {
        if (a.id >= b.id || (filter && a.id !== filter && b.id !== filter)) continue;
        const key = a.id + ':' + b.id;
        const pair: Pair = pairs.get(key) ?? {
          first: a.id,
          second: b.id,
          hands: 0,
          netBB: 0,
          largeFolds: 0,
          examples: [],
        };
        pairs.set(key, pair);
        pair.hands++;
        if (h.players.length === 2) {
          const change = (a.award - a.paid) / h.bigBlind;
          pair.netBB += change;
          const loser = change < 0 ? a : b;
          if (
            Math.abs(change) >= 10 &&
            h.actions.some(act => act.action === 'fold' && act.playerId === loser.id)
          ) {
            pair.largeFolds++;
            pair.examples.unshift(h.gameId);
            pair.examples.length = Math.min(pair.examples.length, 4);
          }
        }
        if (!pair.examples.length) pair.examples.push(h.gameId);
      }
  }
  return [...pairs.values()]
    .filter(p => p.hands >= 20 || p.largeFolds >= 3 || (p.hands >= 5 && Math.abs(p.netBB) >= 100))
    .sort(
      (a, b) =>
        b.largeFolds - a.largeFolds || Math.abs(b.netBB) - Math.abs(a.netBB) || b.hands - a.hands
    );
}

import type { WalletManagerState, WalletTransaction } from './wallet-manager-do';

export type ChipFlows = Record<string, Record<string, number>>;

// Keep daily totals inside the existing atomic wallet snapshot, independently
// of each player's bounded history. No extra writes or external calls.
export function recordFlow(days: ChipFlows, tx: WalletTransaction) {
  const date = new Date(tx.timestamp).toISOString().slice(0, 10);
  if (!days[date]) {
    for (const old of Object.keys(days))
      if (Date.parse(old) < tx.timestamp - 93 * 86400000) delete days[old];
  }
  const row = (days[date] ??= {});
  const key =
    tx.type === 'deposit' && tx.metadata?.issuance === true
      ? 'issuance'
      : tx.type === 'transfer'
        ? tx.amount < 0
          ? 'sent'
          : 'received'
        : tx.type;
  row[key] = (row[key] ?? 0) + tx.amount;
  row.count = (row.count ?? 0) + 1;
}

export function chipReport(state: WalletManagerState) {
  let gross = 0,
    held = 0,
    available = 0,
    invalid = 0,
    discrepancies = 0,
    unverified = 0,
    holds = 0;
  for (const [id, wallet] of state.wallets) {
    const frozen = state.frozenAmounts.get(id) ?? [];
    const reserved = frozen.reduce((n, h) => n + h.amount, 0);
    gross += wallet.balance;
    held += reserved;
    holds += frozen.length;
    available += wallet.balance - reserved;
    if (wallet.balance < reserved || reserved < 0 || !Number.isSafeInteger(wallet.balance))
      invalid++;
    const last = state.transactions.get(id)?.at(-1);
    if (last?.totalBalance === undefined) unverified++;
    else if (
      last.totalBalance !== wallet.balance ||
      last.frozenAmount !== reserved ||
      last.balance !== wallet.balance - reserved
    )
      discrepancies++;
  }
  for (const [id, rows] of state.frozenAmounts)
    if (rows.length && !state.wallets.has(id)) invalid++;
  return {
    wallets: state.wallets.size,
    gross,
    held,
    available,
    holds,
    invalid,
    discrepancies,
    unverified,
    transactions: state.totalTransactions,
    flows: state.chipFlows ?? {},
  };
}

// Only aggregates cross this boundary. A completed hand is counted after the
// lobby's replay guard. Event IDs already have a single versioned row.
export function platformReport(sql: SqlStorage, now = Date.now(), month?: string) {
  const since = Math.floor(now / 86400000) - 92;
  const rooms = sql
    .exec(
      `WITH rooms AS (SELECT updated,
    json_extract(summary,'$.status') status,json_extract(summary,'$.players') seats,
    json_extract(summary,'$.sockets') sockets,json_extract(summary,'$.spectators') spectators,
    json_extract(summary,'$.tableCount') tables FROM staff_rooms WHERE updated>=?)
    SELECT coalesce(sum(CASE WHEN status='running' THEN tables ELSE 0 END),0) runningTables,
    count(*) FILTER (WHERE status='waiting') waitingRooms,
    count(*) FILTER (WHERE status='running' AND updated<?) stalledRooms,
    coalesce(sum(seats) FILTER (WHERE status='running'),0) activeSeats,
    coalesce(sum(sockets),0) sockets,coalesce(sum(spectators),0) spectators FROM rooms`,
      now - 86400000,
      now - 600000
    )
    .toArray()[0];
  const hands = sql.exec('SELECT * FROM ops_hands WHERE day>=? ORDER BY day', since).toArray();
  const events = sql
    .exec(
      `WITH completed AS (SELECT event,day,count(*) entrants FROM finishes
      WHERE day>=? GROUP BY event,day)
    SELECT day,CASE WHEN entrants<=9 THEN '2-9' WHEN entrants<=45 THEN '10-45' ELSE '46+' END field,
      count(*) tournaments,sum(entrants) entries FROM completed GROUP BY day,field ORDER BY day`,
      since
    )
    .toArray();
  let activePlayers = null;
  if (month && /^20\d\d-(0[1-9]|1[0-2])$/.test(month)) {
    const first = Date.parse(month + '-01T00:00:00Z');
    const next = new Date(first);
    next.setUTCMonth(next.getUTCMonth() + 1);
    if (first / 86400000 >= Math.floor(now / 86400000)-89)
      activePlayers = sql
        .exec<{
          n: number;
        }>('SELECT count(DISTINCT player) n FROM dealt WHERE played>=? AND played<?', first, next.getTime())
        .one().n;
  }
  return { rooms, hands, events, activePlayers };
}

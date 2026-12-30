// Player-owned aggregates derived solely from completed, retained hands.
// No cards, identifiers, action sequences or decision times enter a rollup.
export const dayMs = 86400000;
const positionOrder = ['BTN','BTN/SB','SB','BB','UTG','UTG+1','UTG+2','UTG+3','LJ','HJ','CO','Unknown'];
const streets = ['flop', 'turn', 'river'] as const;
type Street = (typeof streets)[number];
type Seat = { id: string; seat?: number; paid: number; award: number };
type Action = {
  playerId: string;
  action: string;
  raised: boolean;
  automatic?: boolean;
  phase: string;
  chips: number;
};
export type CompletedHand = {
  format: 'cash' | 'tournament';
  gameType: string;
  clubId?: string;
  players: Seat[];
  bigBlind: number;
  dealerId: string;
  smallBlindId: string;
  bigBlindId: string;
  actions?: Action[];
  truncated?: boolean;
  showdown?: { playerId: string }[];
  communityCards?: unknown[];
};
export type ReportQuery = {
  player: string;
  start: number;
  end: number;
  format: 'cash' | 'tournament';
  gameType: 'all' | 'texas_holdem' | 'omaha';
  scope: 'standard' | 'club' | 'all';
  interval: 'day' | 'week' | 'month';
};

function aggression() {
  return { bets: 0, raises: 0, calls: 0, checks: 0, folds: 0 };
}
function counts() {
  return {
    ...aggression(),
    handsPlayed: 0,
    handsWon: 0,
    netChips: 0,
    netBigBlinds: 0,
    trackedHands: 0,
    vpipHands: 0,
    pfrHands: 0,
    flopsSeen: 0,
    showdowns: 0,
    showdownWins: 0,
  };
}
type Counts = ReturnType<typeof counts>;
type Aggression = ReturnType<typeof aggression>;
function add<K extends string>(target: Record<K, number>, delta: Record<K, number>) {
  for (const key of Object.keys(delta) as K[]) target[key] += delta[key];
}
function blank() {
  return {
    positions: {} as Record<string, Counts>,
    flop: aggression(),
    turn: aggression(),
    river: aggression(),
  };
}
type Segment = ReturnType<typeof blank>;
export type Day = Record<string, Segment>;

// Use the original dealt ring. Empty chairs, spectators and subsequent
// moves between tournament tables must not shift anyone's position.
export function position(h: CompletedHand, id: string) {
  if (id === h.dealerId) return h.players.length === 2 ? 'BTN/SB' : 'BTN';
  if (id === h.smallBlindId) return 'SB';
  if (id === h.bigBlindId) return 'BB';
  const ring = h.players.slice();
  if (
    !ring.every(p => Number.isInteger(p.seat)) ||
    new Set(ring.map(p => p.seat)).size !== ring.length
  )
    return 'Unknown';
  ring.sort((a, b) => a.seat! - b.seat!);
  const button = ring.findIndex(p => p.id === h.dealerId);
  if (button < 0) return 'Unknown';
  const ahead = (button - ring.findIndex(p => p.id === id) + ring.length) % ring.length;
  if (ahead === 1) return 'CO';
  if (ahead === 2) return 'HJ';
  if (ahead === 3 && ring.length >= 7) return 'LJ';
  const early = ring.length - ahead - 3;
  return early > 0 ? 'UTG+' + early : 'UTG';
}
function postflop(a: Action, responding: boolean): keyof Aggression | undefined {
  if (a.raised) return responding ? 'raises' : 'bets';
  if (a.chips > 0) return 'calls';
  if (a.action === 'fold') return 'folds';
  if (a.action === 'check') return 'checks';
  return undefined;
}

export function accumulate(day: Day, h: CompletedHand, id: string) {
  const seat = h.players.find(p => p.id === id);
  if (!seat || !(h.bigBlind > 0)) throw Error('Invalid hand receipt');
  const key = [h.format, h.gameType, h.clubId ? 'club' : 'standard'].join('/');
  const segment = (day[key] ??= blank());
  const c = (segment.positions[position(h, id)] ??= counts());
  const net = seat.award - seat.paid;
  c.handsPlayed++;
  c.handsWon += Number(seat.award > 0);
  c.netChips += net;
  c.netBigBlinds += net / h.bigBlind;
  // A partial action log cannot establish an accurate denominator.
  if (h.truncated || !Array.isArray(h.actions)) return;
  c.trackedHands++;
  let voluntary = false,
    raised = false,
    folded = false;
  const opened = new Set<Street>();
  for (const a of h.actions) {
    if (a.phase === 'pre_flop') {
      if (a.playerId === id) {
        folded ||= a.action === 'fold';
        voluntary ||= !a.automatic && a.chips > 0;
        raised ||= !a.automatic && a.raised;
      }
      continue;
    }
    const street = a.phase as Street;
    if (!streets.includes(street)) continue;
    if (a.playerId === id && !a.automatic) {
      const action = postflop(a, opened.has(street));
      if (action) {
        c[action]++;
        segment[street][action]++;
      }
    }
    if (a.raised) opened.add(street);
  }
  c.vpipHands += Number(voluntary);
  c.pfrHands += Number(raised);
  if (!folded && (h.communityCards?.length ?? 0) >= 3) c.flopsSeen++;
  if (h.showdown?.some(p => p.playerId === id)) {
    c.showdowns++;
    c.showdownWins += Number(seat.award > 0);
  }
}
function round(n: number) {
  return Math.round(n * 100) / 100;
}
function pct(n: number, d: number) {
  return d ? round((100 * n) / d) : null;
}
function aggressionRates(c: Aggression) {
  const aggressive = c.bets + c.raises;
  return {
    aggressionFactor: c.calls ? round(aggressive / c.calls) : null,
    aggressionFrequency: pct(aggressive, aggressive + c.calls + c.folds),
  };
}
function metrics(c: Counts) {
  return {
    ...c,
    netBigBlinds: round(c.netBigBlinds),
    ...aggressionRates(c),
    handsWonPercent: pct(c.handsWon, c.handsPlayed),
    bigBlindsPer100: pct(c.netBigBlinds, c.handsPlayed),
    vpip: pct(c.vpipHands, c.trackedHands),
    pfr: pct(c.pfrHands, c.trackedHands),
    wentToShowdown: pct(c.showdowns, c.flopsSeen),
    wonAtShowdown: pct(c.showdownWins, c.showdowns),
  };
}
const utc = (day: number) => new Date(day * dayMs).toISOString().slice(0, 10);
function period(day: number, interval: ReportQuery['interval']) {
  const date = new Date(day * dayMs);
  if (interval === 'week') return day - ((date.getUTCDay() + 6) % 7);
  if (interval === 'month') return day - date.getUTCDate() + 1;
  return day;
}

function aggregate(all: Segment, bucket: Counts, day: Day, q: ReportQuery) {
  for (const [key, part] of Object.entries(day)) {
    const [format, variant, scope] = key.split('/');
    if (
      format !== q.format ||
      (q.gameType !== 'all' && q.gameType !== variant) ||
      (q.scope !== 'all' && q.scope !== scope)
    )
      continue;
    for (const [label, c] of Object.entries(part.positions)) {
      add((all.positions[label] ??= counts()), c);
      add(bucket, c);
    }
    for (const street of streets) add(all[street], part[street]);
  }
}

export function buildReport(q: ReportQuery, days: Map<number, Day>) {
  const all = blank(),
    total = counts();
  const buckets = new Map<number, { end: number; values: Counts }>();
  for (let d = q.start; d <= q.end; d++) {
    const key = Math.max(q.start, period(d, q.interval));
    const b = buckets.get(key) ?? { end: d, values: counts() };
    b.end = d;
    aggregate(all, b.values, days.get(d) ?? {}, q);
    buckets.set(key, b);
  }
  const trends = [...buckets].map(([start, b]) => {
    add(total, b.values);
    return {
      startDate: utc(start),
      endDate: utc(b.end),
      ...metrics(b.values),
      cumulativeNetChips: total.netChips,
      cumulativeNetBigBlinds: round(total.netBigBlinds),
    };
  });
  return {
    version: 1,
    format: q.format,
    gameType: q.gameType,
    scope: q.scope,
    interval: q.interval,
    startDate: utc(q.start),
    endDate: utc(q.end),
    summary: metrics(total),
    positions: Object.entries(all.positions)
      .sort(([a], [b]) => positionOrder.indexOf(a) - positionOrder.indexOf(b))
      .map(([position, c]) => ({ position, ...metrics(c) })),
    streets: streets.map(street => ({ street, ...all[street], ...aggressionRates(all[street]) })),
    trends,
  };
}

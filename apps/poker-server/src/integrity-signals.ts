import { z } from 'zod';

const threshold = (min: number, max: number) => z.number().int().min(min).max(max);
export const policy = z
  .object({
    minimumLossBB: threshold(5, 200),
    repeatedFolds: threshold(2, 30),
    coordinatedHands: threshold(2, 30),
    timingHands: threshold(12, 50),
    timingSpreadMs: threshold(5, 100),
    farmingHands: threshold(12, 100),
    alertScore: threshold(20, 100),
  })
  .strict();
export type Rules = z.infer<typeof policy>;
export const defaults: Rules = {
  minimumLossBB: 10,
  repeatedFolds: 3,
  coordinatedHands: 3,
  timingHands: 20,
  timingSpreadMs: 40,
  farmingHands: 20,
  alertScore: 60,
};
type Action = {
  playerId: string;
  action: string;
  automatic: boolean;
  phase: string;
  raised: boolean;
  decisionMs?: number;
};
type Player = { id: string; paid: number; award: number };
export type Hand = {
  gameId: string;
  tableId: string;
  clubId?: string;
  format: string;
  bigBlind: number;
  completedAt: number;
  durationMs?: number;
  players: Player[];
  actions: Action[];
  truncated?: boolean;
};
type Sample = { game: string; at: number };
type Pool = 'cash' | 'club' | 'tournament' | 'league';
type Context = { pool: Pool; scope: string };
type Sequence = Context & {
  first: string;
  second: string;
  n: number;
  examples: Sample[];
  loss: number;
};
type Signal = Context & {
  kind: 'large-folds' | 'coordinated-raises' | 'regular-timing' | 'rapid-folds';
  points: number;
  related: string | null;
  summary: string;
  examples: Sample[];
};
type Finding = {
  playerId: string;
  score: number;
  signals: Signal[];
  latest: number;
  alert: boolean;
};
type Timing = Sample & { ms: number; action: string; pool: Pool; scope: string };
function sequence(map: Map<string, Sequence>, first: string, second: string, ctx: Context) {
  const key = [first, second, ctx.pool, ctx.scope].join('/');
  let seq = map.get(key);
  if (!seq) {
    seq = { first, second, ...ctx, n: 0, examples: [], loss: 0 };
    map.set(key, seq);
  }
  return seq;
}
function add(seq: Sequence, h: Hand, loss = 0) {
  seq.n++;
  seq.loss += loss;
  if (seq.examples.length < 4) seq.examples.push({ game: h.gameId, at: h.completedAt });
}

function bets(
  h: Hand,
  winner: Player,
  ctx: Context,
  dumps: Map<string, Sequence>,
  raises: Map<string, Sequence>,
  rules: Rules
) {
  // Only an uncontested heads-up loss has a single attributable recipient.
  // Refunds have already been excluded from paid.
  for (const p of h.players) {
    if (p === winner || p.award !== 0) continue;
    const fold = h.actions.findIndex(
      a => a.playerId === p.id && !a.automatic && a.action === 'fold'
    );
    if (fold < 0) continue;
    const lost = p.paid / h.bigBlind;
    if (h.players.length === 2) {
      if (lost >= rules.minimumLossBB) add(sequence(dumps, p.id, winner.id, ctx), h, lost);
      continue;
    }
    // A raises, a third seat commits chips, B re-raises on that street,
    // A folds to B, and B takes the whole pot. Do not infer chip transfers.
    const street = h.actions[fold]!.phase;
    const earlier = h.actions.slice(0, fold).filter(a => a.phase === street && !a.automatic);
    const last = earlier.filter(a => a.raised).at(-1);
    if (last?.playerId !== winner.id) continue;
    const open = earlier.findIndex(a => a.playerId === p.id && a.raised);
    if (open < 0) continue;
    const third = earlier
      .slice(open + 1, earlier.indexOf(last))
      .some(
        a => a.playerId !== p.id && a.playerId !== winner.id && (a.raised || a.action === 'call')
      );
    if (third) add(sequence(raises, p.id, winner.id, ctx), h);
  }
}

function scoreTiming(samples: Timing[], rules: Rules): Signal | undefined {
  if (samples.length < rules.timingHands) return;
  // One sample per hand, across at least two decisions. A fixed-width
  // interval must cover at least 90% of the most recent eligible hands.
  const ordered = [...samples].sort((a, b) => a.ms - b.ms);
  let start = 0,
    best = 0,
    first = 0;
  for (const [i, s] of ordered.entries()) {
    while (s.ms - ordered[start]!.ms > rules.timingSpreadMs) start++;
    if (i - start + 1 > best) {
      first = start;
      best = i - start + 1;
    }
  }
  if (best < rules.timingHands || best < samples.length * 0.9) return;
  const cluster = ordered.slice(first, first + best);
  if (new Set(cluster.map(x => x.action)).size < 2) return;
  const latest = cluster.slice().sort((a, b) => b.at - a.at);
  const x = latest[0]!;
  return {
    kind: 'regular-timing',
    points: 40,
    pool: x.pool,
    scope: x.scope,
    related: null,
    summary:
      best +
      ' of ' +
      samples.length +
      ' first decisions within ' +
      cluster[0]!.ms +
      '–' +
      cluster.at(-1)!.ms +
      ' ms across games',
    examples: latest.slice(0, 4).map(({ game, at }) => ({ game, at })),
  };
}

function rank(rules: Rules) {
  const players = new Map<string, Finding>();
  function flag(id: string, s: Signal) {
    const row: Finding = players.get(id) ?? {
      playerId: id,
      score: 0,
      signals: [],
      latest: 0,
      alert: false,
    };
    // Repeated opponents cannot inflate the score for a single signal family.
    if (!row.signals.some(x => x.kind === s.kind)) row.score = Math.min(100, row.score + s.points);
    row.latest = Math.max(row.latest, s.examples[0]!.at);
    row.alert = row.score >= rules.alertScore;
    row.signals.push(s);
    players.set(id, row);
  }
  return {
    flag,
    finish: () =>
      [...players.values()].sort(
        (a, b) => b.score - a.score || b.latest - a.latest || a.playerId.localeCompare(b.playerId)
      ),
  };
}

// The source is a descending, unique game stream. No private cards, wallet
// movements, device fingerprints or player-submitted claims enter a score.
export function analyze(
  hands: Iterable<Hand>,
  rules: Rules,
  season: (table: string) => string | undefined
) {
  const dumps = new Map<string, Sequence>(),
    raises = new Map<string, Sequence>(),
    fast = new Map<string, Sequence>();
  const clocks = new Map<string, Timing[]>(),
    counts = new Map<string, number>();
  const totals = { cash: 0, club: 0, tournament: 0, league: 0, incomplete: 0, timedDecisions: 0 };
  const { flag, finish } = rank(rules);
  for (const h of hands) {
    if (
      !h.players?.length ||
      h.players.length > 10 ||
      !Array.isArray(h.actions) ||
      !(h.bigBlind > 0) ||
      h.truncated
    ) {
      totals.incomplete++;
      continue;
    }
    const league = h.format === 'tournament' ? season(h.tableId) : undefined;
    const pool = league
      ? 'league'
      : h.format === 'tournament'
        ? 'tournament'
        : h.clubId
          ? 'club'
          : 'cash';
    const ctx: Context = { pool, scope: league ?? h.clubId ?? '' };
    totals[pool]++;
    const seen = new Set<string>();
    for (const a of h.actions) {
      if (a.automatic || a.decisionMs === undefined || seen.has(a.playerId)) continue;
      seen.add(a.playerId);
      totals.timedDecisions++;
      const samples = clocks.get(a.playerId) ?? [];
      if (samples.length < 50)
        samples.push({
          ...ctx,
          game: h.gameId,
          at: h.completedAt,
          ms: a.decisionMs,
          action: a.action,
        });
      clocks.set(a.playerId, samples);
    }
    const paid = h.players.filter(p => p.award > 0);
    if (paid.length === 1) bets(h, paid[0]!, ctx, dumps, raises, rules);
    if (h.format !== 'cash' || h.players.length !== 2) continue;
    const [first, second] = h.players.map(p => p.id).sort() as [string, string];
    const seq = sequence(fast, first, second, ctx);
    const key = first + '/' + second + '/' + ctx.scope;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const a = h.actions[0];
    if (
      h.actions.length === 1 &&
      a &&
      !a.automatic &&
      a.action === 'fold' &&
      a.phase === 'pre_flop' &&
      h.durationMs !== undefined &&
      h.durationMs > 0 &&
      h.durationMs <= 4000
    )
      add(seq, h);
  }
  for (const s of dumps.values()) {
    if (s.n < rules.repeatedFolds) continue;
    flag(s.first, {
      kind: 'large-folds',
      points: 65,
      related: s.second,
      pool: s.pool,
      scope: s.scope,
      summary:
        s.n + ' large heads-up folds losing ' + s.loss.toFixed(1) + ' BB to the same opponent',
      examples: s.examples,
    });
  }
  for (const s of raises.values()) {
    if (s.n < rules.coordinatedHands) continue;
    for (const id of [s.first, s.second])
      flag(id, {
        kind: 'coordinated-raises',
        points: 60,
        related: id === s.first ? s.second : s.first,
        pool: s.pool,
        scope: s.scope,
        summary:
          s.n +
          ' repeated raise, third-party call or raise, re-raise and fold sequences as ' +
          (id === s.first ? 'opener' : 'winner'),
        examples: s.examples,
      });
  }
  for (const s of fast.values()) {
    const total = counts.get(s.first + '/' + s.second + '/' + s.scope)!;
    if (s.n < rules.farmingHands || s.n < total * 0.9) continue;
    for (const id of [s.first, s.second])
      flag(id, {
        kind: 'rapid-folds',
        points: 35,
        related: id === s.first ? s.second : s.first,
        pool: s.pool,
        scope: s.scope,
        summary:
          s.n +
          ' of ' +
          total +
          ' heads-up cash hands ended in a single manual fold within 4 seconds',
        examples: s.examples,
      });
  }
  for (const [id, samples] of clocks) {
    const signal = scoreTiming(samples, rules);
    if (signal) flag(id, signal);
  }
  return { totals, findings: finish() };
}

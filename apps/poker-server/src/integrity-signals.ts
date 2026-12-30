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
  showdown?: { playerId: string }[];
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
  kind:
    | 'large-folds'
    | 'coordinated-raises'
    | 'regular-timing'
    | 'rapid-folds'
    | 'directed-showdowns'
    | 'alternating-raises'
    | 'paired-timing'
    | 'action-timing';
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
  if (best < rules.timingHands || best < samples.length * 0.9) {
    // A fixed delay per button can be missed by a single moving window.
    const actions = [...new Set(samples.map(s => s.action))];
    if (actions.length !== 2) return;
    const bands = actions.map(action => ordered.filter(s => s.action === action));
    if (
      bands.some(
        b => b.length < samples.length / 3 || b.at(-1)!.ms - b[0]!.ms > rules.timingSpreadMs
      ) ||
      Math.abs(bands[0]![0]!.ms - bands[1]![0]!.ms) < 200
    )
      return;
    const x = samples[0]!;
    return {
      kind: 'action-timing',
      points: 40,
      related: null,
      pool: x.pool,
      scope: x.scope,
      summary:
        samples.length +
        ' decisions with two distinct delays by action, ' +
        bands.map(b => b[0]!.action + ' ' + b[0]!.ms + '–' + b.at(-1)!.ms + ' ms').join(', '),
      examples: bands
        .flatMap(b => b.slice(0, 2))
        .sort((a, b) => b.at - a.at)
        .map(({ game, at }) => ({ game, at })),
    };
  }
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
  const transfers = new Map<string, Sequence>();
  const paired = new Map<
    string,
    (Sample & { table: string; action: string; ms: number; match: boolean })[]
  >();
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
      const clockKey = [a.playerId, pool, ctx.scope].join('/');
      const samples = clocks.get(clockKey) ?? [];
      if (samples.length < 50)
        samples.push({
          ...ctx,
          game: h.gameId,
          at: h.completedAt,
          ms: a.decisionMs,
          action: a.action,
        });
      clocks.set(clockKey, samples);
    }
    const paid = h.players.filter(p => p.award > 0);
    if (paid.length === 1) bets(h, paid[0]!, ctx, dumps, raises, rules);
    if (h.format !== 'cash' || h.players.length !== 2) continue;
    const [first, second] = h.players.map(p => p.id).sort() as [string, string];
    const seq = sequence(fast, first, second, ctx);
    const key = first + '/' + second + '/' + ctx.scope;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (!h.actions.some(a => a.automatic)) {
      const [left, right] = [first, second].map(id => h.actions.find(a => a.playerId === id));
      if (left?.decisionMs !== undefined && right?.decisionMs !== undefined) {
        const rows = paired.get(key) ?? [];
        if (rows.length < 50)
          rows.push({
            game: h.gameId,
            at: h.completedAt,
            table: h.tableId,
            action: left.action,
            ms: left.decisionMs,
            match:
              left.action === right.action &&
              Math.abs(left.decisionMs - right.decisionMs) <= rules.timingSpreadMs,
          });
        paired.set(key, rows);
      }
      const winner = paid[0],
        loser = h.players.find(p => p.award === 0);
      if (
        paid.length === 1 &&
        winner &&
        loser &&
        h.showdown?.length === 2 &&
        [first, second].every(id => h.showdown!.some(p => p.playerId === id)) &&
        winner.award === winner.paid + loser.paid &&
        loser.paid >= rules.minimumLossBB * h.bigBlind &&
        h.actions.some(
          a => a.playerId === loser.id && ['call', 'all_in', 'all-in', 'allin'].includes(a.action)
        )
      )
        add(sequence(transfers, loser.id, winner.id, ctx), h, loser.paid / h.bigBlind);
    }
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
  const reverse = (map: Map<string, Sequence>, s: Sequence) =>
    map.get([s.second, s.first, s.pool, s.scope].join('/'));
  for (const s of transfers.values()) {
    const other = reverse(transfers, s)?.n ?? 0;
    if (s.n < Math.max(6, rules.repeatedFolds) || s.n < 0.9 * (s.n + other)) continue;
    for (const id of [s.first, s.second])
      flag(id, {
        kind: 'directed-showdowns',
        points: 45,
        related: id === s.first ? s.second : s.first,
        pool: s.pool,
        scope: s.scope,
        examples: s.examples,
        summary:
          s.n +
          ' of ' +
          (s.n + other) +
          ' large heads-up showdowns, ' +
          s.loss.toFixed(1) +
          ' BB ' +
          (id === s.first ? 'lost to' : 'won from') +
          ' the same opponent',
      });
  }
  for (const s of raises.values()) {
    const r = reverse(raises, s);
    if (
      r &&
      s.first < s.second &&
      Math.min(s.n, r.n) >= 2 &&
      s.n + r.n >= Math.max(4, rules.coordinatedHands) &&
      Math.max(s.n, r.n) < rules.coordinatedHands
    ) {
      for (const id of [s.first, s.second])
        flag(id, {
          kind: 'alternating-raises',
          points: 60,
          related: id === s.first ? s.second : s.first,
          pool: s.pool,
          scope: s.scope,
          examples: [...s.examples.slice(0, 2), ...r.examples.slice(0, 2)].sort(
            (a, b) => b.at - a.at
          ),
          summary:
            s.n + r.n + ' coordinated raise sequences with the opener and winner switching roles',
        });
    }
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
    const key = s.first + '/' + s.second + '/' + s.scope;
    const total = counts.get(key)!;
    const rows = paired.get(key) ?? [],
      matches = rows.filter(r => r.match);
    const times = matches.map(r => r.ms);
    if (
      matches.length >= rules.timingHands &&
      matches.length >= rows.length * 0.9 &&
      new Set(matches.map(r => r.table)).size >= 2 &&
      new Set(matches.map(r => r.action)).size >= 2 &&
      Math.max(...times) - Math.min(...times) >= 500
    ) {
      for (const id of [s.first, s.second])
        flag(id, {
          kind: 'paired-timing',
          points: 35,
          related: id === s.first ? s.second : s.first,
          pool: s.pool,
          scope: s.scope,
          examples: matches.slice(0, 4).map(({ game, at }) => ({ game, at })),
          summary:
            matches.length +
            ' of ' +
            rows.length +
            ' paired first actions and latencies across multiple tables',
        });
    }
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
    if (signal) flag(id.split('/')[0]!, signal);
  }
  return { totals, findings: finish() };
}

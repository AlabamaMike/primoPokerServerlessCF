import {
  fitsTable,
  launchError,
  readLaunch,
  type MatchTerms,
  type TableSummary,
} from '@primo-poker/persistence';
import { failure, success } from './cases';
import {
  MatchPool,
  free,
  minute,
  pick,
  publicTable,
  rank,
  sameRules,
  type Ticket,
  type Job,
} from './match-pool';

type Env = { GAME_TABLES: DurableObjectNamespace; DB: D1Database };
type SeatStatus = {
  enabled: boolean | null;
  state: 'seated' | 'awaiting_arrival' | 'disconnected' | 'absent' | 'unknown';
  seatIndex: number | null;
  expiresAt: number | null;
};
type Input = {
  idempotencyKey?: string;
  ticketId?: string;
  tableId?: string;
  enabled?: boolean;
  startsAt?: number;
  preferences?: Partial<MatchTerms>;
};
type Dependencies = {
  wake: (at: number) => Promise<void>;
  defer: (p: Promise<unknown>) => void;
  refresh: (player: string) => Promise<void>;
  notice: (
    player: string,
    kind: string,
    room: string,
    details: Record<string, unknown>
  ) => Promise<void>;
};
const unavailable = () => failure(404, 'No compatible public cash table', 'NO_MATCH');
const conflict = () => failure(409, 'Refresh your matchmaking status', 'MATCH_CONFLICT');
const pending = () =>
  failure(409, 'Check the original table and wallet before trying again', 'MATCH_PENDING');
const publicJob = (j: Job) => ({
  id: j.key,
  tableId: j.room,
  sourceTableId: j.source,
  createdAt: j.created,
  ...(j.result
    ? JSON.parse(j.result)
    : { state: Date.now() - j.created >= minute ? 'unknown' : 'pending' }),
});

export class Matchmaker extends MatchPool {
  constructor(
    sql: SqlStorage,
    private env: Env,
    private tools: Dependencies
  ) {
    super(sql);
  }
  private wake() {
    const when = this.next(Date.now());
    if (when) this.tools.defer(this.tools.wake(when));
  }
  private offer(t: Ticket) {
    this.tools.defer(
      this.tools.notice(t.player, 'seat_offered', t.room!, {
        ticketId: t.id,
        expiresAt: t.deadline,
      })
    );
  }
  private pump(now: number) {
    for (const t of this.allocate(now)) this.offer(t);
  }
  private clean(now: number) {
    for (const t of this.expired(now))
      if (!t.room) this.changed(t.player);
      else this.tools.defer(this.tools.notice(t.player, 'offer_expired', t.room, { ticketId: t.id }));
  }
  private dispatch(room: string, route: string, player: string, data: object) {
    const ns = this.env.GAME_TABLES;
    return ns.get(ns.idFromName(room)).fetch('https://internal/' + route, {
      method: 'POST',
      headers: { 'X-Player-ID': player, 'X-Creator-ID': player },
      body: JSON.stringify(data),
    });
  }
  private receipt(job: Job, result: object) {
    const changed = this.sql.exec(
      'UPDATE mm_jobs SET result=? WHERE player=? AND key=? AND result IS NULL',
      JSON.stringify(result),
      job.player,
      job.key
    ).rowsWritten;
    // If the source seat never changed, a retry should not generate a move alert.
    if (changed && !job.source) this.changed(job.player);
    if (changed && job.source && 'state' in result && result.state !== 'cancelled') {
      this.tools.defer(
        this.tools.notice(job.player, 'table_move', job.room, {
          sourceTableId: job.source,
          ...result,
        })
      );
      if (result.state === 'seated')
        this.tools.defer(
          this.dispatch(job.source, 'match/notice', job.player, {
            tableId: job.room,
            ...result,
          }).then(r => r.body?.cancel())
        );
    }
  }
  private finish(player: string, key: string, room: string, seatIndex: number) {
    const job = this.job(player, key);
    if (job && !job.result && job.room === room)
      this.receipt(job, { state: 'seated', seatIndex, buyIn: JSON.parse(job.intent).terms.buyIn });
  }
  onListing(row: TableSummary) {
    if (!publicTable(row)) return;
    const active = this.sql
      .exec('SELECT 1 FROM mm_jobs WHERE room=? AND result IS NULL LIMIT 1', row.id)
      .toArray().length;
    const queued = this.sql.exec('SELECT 1 FROM mm_queue LIMIT 1').toArray().length;
    if (active || queued)
      for (const m of row.members ?? []) {
        if (active && m.key) this.finish(m.id, m.key, row.id, m.seat);
        if (queued)
          this.sql.exec(
            'DELETE FROM mm_queue WHERE player=? AND (target=? OR room=?)',
            m.id,
            row.id,
            row.id
          );
      }
    const now = Date.now();
    if (row.members?.[0]?.movable) {
      this.sql.exec('INSERT OR IGNORE INTO mm_solo VALUES(?,?)', row.id, now + 10000);
      this.wake();
    } else this.sql.exec('DELETE FROM mm_solo WHERE room=?', row.id);
    if (queued && row.playerCount < row.maxPlayers) {
      for (const t of this.allocate(now, row)) this.offer(t);
      this.wake();
    }
  }
  // The game object repeats this check while it serializes seat writes. A
  // direct join may take only capacity beyond committed offers and claims.
  admit({
    player,
    room,
    key,
    free: available,
  }: {
    player: string;
    room: string;
    key?: string;
    free: number;
  }) {
    const now = Date.now();
    if (
      this.sql
        .exec(
          'SELECT 1 FROM mm_queue WHERE deadline<=? OR (room IS NULL AND due<=?) LIMIT 1',
          now,
          now
        )
        .toArray().length
    ) {
      this.clean(now);
      this.pump(now);
      this.wake();
    }
    if (key) {
      const job = this.job(player, key);
      if (!job || job.room !== room || job.created <= now - minute || job.result)
        return new Response(null, { status: 409 });
    } else {
      const holds = this.sql
        .exec<{ n: number }>(
          `SELECT
       (SELECT count(*) FROM mm_queue WHERE room=? AND deadline>?) +
       (SELECT count(*) FROM mm_jobs WHERE room=? AND result IS NULL AND created>?) n`,
          room,
          now,
          room,
          now - minute
        )
        .one().n;
      if (available <= holds) return new Response(null, { status: 409 });
    }
    return new Response(null, { status: 204 });
  }
  private changed(player: string) {
    this.tools.defer(this.tools.refresh(player));
  }
  private async seatStatus(player: string, tableId: string): Promise<SeatStatus> {
    const empty = { enabled: null, seatIndex: null, expiresAt: null };
    if (!this.sql.exec('SELECT 1 FROM listings WHERE id=?', tableId).toArray().length)
      return { ...empty, state: 'absent' };
    try {
      const res = await this.dispatch(tableId, 'match/status', player, {});
      if (res.ok) {
        const seat = await res.json<SeatStatus>();
        // A table running the previous build may only report consent.
        if (seat.state) return seat;
        return { ...empty, enabled: seat.enabled, state: 'unknown' };
      }
    } catch {
      // An interrupted table read must not invalidate the historical receipt.
    }
    return { ...empty, state: 'unknown' };
  }
  private async snapshot(player: string, status?: { tableId?: string }) {
    const job = this.latest(player);
    const tableId = status && (status.tableId ?? job?.room);
    const seat = tableId ? await this.seatStatus(player, tableId) : null;
    const ticket = this.ticket(player);
    let current = null;
    if (ticket) {
      const state = ticket.room ? 'offered' : ticket.due > Date.now() ? 'scheduled' : 'waiting';
      const ahead = this.sql
        .exec<{ n: number }>(
          `SELECT count(*) n FROM mm_queue WHERE room IS NULL
       AND target IS ? AND (target IS NOT NULL OR terms=?) AND (due<? OR (due=? AND seq<?))`,
          ticket.target,
          ticket.terms,
          ticket.due,
          ticket.due,
          ticket.seq
        )
        .one().n;
      current = {
        ticketId: ticket.id,
        state,
        tableId: ticket.room ?? ticket.target,
        startsAt: ticket.due,
        expiresAt: ticket.deadline ?? ticket.expires,
        position: state === 'waiting' ? ahead + 1 : null,
        preferences: JSON.parse(ticket.terms),
      };
    }
    return success({
      consolidation: status?.tableId ? { tableId, enabled: seat?.enabled ?? null } : undefined,
      currentSeat: status ? (seat ? { tableId, state: seat.state, seatIndex: seat.seatIndex, expiresAt: seat.expiresAt } : null) : undefined,
      preferences: this.prefs(player),
      ticket: current,
      lastMatch: job ? publicJob(job) : null,
      serverTime: Date.now(),
    });
  }
  private replay(j: Job) {
    if (!j.result) return pending();
    const result = JSON.parse(j.result);
    return result.state === 'seated'
      ? success(publicJob(j))
      : failure(result.status, result.message, result.code);
  }
  private begin(
    player: string,
    key: string,
    room: string,
    source: string | null,
    terms: MatchTerms,
    fingerprint: string
  ) {
    const created = Date.now(),
      intent = JSON.stringify({ terms, fingerprint });
    this.sql.exec(
      'INSERT INTO mm_jobs VALUES(?,?,?,?,?,?,NULL)',
      player,
      key,
      room,
      source,
      intent,
      created
    );
    return { player, key, room, source, intent, created, result: null };
  }
  private async seat(j: Job, p: MatchTerms, username: string, requireOpponent = false) {
    try {
      const response = await this.dispatch(j.room, 'match/in', j.player, {
        ...p,
        username,
        key: j.key,
        source: j.source,
        requireOpponent,
      });
      if (response.ok) {
        const { position } = await response.json<{ position: { seat: number } }>();
        this.finish(j.player, j.key, j.room, position.seat);
      } else if (response.status < 500 || response.status === 503) {
        const err = await response.json<{ error?: string; code?: string }>();
        if (
          response.status === 503 &&
          !['FINANCIAL_FREEZE', 'MAINTENANCE'].includes(err.code ?? '')
        )
          return pending();
        this.receipt(j, {
          state: 'failed',
          status: response.status,
          code: err.code ?? 'MATCH_REJECTED',
          message: typeof err.error === 'string' ? err.error : 'Seat unavailable',
        });
      }
    } catch {
      // Keep the pinned destination. An ambiguous RPC must never fund a
      // second table. A later table publication can confirm this same claim.
    }
    return this.replay(this.job(j.player, j.key)!);
  }
  private busy(player: string, now: number) {
    return !!this.sql
      .exec(
        'SELECT 1 FROM mm_jobs WHERE player=? AND result IS NULL AND created>? LIMIT 1',
        player,
        now - minute
      )
      .toArray().length;
  }
  async request(player: string, action: string, body: Input) {
    const now = Date.now();
    if (!this.permit(player, now, action === 'status'))
      return failure(
        429,
        'Slow down',
        'RATE_LIMIT_EXCEEDED',
        undefined,
        Math.ceil((minute - (now % minute)) / 1000)
      );
    this.clean(now);
    this.pump(now);
    try {
      if (action === 'status') return this.snapshot(player, body);
      const prefs = this.prefs(player);
      const terms = {
        ...prefs,
        ...(action === 'preferences' ? body : body.preferences),
      } as MatchTerms;
      if (action === 'queue' && body.tableId) {
        const entry = this.sql
          .exec<{
            summary: string;
          }>('SELECT summary FROM listings WHERE id=? AND activity>=?', body.tableId, now - 86400000)
          .toArray()[0];
        const room: TableSummary | undefined = entry && JSON.parse(entry.summary);
        if (!room || !publicTable(room)) return unavailable();
        Object.assign(
          terms,
          {
            gameType: room.gameType,
            bettingStructure: room.bettingStructure,
            smallBlind: room.smallBlind,
            bigBlind: room.bigBlind,
            maxPlayers: room.maxPlayers,
          },
          body.preferences
        );
      }
      if (terms.bigBlind < terms.smallBlind || terms.buyIn < terms.bigBlind)
        return failure(400, 'Check blinds and buy-in', 'INVALID_MATCH_INPUT', 'buyIn');
      if (action === 'preferences') {
        this.sql.exec(
          'INSERT OR REPLACE INTO mm_preferences VALUES(?,?)',
          player,
          JSON.stringify(terms)
        );
        this.changed(player);
        return this.snapshot(player);
      }
      if (action === 'cancel') {
        const n = this.sql.exec(
          'DELETE FROM mm_queue WHERE player=? AND id=?',
          player,
          body.ticketId!
        ).rowsWritten;
        if (!n) return conflict();
        this.changed(player);
        this.pump(now);
        return this.snapshot(player);
      }
      if (action === 'consolidation') {
        const res = await this.dispatch(body.tableId!, 'match/consent', player, {
          enabled: body.enabled,
        });
        if (!res.ok) return res.status === 404 ? unavailable() : conflict();
        this.changed(player);
        return success({ tableId: body.tableId, enabled: body.enabled });
      }
      const key = body.idempotencyKey ?? body.ticketId;
      const fingerprint = JSON.stringify([action, body]);
      const existing = key && this.job(player, key);
      if (existing)
        return JSON.parse(existing.intent).fingerprint === fingerprint
          ? this.replay(existing)
          : conflict();
      const gate = launchError((await readLaunch(this.env.DB, player)).status, undefined, true);
      if (gate) return failure(gate.status, gate.message, gate.code);
      const username = await this.env.DB.prepare('SELECT username FROM players WHERE id=?')
        .bind(player)
        .first<string>('username');
      if (!username) return failure(401, 'Authentication required');
      // Other fetches can interleave at either D1 read. Recheck all claims.
      const at = Date.now();
      this.clean(at);
      this.pump(at);
      const retry = key && this.job(player, key);
      if (retry)
        return JSON.parse(retry.intent).fingerprint === fingerprint
          ? this.replay(retry)
          : conflict();
      if (this.busy(player, at)) return pending();
      const ticket = this.ticket(player);
      if (action === 'accept') {
        if (
          !ticket ||
          ticket.id !== body.ticketId ||
          !ticket.room ||
          !ticket.deadline ||
          ticket.deadline <= at
        )
          return conflict();
        const p = JSON.parse(ticket.terms);
        const j = this.begin(player, ticket.id, ticket.room, null, p, fingerprint);
        this.sql.exec('DELETE FROM mm_queue WHERE player=?', player);
        return this.seat(j, p, username);
      }
      if (ticket) return conflict();
      const rooms = this.listings(at);
      if (action === 'quick-seat') {
        const room = pick(rooms, this.counts(at), player, terms);
        if (!room?.playerCount) return unavailable();
        return this.seat(
          this.begin(player, key!, room.id, null, terms, fingerprint),
          terms,
          username,
          true
        );
      }
      if (action !== 'queue') return conflict();
      if (
        body.startsAt !== undefined &&
        (body.startsAt < now || body.startsAt > now + 7 * 86400000)
      )
        return failure(400, 'Schedule up to seven days ahead', 'INVALID_MATCH_INPUT', 'startsAt');
      if (body.tableId) {
        const target = rooms.find(r => r.id === body.tableId);
        if (!target) return unavailable();
        if (!fitsTable(target, terms) || target.members?.some(s => s.id === player))
          return conflict();
      }
      if (this.sql.exec('SELECT 1 FROM mm_queue LIMIT 1 OFFSET 999').toArray().length)
        return failure(409, 'Queue full', 'QUEUE_FULL');
      const start = body.startsAt ?? at;
      this.sql.exec(
        'INSERT INTO mm_queue(id,player,target,terms,due,expires) VALUES(?,?,?,?,?,?)',
        crypto.randomUUID(),
        player,
        body.tableId ?? null,
        JSON.stringify(terms),
        start,
        start + 30 * minute
      );
      this.pump(at);
      this.changed(player);
      if (!body.tableId && start <= at && !this.ticket(player)?.room)
        this.tools.defer(this.tools.wake(at + 100));
      return this.snapshot(player);
    } finally {
      this.wake();
    }
  }
  // Materialize a public cash table only when a compatible pair is ready.
  // Offers still require separate user acceptance. No unattended buy-ins.
  private async openPair(now: number) {
    const waiting = this.sql
      .exec<Ticket>(
        'SELECT * FROM mm_queue WHERE target IS NULL AND room IS NULL AND due<=? AND expires>? ORDER BY due,seq',
        now,
        now
      )
      .toArray();
    const first = new Map<string, Ticket>();
    for (const t of waiting) {
      const p: MatchTerms = JSON.parse(t.terms);
      const pool = JSON.stringify([
        p.gameType,
        p.bettingStructure,
        p.smallBlind,
        p.bigBlind,
        p.maxPlayers,
        p.buyIn,
      ]);
      const earlier = first.get(pool);
      if (!earlier) {
        first.set(pool, t);
        continue;
      }
      const id = crypto.randomUUID();
      const config = {
        id,
        name: 'Quick Seat ' + p.smallBlind + '/' + p.bigBlind,
        gameFormat: 'cash',
        gameType: p.gameType,
        bettingStructure: p.bettingStructure,
        smallBlind: p.smallBlind,
        bigBlind: p.bigBlind,
        maxPlayers: p.maxPlayers,
        minBuyIn: p.buyIn,
        maxBuyIn: p.buyIn,
        ante: 0,
        timeBank: 30,
        isPrivate: false,
      };
      const response = await this.dispatch(id, 'create', earlier.player, { config });
      await response.body?.cancel();
      return;
    }
  }
  private async combine(room: string) {
    const now = Date.now();
    const rooms = this.listings(now),
      a = rooms.find(r => r.id === room);
    const member = a?.members?.[0],
      moving = member?.movable;
    if (!a || !member || !moving || a.isActive || a.playerCount !== 1 || !a.timeBank) {
      this.sql.exec('DELETE FROM mm_solo WHERE room=?', room);
      return;
    }
    const player = member.id;
    if (this.busy(player, now) || this.ticket(player)) return;
    const counts = this.counts(now);
    if (counts.has(a.id)) return;
    const target = rooms.find(
      r =>
        r.playerCount > 0 &&
        r.id !== a.id &&
        (!r.members?.[0]?.movable || rank(r, a) < 0) &&
        sameRules(a, r) &&
        free(r, counts) > 0 &&
        !r.members?.some(m => m.id === player) &&
        !this.sql
          .exec(
            'SELECT 1 FROM mm_jobs WHERE source=? AND created>? AND result IS NULL',
            r.id,
            now - minute
          )
          .toArray().length
    );
    if (!target) return;
    const terms: MatchTerms = {
      gameType: a.gameType,
      bettingStructure: a.bettingStructure,
      smallBlind: a.smallBlind,
      bigBlind: a.bigBlind,
      maxPlayers: a.maxPlayers,
      buyIn: moving.chips,
      autoConsolidate: true,
    };
    if (!fitsTable(target, terms)) return;
    const j = this.begin(player, crypto.randomUUID(), target.id, a.id, terms, 'automatic');
    try {
      // The source checks its exact hold, connection, consent and stack
      // under lock. No destination debit until settlement is confirmed.
      const check = await this.dispatch(target.id, 'match/check', player, { ...terms, key: j.key });
      if (!check.ok) {
        this.receipt(j, {
          state: 'cancelled',
          code: 'SEAT_CHANGED',
          status: 409,
          message: 'Destination changed',
        });
        return;
      }
      const out = await this.dispatch(room, 'match/out', player, { ...terms, hold: moving.hold });
      if (!out.ok) {
        this.receipt(j, {
          state: 'cancelled',
          code: 'SEAT_CHANGED',
          status: 409,
          message: 'Move cancelled',
        });
        return;
      }
      const released = await out.json<{ settled: boolean; username: string }>();
      if (released.settled) await this.seat(j, terms, released.username);
    } catch {
      /* The source wallet journal owns recovery. Never reissue a move. */
    }
  }
  async alarm() {
    const now = Date.now();
    this.clean(now);
    this.pump(now);
    const rooms = this.sql
      .exec<{ room: string }>('SELECT room FROM mm_solo WHERE due<=? ORDER BY due LIMIT 4', now)
      .toArray();
    // Reserve a future wake before the first network call.
    for (const { room } of rooms)
      this.sql.exec('UPDATE mm_solo SET due=? WHERE room=?', now + 30000, room);
    this.wake();
    try {
      await this.openPair(now);
      for (const { room } of rooms) await this.combine(room);
    } finally {
      this.wake();
    }
  }
}

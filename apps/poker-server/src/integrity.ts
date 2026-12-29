import { analyze, defaults, type Hand, type Rules } from './integrity-signals';
import { rates } from './costs';

const windowMs = 7 * 86400000;
const capacity = 3000;
type Report = ReturnType<typeof analyze>;
type Snapshot = {
  checked: number;
  expires: number;
  through: number;
  sampled: number;
  limited: boolean;
  rules: Rules;
  revision: number;
  totals: Report['totals'];
  alerts: number;
  matches: number;
  meter: { reads: number; writes: number; newHands: number; estimatedUsdPer1000: number | null };
};
type Input = {
  mode: 'scheduled' | 'scan' | 'review' | 'policy';
  rules?: Rules;
  revision?: number;
  id?: string;
  limit?: number;
  offset?: number;
};
export function initializeReview(sql: SqlStorage) {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS integrity_review (slot INTEGER PRIMARY KEY, meta TEXT, findings TEXT)'
  );
}

function scan(sql: SqlStorage, now: number, previous: Snapshot | undefined, input: Input) {
  const rules = input.rules ?? previous?.rules ?? defaults;
  const revision = (previous?.revision ?? 0) + Number(!!input.rules);
  const high = sql.exec<{ seq: number }>('SELECT coalesce(max(rowid),0) seq FROM hands');
  const through = high.toArray()[0]!.seq;
  if (
    previous &&
    input.mode === 'scheduled' &&
    through === previous.through &&
    previous.expires > now
  )
    return;
  const seasons = new Map<string, string | undefined>();
  let reads = high.rowsRead;
  function season(table: string) {
    if (!seasons.has(table)) {
      const event = sql.exec<{ season: string | null }>(
        "SELECT json_extract(data,'$.seasonId') season FROM events WHERE id=?",
        table
      );
      seasons.set(table, event.toArray()[0]?.season ?? undefined);
      reads += event.rowsRead;
    }
    return seasons.get(table);
  }
  // Recompute the full bounded window. The watermark only avoids redundant
  // scans and apportions measured work, never decides eligibility.
  const cursor = sql.exec<{ data: string; played: number; seq: number }>(
    'SELECT data,played,rowid seq FROM hands WHERE played>=? ORDER BY played DESC,rowid DESC LIMIT ?',
    now - windowMs,
    capacity + 1
  );
  let sampled = 0,
    newHands = 0,
    limited = false,
    expires = now + windowMs;
  function* recent(): Generator<Hand> {
    for (const row of cursor) {
      if (sampled === capacity) {
        limited = true;
        break;
      }
      if (row.seq > (previous?.through ?? 0)) newHands++;
      sampled++;
      expires = row.played + windowMs + 1;
      yield JSON.parse(row.data);
    }
  }
  const { totals, findings } = analyze(recent(), rules, season);
  // One indexed metadata read, one row replacement and one DO call per
  // completed scan. Estimate at list price before account allowances.
  reads += cursor.rowsRead + 1;
  const writes = 1;
  const usd =
    (reads * rates.sqlReads[1] + writes * rates.sqlWrites[1] + rates.objectRequests[1]) / 1e6;
  const meter = {
    reads,
    writes,
    newHands,
    estimatedUsdPer1000: newHands ? (usd * 1000) / newHands : null,
  };
  const meta: Snapshot = {
    rules,
    revision,
    through,
    checked: now,
    expires,
    sampled,
    limited,
    totals,
    matches: findings.length,
    alerts: findings.filter(f => f.alert).length,
    meter,
  };
  // Stay below the SQL row limit even for an adversarially dense window.
  const rows = selectEvidence(findings);
  sql.exec(
    'INSERT OR REPLACE INTO integrity_review VALUES(1,?,?)',
    JSON.stringify(meta),
    JSON.stringify(rows)
  );
}
function selectEvidence(findings: Report['findings']) {
  return findings.slice(0, 300).map(f => {
    const kinds = new Set<string>();
    const signals = f.signals.filter(s => {
      if (kinds.has(s.kind)) return false;
      kinds.add(s.kind);
      return true;
    });
    return { ...f, signals, otherSignals: f.signals.length - signals.length };
  });
}

export function review(sql: SqlStorage, input: Input, now = Date.now()) {
  const read = () =>
    sql.exec<{ meta: string }>('SELECT meta FROM integrity_review WHERE slot=1').toArray()[0];
  const previous = read();
  const prior: Snapshot | undefined = previous ? JSON.parse(previous.meta) : undefined;
  if (input.mode === 'policy' && input.revision !== (prior?.revision ?? 0))
    return new Response(null, { status: 409 });
  if (input.mode !== 'review' || !prior) scan(sql, now, prior, input);
  if (input.mode === 'scheduled') return new Response(null, { status: 204 });
  const snapshot: Snapshot = JSON.parse(read()!.meta);
  const all: Report['findings'] = JSON.parse(
    sql
      .exec<{ findings: string }>('SELECT findings FROM integrity_review WHERE slot=1')
      .toArray()[0]!.findings
  );
  const visible = input.id
    ? all.filter(f => f.playerId === input.id || f.signals.some(s => s.related === input.id))
    : all;
  const offset = input.offset ?? 0;
  return Response.json({
    ...snapshot,
    retained: all.length,
    findings: visible.slice(offset, offset + (input.limit ?? 20)),
  });
}

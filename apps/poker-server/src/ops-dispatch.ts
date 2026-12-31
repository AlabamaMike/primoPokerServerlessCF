import categories from './incident-categories.json';
import { daily } from './ops-health';

type Kind = 'incident' | 'recovery' | 'summary' | 'verify';
export type Deliver = (
  address: string,
  kind: Kind,
  message: string
) => Promise<'accepted' | 'retry' | 'blocked' | 'uncertain'>;
type Snapshot = { created: number; alerts: string; summary: string };
const minute = 60000;
const active = `a.role='admin' AND (a.expires_at IS NULL OR a.expires_at>?) AND c.verified IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM players p WHERE p.email=c.address COLLATE NOCASE)`;
const topics = new Set(Object.values(categories));
const topicOf = (value: string) => (categories as Record<string, string>)[value] ?? 'service';
export function describeDay(d: Awaited<ReturnType<typeof daily>>) {
  const counts = d.traffic;
  return [
    d.date + ' UTC. ' + d.snapshots + ' snapshots, ' + d.missingHours + ' missing hours.',
    'Peak online ' +
      (d.peakPlayers ?? 'unknown') +
      ', funded seats ' +
      (d.peakSeats ?? 'unknown') +
      ', sockets ' +
      (d.peakSockets ?? 'unknown') +
      '.',
    'Estimated calls ' +
      (counts?.calls ?? 'unknown') +
      ', errors ' +
      (counts?.errors ?? 'unknown') +
      ', sampled hours ' +
      (counts?.hours ?? 0) +
      '.',
    'Incident hours by alert (may overlap) ' +
      (d.incidents.map(x => x.alert + ' (' + x.hours + ')').join(', ') || 'none recorded') +
      '.',
    'Last monthly forecast ' +
      (d.forecast == null ? 'unavailable' : 'USD ' + d.forecast.toFixed(2)) +
      '.',
  ].join('\n');
}
// Each topic changes only on a fresh observation. Stale evidence cannot resolve an incident.
export async function scheduleStaff(
  db: D1Database,
  now: number,
  row: Snapshot | null,
  only?: string
) {
  const targets = await db
    .prepare(
      `SELECT c.staff FROM ops_contacts c JOIN staff_accounts a ON a.id=c.staff WHERE ${active} AND (? IS NULL OR c.staff=?)`
    )
    .bind(now, only ?? null, only ?? null)
    .all<{ staff: string }>();
  if (!targets.results.length) return;
  const day = await daily(db, now);
  const fresh = !!row && row.created <= now && now - row.created <= 90 * minute;
  const selected: string[] = fresh ? (JSON.parse(row.summary).notifications ?? [...topics]) : [];
  const alerts: string[] = fresh ? JSON.parse(row.alerts) : [];
  const stamp = fresh ? row.created : now;
  for (const { staff } of targets.results) {
    const add = (topic: string, kind: Kind, message: string) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO ops_dispatch(staff,event,topic,stamp,kind,message,updated)
    SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM ops_contacts WHERE staff=? AND verified IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM (SELECT stamp,kind FROM ops_dispatch WHERE staff=? AND topic=? ORDER BY stamp DESC LIMIT 1)
      WHERE stamp>=? OR kind=?)
    AND (?!='recovery' OR EXISTS(SELECT 1 FROM ops_dispatch WHERE staff=? AND topic=?))`
        )
        .bind(
          staff,
          topic + '-' + stamp,
          topic,
          stamp,
          kind,
          message,
          now,
          staff,
          staff,
          topic,
          stamp,
          kind,
          kind,
          staff,
          topic
        );
    const rows = [
      db
        .prepare(
          `INSERT OR IGNORE INTO ops_dispatch(staff,event,topic,stamp,kind,message,updated)
   SELECT ?,?,'daily',?,'summary',?,? WHERE EXISTS(SELECT 1 FROM ops_contacts WHERE staff=? AND verified IS NOT NULL)`
        )
        .bind(staff, 'daily-' + day.date, now, describeDay(day), now, staff),
    ];
    rows.push(
      add(
        'snapshot',
        fresh ? 'recovery' : 'incident',
        fresh ? 'Hourly monitoring has resumed.' : 'Hourly monitoring is missing or stale.'
      )
    );
    if (fresh)
      for (const topic of topics) {
        if (!selected.includes(topic)) continue;
        const issues = alerts.filter(x => topicOf(x) === topic);
        rows.push(
          add(
            topic,
            issues.length ? 'incident' : 'recovery',
            issues.length ? issues.join('\n') : 'Checks recovered for ' + topic + '.'
          )
        );
      }
    await db.batch(rows);
  }
}
export async function deliverPending(db: D1Database, now: number, deliver: Deliver, only?: string) {
  // A missing acknowledgment is ambiguous. Never automatically resend a claimed message.
  await db
    .prepare(
      "UPDATE ops_dispatch SET state='uncertain' WHERE state='sending' AND updated<? AND (? IS NULL OR staff=?)"
    )
    .bind(now - 15 * minute, only ?? null, only ?? null)
    .run();
  const jobs = await db
    .prepare(
      `SELECT staff,event FROM ops_dispatch WHERE state IN ('queued','retry') AND updated<=? AND (? IS NULL OR staff=?)
    AND (topic='daily' OR NOT EXISTS(SELECT 1 FROM ops_dispatch d WHERE d.staff=ops_dispatch.staff AND d.topic=ops_dispatch.topic AND d.stamp>ops_dispatch.stamp))
    ORDER BY updated LIMIT 20`
    )
    .bind(now, only ?? null, only ?? null)
    .all<{ staff: string; event: string }>();
  for (const { staff, event } of jobs.results) {
    const job = await db
      .prepare(
        `UPDATE ops_dispatch SET state='sending',updated=?,attempts=attempts+1
   WHERE staff=? AND event=? AND state IN ('queued','retry') AND updated<=? AND attempts<3
   AND EXISTS(SELECT 1 FROM ops_contacts c JOIN staff_accounts a ON a.id=c.staff WHERE c.staff=? AND ${active})
   AND (topic='daily' OR NOT EXISTS(SELECT 1 FROM ops_dispatch d WHERE d.staff=ops_dispatch.staff AND d.topic=ops_dispatch.topic AND d.stamp>ops_dispatch.stamp))
   RETURNING kind,message,attempts,(SELECT address FROM ops_contacts WHERE staff=?) address`
      )
      .bind(now, staff, event, now, staff, now, staff)
      .first<{ kind: Kind; message: string; attempts: number; address: string }>();
    if (!job) continue;
    const status = await deliver(job.address, job.kind, job.message).catch(() => 'uncertain');
    const state = status === 'retry' && job.attempts >= 3 ? 'failed' : status;
    await db
      .prepare(
        "UPDATE ops_dispatch SET state=?,updated=? WHERE staff=? AND event=? AND state='sending'"
      )
      .bind(state, state === 'retry' ? now + 10 * minute : now, staff, event)
      .run();
  }
}

type Provider = {
  sent: number;
  delivered: number;
  deliveryFailed: number;
  rejected: number;
  spamRejected: number;
  accountSent: number;
  other: number;
};
export async function mailReport(db: D1Database, start: number, end: number, now: number) {
  const day = (n: number) => new Date(n).toISOString().slice(0, 10);
  const [local, remote, recent] = await Promise.all([
    db
      .prepare(
        `SELECT date(hour*3600,'unixepoch') day,kind,outcome,sum(volume) volume,max(updated) updated
        FROM mail_events WHERE hour>=? AND hour<? GROUP BY day,kind,outcome ORDER BY day DESC,kind,outcome`
      )
      .bind(start / 3600000, end / 3600000)
      .all<{ day: string; kind: string; outcome: string; volume: number; updated: number }>(),
    db
      .prepare(
        'SELECT day,collected,summary FROM mail_provider WHERE day>=? AND day<? ORDER BY day DESC'
      )
      .bind(day(start), day(end))
      .all<{ day: string; collected: number; summary: string }>(),
    db
      .prepare(
        "SELECT sum(volume) n FROM mail_events WHERE hour>=? AND outcome IN ('failed','blocked','limited')"
      )
      .bind(Math.floor(now / 3600000) - 1)
      .first<number>('n'),
  ]);
  const daily = remote.results.map(r => ({ day: r.day, ...(JSON.parse(r.summary) as Provider) }));
  const accepted = local.results
    .filter(x => x.outcome === 'accepted')
    .reduce((n, x) => n + x.volume, 0);
  const collected = remote.results.length
    ? Math.max(...remote.results.map(r => r.collected))
    : null;
  const providerFailures = daily
    .filter(r => r.day >= day(now - 86400000))
    .reduce((n, r) => n + r.deliveryFailed + r.spamRejected, 0);
  return {
    accepted,
    local: local.results,
    daily,
    collected,
    recentFailures: recent ?? 0,
    providerFailures,
  };
}

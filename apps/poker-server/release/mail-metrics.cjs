// Poll a rolling interval to include deferred bounces. Store only daily totals.
function summarize(rows, start, end) {
  const days = {},
    terminal = {};
  for (let t = Date.parse(start); t <= Date.parse(end); t += 86400000)
    days[new Date(t).toISOString().slice(0, 10)] = {
      sent: 0,
      delivered: 0,
      deliveryFailed: 0,
      rejected: 0,
      spamRejected: 0,
      other: 0,
      accountSent: 0,
    };
  if (!Array.isArray(rows) || rows.length >= 10000) throw Error('Email analytics incomplete');
  for (const {
    count,
    dimensions: { date, status, sendingDomain },
  } of rows) {
    const entry = days[date];
    if (!entry || !Number.isSafeInteger(count) || count < 0)
      throw Error('Unexpected email aggregate');
    if (status === 'sent') entry.accountSent += count;
    if (status === 'delivered' || status === 'deliveryFailed')
      terminal[date] = (terminal[date] ?? 0) + count;
    if (sendingDomain !== 'mail.primopoker.club') continue;
    const key = ['sent', 'delivered', 'deliveryFailed', 'rejected', 'spamRejected'].includes(status)
      ? status
      : 'other';
    entry[key] += count;
  }
  // Cloudflare can report only the final disposition for a message.
  for (const [date, n] of Object.entries(terminal))
    days[date].accountSent = Math.max(n, days[date].accountSent);
  return days;
}
async function syncMail(request, account, stage, now = Date.now()) {
  const base = '/accounts/' + account;
  const target = async staging => {
    const { bindings } = (
      await request({
        method: 'GET',
        path:
          base + '/workers/scripts/primo-poker-server' + (staging ? '-staging' : '') + '/settings',
      })
    ).result;
    const db = bindings.find(x => x.name === 'DB' && x.type === 'd1')?.id;
    if (
      !db ||
      bindings.find(x => x.name === 'ENVIRONMENT')?.text !== (staging ? 'staging' : 'production')
    )
      throw Error('Email database unavailable');
    return db;
  };
  const db = await target(stage);
  if (db === (await target(!stage))) throw Error('Shared email database');
  const start = new Date(now - 3 * 86400000).toISOString().slice(0, 10),
    end = new Date(now).toISOString().slice(0, 10);
  const query = `query Mail($id:String!,$start:Date!,$end:Date!){ viewer { accounts(filter:{accountTag:$id}){
   emailSendingAdaptiveGroups(limit:10000,filter:{date_geq:$start,date_leq:$end}){count dimensions{date sendingDomain status}}
 } } }`;
  const r = await request({
    method: 'POST',
    path: '/graphql',
    body: { query, variables: { id: account, start, end } },
  });
  if (r.errors?.length) throw Error('Email analytics unavailable');
  const days = summarize(r.data?.viewer?.accounts?.[0]?.emailSendingAdaptiveGroups, start, end);
  const resp = await request({
    method: 'POST',
    path: base + '/d1/database/' + db + '/query',
    body: {
      sql: `INSERT INTO mail_provider(day,collected,summary) VALUES (?,?,?),(?,?,?),(?,?,?),(?,?,?)
   ON CONFLICT(day) DO UPDATE SET collected=excluded.collected,summary=excluded.summary
   WHERE excluded.collected>=mail_provider.collected`,
      params: Object.entries(days).flatMap(([date, summary]) => [
        date,
        now,
        JSON.stringify(summary),
      ]),
    },
  });
  if (!resp.success || !resp.result?.[0]?.success) throw Error('Email import failed');
  return days;
}
module.exports = { syncMail, summarize };

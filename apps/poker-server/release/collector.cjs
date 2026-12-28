// Restricted operator job. Resolve the target from Worker bindings and collapse
// all unrelated resources to account-wide totals before storing any results.
async function collect(request, account, stage, day, save = false) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || Date.parse(day) > Date.now()) throw Error('Invalid day');
  const root = '/accounts/' + account,
    suffix = stage ? '-staging' : '';
  const scripts = ['server', 'observer', 'admin'].map(k => 'primo-poker-' + k + suffix);
  const get = async path => (await request({ method: 'GET', path: root + path })).result;
  const settings = async suffix =>
    (await get('/workers/scripts/primo-poker-server' + suffix + '/settings')).bindings;
  const b = await settings(suffix);
  const db = b.find(x => x.name === 'DB' && x.type === 'd1')?.id;
  if (
    !db ||
    b.find(x => x.name === 'ENVIRONMENT')?.text !== (stage ? 'staging' : 'production') ||
    (await settings(stage ? '' : '-staging')).some(x => x.id === db)
  )
    throw Error('Wrong target');
  const ns = b.map(x => x.namespace_id).filter(Boolean);
  const buckets = b.map(x => x.bucket_name).filter(Boolean);
  const queues = b.map(x => x.queue_name).filter(Boolean);
  const usage = { project: {}, account: {}, missing: [] };
  const filter =
    'datetime_geq:"' +
    day +
    'T00:00:00Z",datetime_lt:"' +
    new Date(Date.parse(day) + 86400000).toISOString() +
    '"';
  const queries = {
    worker: 'workersOverviewRequestsAdaptiveGroups|scriptName|count sum{cpuTimeUs}',
    d1: 'd1AnalyticsAdaptiveGroups|databaseId|sum{rowsRead rowsWritten}',
    size: 'd1StorageAdaptiveGroups|databaseId|max{databaseSizeBytes}',
    objects: 'durableObjectsInvocationsAdaptiveGroups|namespaceId type|sum{requests}',
    duration:
      'durableObjectsPeriodicGroups|namespaceId|sum{duration rowsRead rowsWritten storageReadUnits storageWriteUnits storageDeletes inboundWebsocketMsgCount}',
    sql: 'durableObjectsSqlStorageGroups|namespaceId|max{storedBytes}',
    kv: 'kvOperationsAdaptiveGroups|namespaceId actionType|sum{requests}',
    r2: 'r2OperationsAdaptiveGroups|bucketName actionType|sum{requests}',
    storage: 'r2StorageAdaptiveGroups|bucketName|max{payloadSize}',
    queue: 'queueMessageOperationsAdaptiveGroups|queueId|sum{billableOperations}',
    ae: 'workersAnalyticsEngineAdaptiveGroups|dataset|count',
  };
  const data = {};
  async function query(names) {
    const body = names
      .map(k => {
        const [group, dims, values] = queries[k].split('|');
        return (
          k +
          ':' +
          group +
          '(limit:1000,filter:{' +
          filter +
          '}){dimensions{' +
          dims +
          '} ' +
          values +
          '}'
        );
      })
      .join(' ');
    try {
      const r = await request({
        method: 'POST',
        path: '/graphql',
        body: { query: '{viewer{accounts(filter:{accountTag:"' + account + '"}){' + body + '}}}' },
      });
      if (!r.data?.viewer?.accounts?.length) throw Error('Query failed');
      Object.assign(data, r.data.viewer.accounts[0]);
    } catch {
      if (names.length === 1) usage.missing.push(names[0]);
      else for (const name of names) await query([name]);
    }
  }
  for (const names of [
    ['worker', 'd1', 'size'],
    ['objects', 'duration', 'sql'],
    ['kv', 'r2', 'storage'],
    ['queue', 'ae'],
  ])
    await query(names);
  let queueIds = [];
  if (queues.length && data.queue?.length)
    try {
      queueIds = (await get('/queues'))
        .filter(q => queues.includes(q.queue_name))
        .map(q => q.queue_id);
    } catch {
      usage.missing.push('queue mapping');
    }
  for (const [group, rows] of Object.entries(data)) {
    if (!rows?.length || rows.length >= 1000) {
      usage.missing.push(group);
      continue;
    }
    for (const { dimensions: d, sum: s, max: m, count } of rows) {
      const own =
        scripts.includes(d.scriptName) ||
        ns.includes(d.namespaceId) ||
        db === d.databaseId ||
        buckets.includes(d.bucketName) ||
        queueIds.includes(d.queueId) ||
        (d.dataset &&
          [
            stage ? 'primo_poker_ops_staging' : 'primo_poker_ops',
            ...b.map(x => x.dataset),
          ].includes(d.dataset));
      const add = (k, n) => {
        if (!Number.isFinite(n) || n < 0) return;
        usage.account[k] = (usage.account[k] ?? 0) + n;
        if (own) usage.project[k] = (usage.project[k] ?? 0) + n;
      };
      switch (group) {
        case 'worker':
          add('requests', count);
          add('cpuMs', s.cpuTimeUs / 1000);
          break;
        case 'd1':
          add('d1Reads', s.rowsRead);
          add('d1Writes', s.rowsWritten);
          break;
        case 'size':
          add('d1GB', m.databaseSizeBytes / 1e9);
          break;
        case 'objects':
          if (d.type !== 'hibernation') add('objectRequests', s.requests);
          break;
        case 'duration':
          add('durationGBs', s.duration);
          add('objectRequests', s.inboundWebsocketMsgCount / 20);
          add('sqlReads', s.rowsRead);
          add('sqlWrites', s.rowsWritten);
          add('objectReads', s.storageReadUnits);
          add('objectWrites', s.storageWriteUnits);
          add('objectDeletes', s.storageDeletes);
          break;
        case 'sql':
          add('objectSqlGB', m.storedBytes / 1e9);
          break;
        case 'kv': {
          const kind = { read: 'kvReads', write: 'kvWrites', list: 'kvLists', delete: 'kvDeletes' }[
            d.actionType
          ];
          if (kind) add(kind, s.requests);
          break;
        }
        case 'storage':
          add('r2GB', m.payloadSize / 1e9);
          break;
        case 'r2':
          if (/^(list|put|create|copy|complete|upload)/i.test(d.actionType))
            add('r2ClassA', s.requests);
          if (/^(get|head)/i.test(d.actionType)) add('r2ClassB', s.requests);
          break;
        case 'queue':
          add('queueOps', s.billableOperations);
          break;
        case 'ae':
          add('analyticsWrites', count);
          break;
      }
    }
  }
  // Query text stays on Cloudflare. These named groups overlap and are
  // diagnostic only, never additional usage in the bill calculation.
  const named = {
    restriction: 'SELECT type FROM account_restrictions%',
    session: '%FROM sessions s JOIN players%',
    staff: '%FROM staff_sessions%',
    telemetry: '%ops_hour%',
    profiles: '%FROM player_profiles%',
  };
  usage.queries = [];
  try {
    const profiles = Object.entries(named)
      .map(
        ([key, pattern]) =>
          key +
          ':d1QueriesAdaptiveGroups(limit:1,filter:{' +
          filter +
          ',databaseId:"' +
          db +
          '",query_like:"' +
          pattern +
          '"}){count sum{rowsRead rowsWritten queryDurationMs}}'
      )
      .join(' ');
    const r = await request({
      method: 'POST',
      path: '/graphql',
      body: {
        query: '{viewer{accounts(filter:{accountTag:"' + account + '"}){' + profiles + '}}}',
      },
    });
    for (const [name, values] of Object.entries(r.data.viewer.accounts[0])) {
      if (values.length) usage.queries.push({ name, count: values[0].count, ...values[0].sum });
    }
  } catch {
    usage.missing.push('named queries');
  }
  if (usage.project.requests === undefined) throw Error('Missing Worker usage');
  if (save) {
    const r = await request({
      method: 'POST',
      path: root + '/d1/database/' + db + '/query',
      body: {
        sql: 'INSERT OR REPLACE INTO ops_meter(day,collected,usage) VALUES(?,?,?)',
        params: [day, Date.now(), JSON.stringify(usage)],
      },
    });
    if (!r.success) throw Error('Usage import failed');
  }
  return { day, project: usage.project, missing: usage.missing };
}
module.exports = collect;
if (require.main === module) {
  const {
    CLOUDFLARE_ACCOUNT_ID: account,
    CLOUDFLARE_ANALYTICS_API_TOKEN: analytics,
    CLOUDFLARE_D1_API_TOKEN: db,
  } = process.env;
  if (!account || !analytics || !db) throw Error('Configure collector credentials');
  const request = async ({ method, path, body }) => {
    const token = path.includes('/d1/database/') ? db : analytics;
    const r = await fetch('https://api.cloudflare.com/client/v4' + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw Error('Collector HTTP ' + r.status);
    return r.json();
  };
  const target = process.argv[2];
  if (!['stage', 'production'].includes(target)) throw Error('Specify stage or production');
  collect(
    request,
    account,
    target === 'stage',
    process.argv[3] || new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    true
  )
    .then(async usage => {
      console.log(usage);
      if (!process.argv[3]) {
        await require('./mail-metrics.cjs').syncMail(request, account, target === 'stage');
        console.log('Verified email aggregates');
      }
    })
    .catch(e => {
      console.error(e.message);
      process.exitCode = 1;
    });
}

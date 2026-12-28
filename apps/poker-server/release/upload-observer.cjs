// Collector has no HTTP handler or workers.dev route, API tokens or player secrets.
async function observer(request, base, stage, source, release) {
  const suffix = stage ? '-staging' : '';
  const id = 'primo-poker-observer' + suffix;
  const root = base + '/workers/scripts/';
  const get = async path => (await request({ method: 'GET', path })).result;
  const current = await get(root + 'primo-poker-server' + suffix + '/settings');
  const db = current.bindings.find(b => b.type === 'd1' && b.name === 'DB')?.id;
  const peer = await get(root + 'primo-poker-server' + (stage ? '' : '-staging') + '/settings');
  const environment = stage ? 'staging' : 'production';
  if (
    !db ||
    peer.bindings.some(b => b.id === db) ||
    !current.bindings.some(b => b.name === 'ENVIRONMENT' && b.text === environment)
  )
    throw Error('Unexpected observer target');
  const dataset = stage ? 'primo_poker_ops_staging' : 'primo_poker_ops';
  const path = root + id;
  if ((await get(base + '/workers/scripts')).some(s => s.id === id)) {
    const { bindings } = await get(path + '/settings');
    if (
      !bindings.some(b => b.name === 'DB' && b.id === db) ||
      !bindings.some(b => b.name === 'ANALYTICS' && b.dataset === dataset)
    )
      throw Error('Unexpected observer bindings');
  }
  const metadata = {
    main_module: 'observer.mjs',
    compatibility_date: '2025-09-30',
    bindings: [
      { name: 'DB', type: 'd1', id: db },
      { name: 'ANALYTICS', type: 'analytics_engine', dataset },
      { name: 'RELEASE', type: 'plain_text', text: release.slice(0, 12) },
      { name: 'ENVIRONMENT', type: 'plain_text', text: environment },
    ],
  };
  const body = new FormData();
  body.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  body.append(
    'observer.mjs',
    new Blob([source], { type: 'application/javascript+module' }),
    'observer.mjs'
  );
  if (!(await request({ method: 'PUT', path, body })).success)
    throw Error('Observer upload failed');
  return id;
}
module.exports = observer;

// Exercise the release bundle with isolated Workers storage and the deployed D1 migration order.
const { Miniflare } = require('miniflare');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const statements = JSON.parse(
  execFileSync(
    'python3',
    [
      '-c',
      `
import sqlite3,json
from pathlib import Path
db=sqlite3.connect(':memory:')
folder=Path('../migrations')
order=['0001_simple_schema.sql','0001_initial.sql','0002_simple_schema.sql']
for name in order+sorted(f.name for f in folder.glob('*.sql') if f.name not in order):
    db.executescript((folder/name).read_text())
print(json.dumps([row[0] for row in db.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type='index'")]))
`,
    ],
    { cwd: __dirname, encoding: 'utf8' }
  )
);
const key = () => randomBytes(32).toString('hex');
async function run() {
  const options = {
    host: '127.0.0.1',
    port: 0,
    workers: [
      {
        name: 'player',
        modules: true,
        scriptPath: __dirname + '/dist/backend.mjs',
        compatibilityDate: '2025-09-30',
        compatibilityFlags: ['nodejs_compat'],
        bindings: {
          ENVIRONMENT: 'test',
          JWT_SECRET: key(),
          WALLET_HMAC_SECRET: key(),
          DATABASE_ENCRYPTION_KEY: key(),
        },
        durableObjects: {
          TABLE_OBJECTS: 'TableDurableObject',
          GAME_TABLES: 'GameTableDurableObject',
          GAME_TABLE_DO: 'GameTableDurableObject',
          RATE_LIMIT_DO: 'RateLimitDurableObject',
          SECURE_RNG_DO: 'SecureRNGDurableObject',
          PROFILE_DO: { className: 'ProfileDurableObject', useSQLite: true },
          CACHE_DO: { className: 'CacheDO', useSQLite: true },
          WALLET_DO: { className: 'WalletManagerDurableObject', useSQLite: true },
          LOBBY_COORDINATOR: { className: 'LobbyDirectory', useSQLite: true },
        },
        d1Databases: ['DB'],
        kvNamespaces: ['SESSION_STORE', 'METRICS_NAMESPACE'],
      },
      {
        name: 'console',
        modules: true,
        scriptPath: __dirname + '/console.mjs',
        compatibilityDate: '2025-09-30',
        unsafeDirectSockets: [{ host: '127.0.0.1', port: 0 }],
        bindings: { CONSOLE_ORIGIN: 'test' },
        serviceBindings: { STAFF_SERVICE: { name: 'player', entrypoint: 'StaffService' } },
      },
    ],
    handleRuntimeStdio(stdout, stderr) {
      stdout.resume();
      stderr.resume();
    },
  };
  const playerWorker=options.workers[0];
  const durableObjects=Object.fromEntries(Object.entries(playerWorker.durableObjects).map(([key,value])=>[
    key,{...(typeof value==='string'?{className:value}:value),scriptName:'player'}
  ]));
  options.workers.push({...playerWorker,name:'replica',unsafeDirectSockets:[{host:'127.0.0.1',port:0}],durableObjects});
  const mf=new Miniflare(options);
  try {
    const db = await mf.getD1Database('DB', 'player');
    await db.batch(statements.map(s => db.prepare(s)));
    if(!process.argv.includes('--inbox-only')){
      await require('./shared-statistics.cjs')(mf);
      await require('./browser-refusals.cjs')(await mf.ready);
    }
    if(!process.argv.includes('--inbox-only')) await require('./admin-cases.cjs')(
      await mf.ready,
      (sql, params) =>
        db
          .prepare(sql)
          .bind(...params)
          .run(),
      await mf.unsafeGetDirectURL('console'),
      async () => (await mf.getWorker('player')).scheduled({cron:'*/10 * * * *',scheduledTime:Date.now()})
    );
    const player = await mf.getWorker('player');
    await player.scheduled({ cron: '7 * * * *', scheduledTime: Date.now() });
    const row = await db.prepare('SELECT * FROM ops_snapshot LIMIT 1').first();
    if(!row || JSON.parse(row.alerts).includes('Launch telemetry unavailable') ||
       JSON.parse(row.summary).comparison?.state!=='unverified' || typeof JSON.parse(row.summary).walletReady!=='boolean')
      throw Error('Missing live health evidence');
    if(row && JSON.parse(row.alerts).includes('Beta telemetry unavailable'))throw Error('Beta alert checks failed');
    if (!row || !JSON.parse(row.alerts).includes('Telemetry missing or idle'))
      throw Error('Missing scheduled snapshot or outage alert');
    console.log('PASS hourly operations capture and telemetry silence alert');
    if (process.argv.includes('--admin-only')) return;
    const proc = spawn(process.execPath, ['staging.cjs', 'local', (await mf.ready).port,...process.argv.slice(2)], {
      cwd: __dirname,
      stdio: 'inherit',
      timeout: 300000,
    });
    const [code] = await once(proc, 'exit');
    if (code !== 0) throw Error('Local Workers integration tests failed');
    await require('./monitor.cjs')(await mf.ready, 'test');
  } finally {
    await mf.dispose();
  }
}
run().catch(e => {
  console.error(e);
  process.exitCode = 1;
});

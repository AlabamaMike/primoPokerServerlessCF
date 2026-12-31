const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const { outputFiles } = require('esbuild').buildSync({
  stdin: {
    contents: `
    export * from './cash-engine'
    export * from './deal-proof'
    export * from './acquisition'
    export * from '../../../apps/poker-server/src/acquisition'
    export {initialLaunch} from './launch'
    export {DeckManager} from '@primo-poker/core'
    export {replay} from '../../api/src/hand-replay'
    export {initializeActivity, activityQuery} from './poker-activity'
    export {strength,cardId} from '../../api/src/equity'
    export * from './sit-and-go'
    export {sendWallet} from './signed-wallet'
    export {GameTableDurableObject} from './game-table-do'
    export {WalletManagerDurableObject} from './wallet-manager-do'
    export {Hand} from '@primo-poker/core'
  `,
    resolveDir: path.join(root, 'packages/persistence/src'),
    loader: 'ts',
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  alias: {'@primo-poker/persistence':path.resolve(__dirname, 'promotion-dependencies.ts'),zod:require.resolve('zod/v3'), ...Object.fromEntries(
    ['core', 'logging', 'types', 'shared', 'security', 'profiles', 'api'].map(k => [
      '@primo-poker/' + k,
      path.join(root, 'packages', k, 'src'),
    ])
  )},
  nodePaths: [path.join(__dirname, 'node_modules')],
});
const engine = { exports: {} };
new Function('module', 'require', outputFiles[0].text)(engine, require);
require('./cash-cases.cjs')(test, engine);
require('./fairness-cases.cjs')(test, engine.exports);
require('./promotion-cases.cjs')(test,engine.exports);
test('settlement agrees with exhaustive five-card scoring',()=>{
  const result=require('./showdown-audit.cjs')(engine.exports,Number(process.env.AUDIT_SAMPLES || 20));
  if(process.env.AUDIT_SAMPLES) console.table(result);
});

test('hand history uses an indexed point read and retains ownership, expiry and filters', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let plan;
  const sql = {
    exec(statement, ...params) {
      if (statement.includes('FROM dealt d')) {
        plan = db.prepare('EXPLAIN QUERY PLAN ' + statement).all(...params).map(r => r.detail);
      }
      const rows = db.prepare(statement).all(...params);
      return { toArray: () => rows };
    },
  };
  engine.exports.initializeActivity(sql);
  const start = Date.now() - 10000;
  const record = JSON.stringify({ format: 'cash', actions: [{ action: 'fold', decisionMs: 410 }] });
  db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<5000)
    INSERT INTO hands SELECT CAST(n AS TEXT), ?+n, ? FROM seq`).run(start, record);
  db.exec("INSERT INTO dealt SELECT 'a', game, played FROM hands");
  const query = async extra => {
    const req = { json: async () => ({ player: 'a', limit: 5, offset: 0, ...extra }) };
    return (await engine.exports.activityQuery(sql, '/history', req)).json();
  };
  const result = await query({ game: '1' });
  assert(plan.some(detail => /SEARCH d .*player=\? AND game=\?/.test(detail)), plan.join(', '));
  assert.deepEqual(result.history, [{ format: 'cash', actions: [{ action: 'fold' }] }]);
  assert.equal((await query({ game: '1', player: 'b' })).history.length, 0);
  assert.equal((await query({ game: '1', format: 'tournament' })).history.length, 0);
  db.exec("UPDATE dealt SET played=1 WHERE game='1'");
  assert.equal((await query({ game: '1' })).history.length, 0);
  const page = await query({});
  assert.equal(page.pagination.nextOffset, 5);
  assert(plan.some(detail => detail.includes('recent_deals')));
});

test('replay misses share a durable rolling budget without extending it on rejection', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 120000;
  t.mock.method(Date, 'now', () => now);
  const sql = { exec(statement, ...params) {
    const rows = db.prepare(statement).all(...params);
    return { toArray: () => rows };
  }};
  const read = player => engine.exports.activityQuery(sql, '/replay', {
    json: async () => ({ player, game: 'missing' }),
  });
  engine.exports.initializeActivity(sql);
  assert.equal((await read('a')).status, 404);
  now += 5000;
  const responses = await Promise.all(Array.from({length: 37}, () => read('a')));
  assert.equal(responses.filter(r => r.status === 404).length, 29);
  assert.equal(responses.filter(r => r.status === 429).length, 8);
  engine.exports.initializeActivity(sql);
  assert.equal((await read('a')).headers.get('Retry-After'), '55');
  assert.equal((await read('b')).status, 404);
  now += 54999;
  assert.equal((await read('a')).headers.get('Retry-After'), '1');
  now++;
  assert.equal((await read('a')).status, 404);
  assert.equal((await read('a')).headers.get('Retry-After'), '5');
  now += 60000;
  assert.equal((await read('c')).status, 404);
  assert.equal(db.prepare('SELECT count(*) AS n FROM replay_limits').get().n, 1);
});

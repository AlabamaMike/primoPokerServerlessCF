const { state, http } = require('./worker-fixtures');
const {
  DurableObjectMigrator,
  lobbyCoordinatorMigrations,
  walletManagerMigrations,
  chatModeratorMigrations,
} = require('../do-migration');
const { deepClone } = require('../utils/deep-clone');
const { RateLimitDurableObject } = require('../rate-limit-do');
const { CacheDO } = require('../cache-do');
const { CacheHelper } = require('../cache-helper');
const shards = require('../sharding-strategy');
const errors = require('../wallet-errors');
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});
test('migration version checks, rollback and rejection before storage writes', async () => {
  const m = new DurableObjectMigrator(),
    s = state({ balance: 50 });
  const one = {
    version: 1,
    up: data => ({ ...data, balance: data.balance + 5 }),
    down: data => ({ ...data, balance: data.balance - 5 }),
    validate: d => d.balance === 55,
  };
  const two = { version: 2, up: data => data, validate: () => false };
  expect(() => m.registerMigrations('t', [two])).toThrow(/sequential/);
  expect((await m.migrate(s, 'none')).migrationsApplied).toBe(0);
  m.registerMigrations('t', [two, one]);
  expect((await m.migrate(s, 't', 4)).success).toBe(false);
  expect((await m.migrate(s, 't')).success).toBe(false);
  expect(s.values.get('balance')).toBe(50);
  expect(await m.migrate(s, 't', 1)).toMatchObject({ success: true, migrationsApplied: 1 });
  expect(s.values.get('balance')).toBe(55);
  expect((await m.migrate(s, 't', 1)).migrationsApplied).toBe(0);
  expect((await m.migrate(s, 't', 0)).success).toBe(true);
  expect(s.values.get('balance')).toBe(50);
});
test.each([
  ['lobby', lobbyCoordinatorMigrations, ['tableStats', 'seatReservations']],
  ['wallet', walletManagerMigrations, ['dailyLimits', 'frozenAmounts']],
  ['chat', chatModeratorMigrations, ['channelConfigs', 'moderationStats']],
])('migrate %s state and preserve existing fields', async (name, migrations, keys) => {
  const m = new DurableObjectMigrator();
  m.registerMigrations(name, migrations);
  for (const seed of [
    {},
    {
      wallets: { a: { frozen: 25 }, b: { frozen: 0 } },
      transactions: { a: [{ amount: 1 }, { metadata: { key: 'value' } }] },
      ...Object.fromEntries(keys.map(k => [k, { prior: true }])),
    },
  ]) {
    const s = state(seed);
    expect((await m.migrate(s, name)).success).toBe(true);
    for (const k of keys) expect(s.values.get(k)).toMatchObject(seed[k] || {});
    if (name === 'wallet' && seed.wallets) {
      expect(s.values.get('frozenAmounts').a[0].amount).toBe(25);
      expect(s.values.get('transactions').a.map(t => t.metadata)).toEqual([{}, { key: 'value' }]);
    }
    expect((await m.migrate(s, name, 0)).success).toBe(false);
  }
});
test('rate limits persist across restarts until the window expires', async () => {
  jest.useFakeTimers();
  jest.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValue(1);
  const s = state(),
    put = jest.fn();
  const limiter = new RateLimitDurableObject(s, { METRICS_NAMESPACE: { put } });
  await limiter.initialize();
  const call = http(limiter);
  const body = { key: 'a', path: '/api/wallet', limit: 1, window: 1000 };
  expect((await (await call('/', body)).json()).allowed).toBe(true);
  expect((await (await call('/', body)).json()).allowed).toBe(false);
  expect(put).toHaveBeenCalled();
  await limiter.alarm();
  s.storage.getAlarm.mockResolvedValue(1);
  const next = new RateLimitDurableObject(s, {});
  await next.initialize();
  expect((await (await http(next)('/', { ...body, path: undefined })).json()).allowed).toBe(false);
  expect((await (await http(next)('/metrics')).json()).totalKeys).toBe(1);
  jest.advanceTimersByTime(1001);
  await next.alarm();
  expect(s.values.get('records')).toEqual([]);
  expect((await (await call('/')).json()).allowed).toBe(true);
});
test('cache helper interoperates with the real cache worker', async () => {
  const s = state(),
    cache = new CacheDO(s, {});
  const c = new CacheHelper({ CACHE_DO: { idFromName: id => id, get: () => cache } });
  expect(await c.get('missing')).toBeNull();
  expect(await c.set('a', 10, 1000, 'p')).toBe(true);
  expect(await c.has('a', 'p')).toBe(true);
  expect(await c.get('a', 'p')).toBe(10);
  expect(await c.delete('a', 'p')).toBe(true);
  expect(await c.batch([{ key: 'a', value: 1 }, { key: 'a' }, { key: 'missing' }])).toMatchObject([
    { success: true },
    { value: 1 },
    { found: false },
  ]);
  await c.warm('player', [{ id: 'a' }]);
  await c.warm('lobby', [{ id: 'b' }]);
  expect(await c.stats()).toBeDefined();
  await c.clear();
  expect(await c.has('a')).toBe(false);
});
test('shards are stable and replica IDs are distinct', async () => {
  const strategy = new shards.ShardingStrategy({
    namespace: 'wallet',
    shardCount: 4,
    replicationFactor: 3,
  });
  const info = strategy.getWalletShard('id');
  expect(strategy.getWalletShard('id')).toEqual(info);
  expect(new Set([info.shardId, ...info.replicas]).size).toBe(3);
  expect(strategy.getAllShardIds()).toContain(info.shardId);
  expect(() => strategy.generateDurableObjectId({}, info)).toThrow(/namespace/);
  const ns = { idFromName: id => id, get: id => id };
  const env = { WALLET_MANAGER: ns, CHAT_MODERATOR: ns, LOBBY_COORDINATOR: ns };
  expect(await shards.getWalletDurableObject(env, 'id')).toMatch(/^wallet_shard_/);
  expect(await shards.getChatDurableObject(env, 'id')).toMatch(/^chat_shard_/);
  expect(await shards.getLobbyDurableObject(env)).toMatch(/^lobby_shard_/);
  expect(await shards.getLobbyDurableObject(env, 'east')).toMatch(/^lobby_shard_/);
  expect(await shards.getShardedDurableObject(env, 'wallet', 'wallet:id', 4)).toBe(info.shardId);
  expect(await strategy.rebalanceShards(4, 5)).toBeInstanceOf(Map);
});
test('fallback cloning preserves nested collections and dates without aliasing', () => {
  const data = {
    at: new Date(),
    map: new Map([['a', new Set([1, 2])]]),
    nested: [null, { pot: 1 }],
  };
  const original = globalThis.structuredClone;
  expect([...deepClone(data).map.get('a')]).toEqual([1, 2]);
  try {
    globalThis.structuredClone = undefined;
    const copy = deepClone(data);
    expect(copy).toEqual(data);
    copy.map.get('a').add(3);
    expect(data.map.get('a').size).toBe(2);
  } finally {
    globalThis.structuredClone = original;
  }
});
test('wallet errors preserve typed information for HTTP handlers', () => {
  const all = [
    new errors.InsufficientFundsError(1, 2),
    new errors.WalletNotFoundError('id'),
    new errors.DailyLimitExceededError('deposits'),
    new errors.SecurityError('test'),
    new errors.RateLimitError(5),
    new errors.FraudDetectionError(['reason']),
    new errors.InvalidSignatureError('invalid'),
    new errors.TransactionApprovalError('test'),
  ];
  for (const error of all) {
    expect(error).toBeInstanceOf(errors.WalletError);
    expect(error.code).toBeTruthy();
  }
  expect(all[4].retryAfter).toBe(5);
  expect(all[5].reasons).toEqual(['reason']);
});

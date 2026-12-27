const {
  SecurityMonitoringDashboard,
  createSecurityDashboardRouter,
} = require('../monitoring/dashboard');
const { CompositeRateLimiter, userIdentifierExtractor } = require('../middleware/rate-limiter');
const { CsrfStrategy, createCsrfProtection } = require('../middleware/csrf');
function storage() {
  const map = new Map();
  return {
    get: async k => (map.has(k) ? JSON.parse(map.get(k)) : null),
    put: async (k, v) => map.set(k, v),
    delete: async k => map.delete(k),
    list: async ({ prefix }) => ({
      keys: [...map.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })),
    }),
  };
}
const request = (path, body) =>
  new Request('https://example.test/security' + path, body ? { method: 'POST', body } : {});
const dashboard = (kv = storage()) =>
  new SecurityMonitoringDashboard({
    kvNamespace: kv,
    auditLogger: { query: async () => [], log: jest.fn() },
  });
test.each([
  '',
  '/',
  '/dashboard',
  '/api/metrics',
  '/api/metrics/authentication',
  '/api/metrics/threats',
  '/api/metrics/rate-limiting',
  '/api/metrics/financial',
  '/api/metrics/performance',
  '/api/alerts',
  '/api/alerts/active',
])('dashboard route %s', async path => {
  const route = createSecurityDashboardRouter(dashboard(), {
    requireAuth: async () => true,
    performanceCollector: { getMetrics: async () => [] },
  });
  const res = await route(request(path));
  expect(res.status).toBe(200);
  if (path.startsWith('/api')) expect(await res.json()).toHaveProperty('timestamp');
  else expect(res.headers.get('content-type')).toMatch(/html/);
});
test('router scope, auth and unsupported requests', async () => {
  const route = createSecurityDashboardRouter(dashboard());
  expect(await route(new Request('https://example.test/other'))).toBeNull();
  const restricted = createSecurityDashboardRouter(dashboard(), {
    basePath: '/admin',
    requireAuth: async () => false,
  });
  expect((await restricted(new Request('https://example.test/admin'))).status).toBe(401);
  for (const [path, status] of [
    ['/ws', 426],
    ['/missing', 404],
    ['/api/alerts/resolve', 405],
    ['/api/metrics/performance', 501],
  ])
    expect((await route(request(path))).status).toBe(status);
});
test('resolving an alert archives it and removes it from active results', async () => {
  const kv = storage(),
    route = createSecurityDashboardRouter(dashboard(kv));
  for (const id of ['1', '2'])
    await kv.put(
      'alert:active:' + id,
      JSON.stringify({ id, status: 'active', timestamp: Number(id), metadata: {} })
    );
  const read = async (path = '') => (await route(request('/api/alerts' + path))).json();
  expect((await read()).alerts.map(a => a.id)).toEqual(['2', '1']);
  const resolve = body => route(request('/api/alerts/resolve', body));
  for (const [body, status] of [
    ['{', 400],
    ['{}', 400],
    ['{"alertId":"3"}', 404],
  ])
    expect((await resolve(body)).status).toBe(status);
  for (const alertId of ['1', '2']) {
    const resolution = alertId === '1' ? 'reviewed' : undefined;
    const result = await (await resolve(JSON.stringify({ alertId, resolution }))).json();
    expect(result.alert).toMatchObject({
      status: 'resolved',
      metadata: { resolution: resolution || 'Manually resolved' },
    });
    expect(await kv.get('alert:active:' + alertId)).toBeNull();
  }
  expect(await read()).toMatchObject({ active: 0, total: 2 });
});
test('multiple token buckets apply the strictest quota per user', async () => {
  const limiter = new CompositeRateLimiter(storage());
  for (const maxTokens of [1, 3])
    limiter.addLimiter(String(maxTokens), {
      maxTokens,
      windowMs: 60000,
      refillRate: 1,
      ...(maxTokens === 3 ? { keyPrefix: 'test:' } : {}),
    });
  const id = userIdentifierExtractor(request(''), { userId: 'player' });
  expect(id).toBe('user:player');
  expect((await limiter.checkAllLimits(id)).allowed).toBe(true);
  const blocked = await limiter.checkAllLimits(id);
  expect(blocked.allowed).toBe(false);
  expect(blocked.results.get('3').allowed).toBe(true);
  expect((await limiter.checkAllLimits(userIdentifierExtractor(request(''), {}))).allowed).toBe(
    true
  );
});
test('session token expiry evicts KV entry and storage errors fail closed', async () => {
  const kv = storage(),
    csrf = createCsrfProtection('test', { strategy: CsrfStrategy.SYNCHRONIZER_TOKEN });
  const { token } = await csrf.generateToken('s', kv);
  const verify = () => csrf.validateToken(token, 's', undefined, kv);
  expect(await verify()).toBe(true);
  await kv.put('csrf:s:' + token, JSON.stringify({ expiresAt: 1, sessionId: 's' }));
  expect(await verify()).toBe(false);
  expect(await kv.get('csrf:s:' + token)).toBeNull();
  expect(await verify()).toBe(false);
  kv.get = jest.fn().mockRejectedValue(new Error('unavailable'));
  expect(await verify()).toBe(false);
  expect(await csrf.validateToken('bad')).toBe(false);
});
test('encrypted session tokens round trip and unknown formats fail closed', async () => {
  const csrf = createCsrfProtection('test', { strategy: CsrfStrategy.ENCRYPTED_TOKEN });
  const { token } = await csrf.generateToken();
  expect(await csrf.validateToken(token)).toBe(true);
  expect(await csrf.validateToken('invalid')).toBe(false);
  const unknown = createCsrfProtection('test', { strategy: 'other' });
  await expect(unknown.generateToken()).rejects.toThrow(/Unknown/);
  expect(await unknown.validateToken('a')).toBe(false);
});

test('dashboard counts sparse audit records and evicts old metric buckets', async () => {
  const { AuditEventType } = require('../audit/logger');
  const events = [
    'TRANSFER',
    'DEPOSIT',
    'WITHDRAWAL',
    'INVALID_SIGNATURE',
    'PASSWORD_RESET',
    'RATE_LIMIT_EXCEEDED',
  ].map(name => ({ type: AuditEventType[name], metadata: {} }));
  const query = jest.fn().mockResolvedValue(events);
  const service = new SecurityMonitoringDashboard({
    auditLogger: { query, log: jest.fn() },
    kvNamespace: storage(),
    metricsInterval: 1,
  });
  jest.useFakeTimers();
  try {
    const first = await service.collectMetrics();
    expect(first.authentication.passwordResets).toBe(1);
    expect(first.threats.invalidSignatures).toBe(1);
    expect(first.financial.transfers).toEqual({ count: 1, total: 0 });
    expect(await (await service.renderDashboard()).text()).toContain('unknown');
    const now = Date.now();
    for (let i = 1; i <= 101; i++) {
      jest.setSystemTime(now + 1000 * i);
      await service.collectMetrics();
    }
    jest.setSystemTime(now);
    expect(await service.collectMetrics()).not.toBe(first);
  } finally {
    jest.useRealTimers();
  }
});
test('origin policies and permissions policies', () => {
  const { CorsHeaders, SecurityHeaders } = require('../middleware/security-headers');
  const origin = 'https://example.test';
  const withOrigin = new Request(origin, { headers: { Origin: origin } });
  const header = 'access-control-allow-origin';
  expect(new CorsHeaders().applyCors(withOrigin, new Response()).headers.has(header)).toBe(false);
  for (const policy of [[origin], value => value === origin, origin]) {
    const cors = new CorsHeaders({ origin: policy, exposedHeaders: ['Retry-After'] });
    expect(cors.applyCors(request(''), new Response()).headers.has(header)).toBe(false);
    const headers = cors.applyCors(withOrigin, new Response()).headers;
    expect(headers.get(header)).toBe(origin);
    expect(headers.get('access-control-expose-headers')).toBe('Retry-After');
  }
  for (const permissionsPolicy of [
    'camera=()',
    { camera: ['self', origin], payment: [], usb: null },
  ]) {
    const headers = new SecurityHeaders({ permissionsPolicy }).applyHeaders(new Response()).headers;
    expect(headers.get('permissions-policy')).toContain('camera');
  }
});

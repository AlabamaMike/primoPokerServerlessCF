const { ErrorRecoveryConfigManager } = require('../error-recovery/config-manager');
const { configMigrator: m } = require('../error-recovery/config-migration');
const { ErrorSanitizer: S } = require('../error-recovery/error-sanitizer');
const { logger, LogLevel } = require('../utils/logger');
const { LoggerBridge } = require('../utils/logger-bridge');
const { ErrorReporter, errorReporter } = require('../utils/error-reporter');
afterAll(() => errorReporter.destroy());
afterEach(() => jest.restoreAllMocks());
test('configuration upgrades old keys and retains explicit false and current versions', () => {
  const circuitBreaker = m.migrateCircuitBreakerConfig({
    failureCount: 6,
    timeout: 5000,
    window: 30000,
    halfOpenMax: 2,
  });
  const retryPolicy = m.migrateRetryPolicyConfig({
    retries: 2,
    strategy: 'exp',
    delay: 500,
    maxBackoff: 3000,
    randomize: false,
  });
  expect(circuitBreaker).toEqual({
    failureThreshold: 6,
    resetTimeout: 5000,
    monitoringPeriod: 30000,
    halfOpenLimit: 2,
  });
  expect(retryPolicy).toMatchObject({
    maxAttempts: 2,
    backoffStrategy: 'exponential',
    initialDelay: 500,
    maxDelay: 3000,
    jitter: false,
  });
  expect(m.migrateCircuitBreakerConfig(circuitBreaker)).toEqual(circuitBreaker);
  expect(m.migrateRetryPolicyConfig(retryPolicy)).toEqual(retryPolicy);
  expect(m.migrateRetryPolicyConfig({ strategy: 'const' }).backoffStrategy).toBe('fixed');
  expect(m.migrateRetryPolicyConfig({}).jitter).toBe(true);
  expect(m.migrateCircuitBreakerConfig({}).failureThreshold).toBe(5);
  expect(m.migrateCircuitBreakerConfig({ threshold: 2 }).failureThreshold).toBe(2);
  const config = m.migrateErrorRecoveryConfig({
    logLevel: 'WARN',
    disabled: true,
    circuitBreaker: { threshold: 8 },
    retryPolicy: { strategy: 'linear' },
  });
  expect(config).toMatchObject({
    enabled: false,
    logLevel: 'warn',
    circuitBreaker: { failureThreshold: 8 },
    retryPolicy: { backoffStrategy: 'linear' },
  });
  expect(m.migrateErrorRecoveryConfig(config)).toEqual(config);
  expect(m.migrateErrorRecoveryConfig({ enabled: false, logLevel: 'other' })).toMatchObject({
    enabled: false,
    logLevel: 'info',
  });
  expect(m.migrateErrorRecoveryConfig(null).enabled).toBe(true);
  const manager = new ErrorRecoveryConfigManager();
  expect(manager.isEnabled()).toBe(true);
  manager.updateConfig(config);
  expect(manager.isEnabled()).toBe(false);
  expect(() => manager.updateConfig({ enabled: 'oops' })).toThrow();
  expect(new ErrorRecoveryConfigManager(manager.getConfig()).isEnabled()).toBe(false);
  for (let i = 0; i < 2; i++) {
    const cb = manager.configureCircuitBreaker('db', circuitBreaker);
    const policy = manager.configureRetryPolicy('db', retryPolicy);
    expect(manager.getCircuitBreaker('db')).toBe(cb);
    expect(manager.getRetryPolicy('db')).toBe(policy);
  }
  expect(() => manager.configureRetryPolicy('invalid', {})).toThrow();
  expect(() => manager.configureCircuitBreaker('invalid', {})).toThrow();
  expect(manager.getCircuitBreakerNames()).toEqual(['db']);
  expect(manager.getRetryPolicyNames()).toEqual(['db']);
  manager.resetAllCircuitBreakers();
  manager.clear();
  expect(manager.getCircuitBreakerNames()).toEqual([]);
});
test.each([
  ['secret', 'Authentication'],
  ['circuit breaker', 'Authentication'],
  ['state', 'System'],
  ['stack', 'System'],
  ['timeout', 'Connection'],
  ['network', 'Connection'],
  ['other', 'An error'],
])('sanitizes %s failures', (msg, prefix) => {
  expect(S.sanitizeError(new Error(msg)).message.startsWith(prefix)).toBe(true);
});
test('redacts nested log fields without mutating errors', () => {
  const source = { date: new Date(), details: { accessToken: 'value', count: 1 }, empty: null };
  expect(S.sanitizeForLogging(source)).toEqual({
    ...source,
    details: { accessToken: '[REDACTED]', count: 1 },
  });
  expect(source.details.accessToken).toBe('value');
  expect(S.sanitizeForLogging(null)).toBeNull();
  expect(S.sanitizeForLogging('id')).toBe('id');
  expect(S.sanitizeError(1)).toBeInstanceOf(Error);
});
test('log levels, contextual data, timing and legacy bridge', async () => {
  const entries = [];
  const record = e => entries.push(e);
  logger.addHandler(record);
  logger.setContext({ tableId: 't' });
  logger.setLogLevel(LogLevel.ERROR);
  logger.info('hidden');
  expect(entries).toHaveLength(0);
  logger.setLogLevel(LogLevel.DEBUG);
  for (const bridge of [false, true]) {
    if (bridge) LoggerBridge.initialize();
    logger.debug('debug', { token: 'private-token' });
    logger.info('info');
    logger.warn('warn');
    logger.error('error', new Error('fixture'));
    logger.critical('critical', 'failed');
  }
  expect(entries).toHaveLength(10);
  expect(JSON.stringify(entries)).not.toContain('private-token');
  expect(await logger.time('read', async () => 5)).toBe(5);
  await expect(
    logger.time('read', async () => {
      throw Error('test');
    })
  ).rejects.toThrow('test');
  logger.removeHandler(record);
  logger.clearContext();
  expect(
    ['DEBUG', 'INFO', 'WARN', 'ERROR', 'CRITICAL', 'unknown'].map(l =>
      LoggerBridge.convertLogLevel(LogLevel[l])
    )
  ).toEqual(['debug', 'info', 'warn', 'error', 'error', 'info']);
});
test('reporting batches ordinary errors, redacts context and immediately forwards critical reports', async () => {
  const put = jest.fn(),
    writeDataPoint = jest.fn();
  const webhook = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response());
  const r = new ErrorReporter({
    environment: 'test',
    analyticsEndpoint: { writeDataPoint },
    kvNamespace: { put },
    webhookUrl: 'https://example.test',
  });
  try {
    for (const name of [
      'GameRuleError',
      'NetworkError',
      'DatabaseError',
      'ValidationError',
      'Error',
    ]) {
      await r.report(Object.assign(Error('test'), { name, code: 'fixture', cause: 'fixture' }), {
        password: 'private-value',
        tableId: 't',
      });
    }
    await r.report({ statusCode: 404 });
    await r.report({ statusCode: 500 });
    expect(webhook).not.toHaveBeenCalled();
    await r.report({ name: 'AuthenticationError', message: 'test' });
    expect(webhook).toHaveBeenCalledTimes(1);
    await r.flush();
    expect(put).toHaveBeenCalledTimes(8);
    expect(writeDataPoint).toHaveBeenCalledTimes(8);
    expect(JSON.stringify(put.mock.calls)).not.toContain('private-value');
  } finally {
    r.destroy();
  }
});

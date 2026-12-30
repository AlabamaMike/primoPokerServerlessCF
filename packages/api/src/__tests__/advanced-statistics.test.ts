import { advancedStatistics, reportQuery } from '../routes/advanced-statistics';
import type { IRequest } from 'itty-router';
const now = Date.parse('2028-03-01T23:00:00Z');
const today = Math.floor(now / 86400000);
function query(s: string) {
  return reportQuery(new URLSearchParams(s), now);
}
test('report windows cover inclusive UTC days through leap day', () => {
  expect(query('')).toEqual({
    format: 'cash',
    gameType: 'all',
    scope: 'standard',
    interval: 'day',
    start: today - 29,
    end: today,
  });
  expect(query('startDate=2028-02-29&endDate=2028-02-29')).toMatchObject({
    start: today - 1,
    end: today - 1,
  });
  expect(query('days=90&interval=month&scope=club&gameType=omaha&format=tournament')).toMatchObject(
    { format: 'tournament', gameType: 'omaha', scope: 'club', interval: 'month', start: today - 89 }
  );
  expect(query('days=3&endDate=2028-02-29')).toMatchObject({ start: today - 3, end: today - 1 });
});
test.each([
  'days=0',
  'days=91',
  'days=1.5',
  'interval=week&interval=day',
  'gameType=stud',
  'scope=private',
  '__proto__=foo',
  'playerId=x',
  'startDate=2028-02-30',
  'startDate=2028-2-1',
  'endDate=2028-03-02',
  'days=90&endDate=2028-02-29',
  'startDate=2028-03-01&endDate=2028-02-29',
  'days=1&startDate=2028-02-29',
])('rejects %s', s => expect(query(s)).toBeUndefined());
function request(fetch: jest.Mock, s = '', user = 'only-me') {
  return advancedStatistics({
    user: { userId: user },
    url: 'https://player/api/players/me/statistics/advanced?' + s,
    env: { LOBBY_COORDINATOR: { idFromName: () => 0, get: () => ({ fetch }) } },
  } as unknown as IRequest);
}
test('never reads data for missing credentials or player overrides', async () => {
  const fetch = jest.fn();
  expect((await request(fetch, '', '')).status).toBe(401);
  expect((await request(fetch, 'playerId=other')).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
});
test('large reports resume with the same player and do not publish partial data', async () => {
  const fetch = jest.fn().mockImplementation(() => new Response(null, { status: 202 }));
  const awaiting = await request(fetch);
  expect(awaiting.status).toBe(202);
  expect(awaiting.headers.get('Retry-After')).toBe('2');
  expect(await awaiting.json()).toEqual({ success: true, data: { status: 'preparing' } });
  expect(fetch).toHaveBeenCalledTimes(12);
  fetch
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(new Response('{"version":1}'));
  const complete = await request(fetch);
  expect(await complete.json()).toEqual({ success: true, data: { version: 1 } });
  for (const [, init] of fetch.mock.calls) expect(JSON.parse(init.body).player).toBe('only-me');
});
test('unavailable history returns 503 without internal details', async () => {
  const r = await request(
    jest.fn().mockResolvedValue(new Response('internal SQL', { status: 500 }))
  );
  expect(r.status).toBe(503);
  expect(await r.text()).not.toContain('internal SQL');
});

test.each([
  ['foo=1','foo'],['days=1&days=2','days'],['gameType=unknown','gameType'],
  ['startDate=2028-02-29&days=2','days'],['endDate=2028-03-02','endDate'],
  ['startDate=2028-02-28&endDate=2028-02-01','startDate']
])('names the invalid statistics filter for %s',async(s,field)=>{
  jest.spyOn(Date, 'now').mockReturnValueOnce(now);
  const response=await request(jest.fn(),s);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({error:{code:'INVALID_STATISTICS_QUERY',field}});
});

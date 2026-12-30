const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const mod = { exports: {} };
new Function(
  'module',
  buildSync({
    entryPoints: ['../src/season-calendar.ts'],
    bundle: true,
    write: false,
    format: 'cjs',
  }).outputFiles[0].text
)(mod);
const { dates, score, rankings } = mod.exports;
const starts = (firstLocal, endsOn, frequency = 'weekly', timeZone = 'America/New_York') =>
  dates({ firstLocal, endsOn, frequency, timeZone }).starts.map(t =>
    new Date(t).toISOString().slice(0, 16)
  );
test('weekly wall clock survives spring gap, fall overlap and fractional offsets', () => {
  assert.deepEqual(starts('2027-03-07T02:30', '2027-03-21'), [
    '2027-03-07T07:30',
    '2027-03-14T07:30',
    '2027-03-21T06:30',
  ]);
  assert.deepEqual(starts('2027-11-07T01:30', '2027-11-14'), [
    '2027-11-07T05:30',
    '2027-11-14T06:30',
  ]);
  assert.deepEqual(starts('2027-01-01T19:00', '2027-01-20', 'biweekly', 'Asia/Kathmandu'), [
    '2027-01-01T13:15',
    '2027-01-15T13:15',
  ]);
});
test('monthly clamp preserves the anchor and validates the range', () => {
  assert.deepEqual(starts('2028-01-31T20:00', '2028-03-31', 'monthly', 'UTC'), [
    '2028-01-31T20:00',
    '2028-02-29T20:00',
    '2028-03-31T20:00',
  ]);
  assert.throws(() => starts('2027-02-29T20:00', '2027-03-05'));
  assert.throws(() => starts('2027-01-01T20:00', '2029-03-05'));
});
test('tied places beat only lower finishers and rank deterministically across seasons', () => {
  const rules = { byPlace: [5, 3], perOpponentBeaten: 2, participation: 1 };
  const rows = score(
    ['c', 'b', 'a', 'd'].map((playerId, i) => ({
      playerId,
      place: [1, 2, 2, 4][i],
      prize: [15, 5, 5, 0][i],
    })),
    rules
  );
  assert.deepEqual(
    rows.map(r => r.points),
    [12, 6, 6, 1]
  );
  assert.deepEqual(
    rankings([rows]).map(r => r.playerId),
    ['c', 'a', 'b', 'd']
  );
  assert.deepEqual(rankings([rows, rows]), rankings([[...rows].reverse(), rows]));
  assert.equal(rankings([rows, rows])[0].points, 24);
});

test('firstLocal window takes precedence over span, invalid end has its own field',()=>{
  const s={firstLocal:'2020-01-01T10:00',timeZone:'UTC',frequency:'weekly',endsOn:'2029-01-01'};
  const now=Date.parse('2027-01-01T00:00Z');
  assert.throws(()=>dates(s,now),{field:'schedule.firstLocal'});
  assert.throws(()=>dates({...s,firstLocal:'2027-01-02T10:00'},now),{field:'schedule.endsOn'});
  assert.throws(()=>dates({...s,timeZone:'Invalid/Zone'},now),{field:'schedule.timeZone'});
});

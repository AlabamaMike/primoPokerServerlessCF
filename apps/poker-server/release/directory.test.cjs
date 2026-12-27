const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { LobbyDirectory } = require('../../../packages/persistence/src/lobby-directory.ts');

test('listing storage ignores late writes and prunes idle tables', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql = { exec: (query, ...params) => db.prepare(query).all(...params) };
  const lobby = new LobbyDirectory({ storage: { sql } });
  const send = (method, data) => lobby.fetch(new Request('http://internal/tables', {
    method, body: JSON.stringify(data)
  }));
  const base = {
    id: 'table', name: 'Demo', lastActivity: Date.now(), createdAt: Date.now(),
    gameType: 'texas_holdem', smallBlind: 1, bigBlind: 2, maxPlayers: 6,
    minBuyIn: 20, maxBuyIn: 200, isActive: true, playerCount: 3, revision: 3
  };
  await send('PUT', base);
  await send('PUT', { ...base, revision: 1, playerCount: 1 });
  const read = async () => (await send('POST', { filters: {}, limit: 10 })).json();
  const row = (await read()).tables[0];
  assert.equal(row.seats.occupied, 3);
  assert.equal(row.seats.available, 3);
  db.exec('UPDATE listings SET activity=0');
  assert.equal((await read()).pagination.total, 0);
  await send('PUT', { ...base, lastActivity: 0 });
  assert.equal((await read()).tables.length, 0);
  await send('PUT', { ...base, revision: 4, playerCount: 2 });
  assert.equal((await read()).tables[0].seats.occupied, 2);
});

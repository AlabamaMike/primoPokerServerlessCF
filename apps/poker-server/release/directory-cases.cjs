const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
module.exports = function register(test, LobbyDirectory) {
  test('listing storage ignores late writes and prunes idle tables', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const sql = { exec: (query, ...params) => db.prepare(query).all(...params) };
    const lobby = new LobbyDirectory({ storage: { sql } });
    const send = (method, data) =>
      lobby.fetch(
        new Request('http://internal/tables', {
          method,
          body: JSON.stringify(data),
        })
      );
    const base = {
      id: 'table',
      name: 'Demo',
      lastActivity: Date.now(),
      createdAt: Date.now(),
      gameType: 'texas_holdem',
      smallBlind: 1,
      bigBlind: 2,
      maxPlayers: 6,
      minBuyIn: 20,
      maxBuyIn: 200,
      isActive: true,
      playerCount: 3,
      revision: 3,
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

  test('lost activity responses never count a hand twice or clear another open table', async t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const sql = {
      exec(query, ...params) {
        const rows = db.prepare(query).all(...params);
        rows.toArray = () => [...rows];
        return rows;
      },
    };
    const lobby = new LobbyDirectory({ storage: { sql, transactionSync: fn => fn() } });
    const send = (path, data) =>
      lobby.fetch(
        new Request('http://internal/' + path, { method: 'PUT', body: JSON.stringify(data) })
      );
    const hand = {
      hand: 2,
      time: 86400000,
      blind: 2,
      players: [
        { id: 'p', paid: 5, award: 10 },
        { id: 'q', paid: 5, award: 0 },
      ],
    };
    const update = { room: 'one', online: ['p'], results: [hand] };
    await send('activity', update);
    await send('activity', update);
    await send('activity', { room: 'two', online: ['p'], results: [] });
    await send('activity', { room: 'one', online: [], results: [] });
    assert.deepEqual(Array.from(await (await send('presence', {})).json()), ['p']);
    const [row] = await (await send('scores', { start: 1, end: 1, player: 'p' })).json();
    assert.equal(row.handsPlayed, 1);
    assert.equal(row.winnings, 5);
  });
};

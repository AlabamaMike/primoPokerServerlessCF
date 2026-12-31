const { DatabaseSync } = require('node:sqlite');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { state, http, pair } = require('./worker-fixtures');
const { GameTableDurableObject } = require('../game-table-do');
const {
  communityRoster,
  standings,
  publishCommunity,
  reserveCommunity,
} = require('../community-room');

function fixtures() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`PRAGMA foreign_keys=OFF;
 CREATE TABLE block_list(blocker_id,blocked_id);
 CREATE TABLE poker_clubs(id,status);
 CREATE TABLE club_members(club,player,role,state);
 INSERT INTO poker_clubs VALUES('a','active'),('z','active');
 INSERT INTO club_members VALUES('a','p','owner','active'),('a','q','manager','active'),
 ('z','p','member','active'),('z','v','owner','active');
 `);
  sql.exec(
    readFileSync(
      resolve(__dirname, '../../../../apps/poker-server/migrations/0028_community.sql'),
      'utf8'
    )
  );
  sql.exec(`INSERT INTO friend_groups VALUES('f','p','friends',1,NULL);
 INSERT INTO group_people VALUES('f','p','pp','owner',1),('f','v','vv','viewer',1),('f','q','qq','player',NULL);
 INSERT INTO community_games(id,series,organizer,circle,home,away,settings,starts,zone,created,state)
 VALUES('t','s','p','f',NULL,NULL,'{}',1,'UTC',1,'scheduled'),
 ('e','s','p',NULL,'a','z','{}',1,'UTC',1,'scheduled')`);
  const db = {
    prepare: text => ({
      bind: (...a) => {
        const stmt = sql.prepare(text);
        const args = text.includes('?1')
          ? [Object.fromEntries(a.map((n, i) => ['?' + (i + 1), n]))]
          : a;
        return {
          first: () => stmt.get(...args),
          all: () => ({ results: stmt.all(...args) }),
          run: () => stmt.run(...args),
        };
      },
    }),
  };
  return { sql, db };
}
test('only the host reserves an approved competition and dual membership cannot double count', async () => {
  const { sql, db } = fixtures();
  try {
    expect(await reserveCommunity(db, 'e', 'v', 1, true)).toBeFalsy();
    expect(await reserveCommunity(db, 'e', 'p', 2, true)).toBeFalsy();
    const row = await reserveCommunity(db, 'e', 'p', 1, true);
    expect(row).toEqual({ home: 'a', away: 'z' });
    const { roles, sides } = await communityRoster(db, 'e', row);
    expect(roles.get('v')).toBe('member');
    expect(roles.get('p')).toBe('owner');
    expect(sides.get('p')).toBe('a');
    const game = {
      tableId: 'e',
      community: { ...row, teams: { p: 'a', v: 'z' } },
      players: new Map([['p', {}]]),
      tournament: { field: [], status: 'registering' },
      lobbyRevision: 4,
    };
    expect(standings(game)[0].entrants).toBe(1);
    await publishCommunity(db, game, {});
    game.tournament = {
      field: ['p', 'v'],
      status: 'completed',
      finishedAt: 1,
      finishes: [
        { playerId: 'v', place: 1, prize: 80 },
        { playerId: 'p', place: 2, prize: 20 },
      ],
    };
    game.lobbyRevision++;
    await publishCommunity(db, game, {});
    await publishCommunity(db, { ...game, lobbyRevision: 1, tournament: undefined }, {});
    const stored = sql.prepare("SELECT state,summary FROM community_games WHERE id='e'").get();
    expect(stored.state).toBe('closed');
    expect(JSON.parse(stored.summary).standings).toEqual([
      { clubId: 'z', entrants: 1, points: 2, prizes: 80 },
      { clubId: 'a', entrants: 1, points: 1, prizes: 20 },
    ]);
    expect(standings({ ...game, community: { ...game.community, away: null } })).toHaveLength(1);
    sql.exec("UPDATE poker_clubs SET status='suspended' WHERE id='z'");
    expect((await communityRoster(db, 'e', row)).roles.size).toBe(0);
  } finally {
    sql.close();
  }
});
test('home game recovery retains privacy and revokes an existing viewer without another client input', async () => {
  const { sql, db } = fixtures();
  try {
    const store = state();
    const game = new GameTableDurableObject(store, {
      DB: db,
      LOBBY_COORDINATOR: {
        idFromName: x => x,
        get: () => ({ fetch: async () => Response.json({}) }),
      },
    });
    const call = http(game);
    const config = {
      id: 't',
      name: 'home',
      gameType: 'texas_holdem',
      gameFormat: 'cash',
      bettingStructure: 'no_limit',
      smallBlind: 5,
      bigBlind: 10,
      ante: 0,
      minBuyIn: 10,
      maxBuyIn: 50,
      maxPlayers: 4,
      timeBank: 10,
    };
    const create = rev =>
      call('/create', { config }, 'POST', { 'X-Community-Revision': rev, 'X-Creator-ID': 'p' });
    expect((await create('2')).status).toBe(409);
    expect((await create('1')).ok).toBe(true);
    expect((await create('1')).ok).toBe(true);
    expect((await call('/state', undefined, 'GET', { 'X-Player-ID': 'q' })).status).toBe(404);
    const h = { 'X-Player-ID': 'v', 'X-Username': 'viewer' };
    expect((await call('/join', { buyIn: 20 }, 'POST', h)).status).toBe(403);
    const peer = pair();
    expect((await call('/socket', undefined, 'GET', { ...h, Upgrade: 'websocket' })).status).toBe(
      101
    );
    sql.exec("INSERT INTO block_list VALUES('v','p')");
    await call('/club/refresh', {}, 'POST');
    expect(peer.close).toHaveBeenCalledWith(4003, expect.any(String));
    expect((await call('/state', undefined, 'GET', h)).status).toBe(404);
    expect((await call('/close', {}, 'POST', { 'X-Player-ID': 'p' })).ok).toBe(true);
  } finally {
    delete globalThis.WebSocketPair;
    sql.close();
  }
});

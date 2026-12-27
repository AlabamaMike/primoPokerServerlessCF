const assert = require('node:assert/strict');
module.exports = function register(test, engine) {
  const { splitPots, startHand, act, settle, foldOnExit } = engine.exports;
  const table = (...stacks) => ({
    players: new Map(
      stacks.map((chips, seat) => [
        String(seat),
        { id: String(seat), position: { seat }, holdId: 'seat' + seat, chips },
      ])
    ),
    config: { bigBlind: 2, smallBlind: 1 },
    handNumber: 0,
    buttonPosition: -1,
    tableId: crypto.randomUUID(),
  });
  const cards = s =>
    s.split(' ').map(c => ({
      rank: c.slice(0, -1),
      suit: { s: 'spades', c: 'clubs', h: 'hearts', d: 'diamonds' }[c.at(-1)],
    }));
  test('folded contributions fund only their layers', () => {
    assert.deepEqual(splitPots({ a: 10, b: 30, c: 50, d: 20 }, ['a', 'b', 'c']), [
      { amount: 40, eligible: ['a', 'b', 'c'] },
      { amount: 50, eligible: ['b', 'c'] },
      { amount: 20, eligible: ['c'] },
    ]);
  });
  test('strongest short stack wins main pot, second wins side, excess returned', () => {
    const t = table(10, 30, 50);
    startHand(t);
    t.players.get('0').holeCards = cards('As Ah');
    t.players.get('1').holeCards = cards('Ks Kh');
    t.players.get('2').holeCards = cards('Qs Qh');
    t.deck = cards('2h 3d 6s 4d 7h 9c Js 5h').reverse();
    for (const id of ['0', '1', '2']) assert.equal(act(t, id, 'all_in'), undefined);
    assert.equal(t.game.phase, 'finished');
    assert.deepEqual(
      t.game.pots.map(p => p.amount),
      [30, 40]
    );
    assert.deepEqual(t.game.refunds, [{ playerId: '2', amount: 20 }]);
    assert(!t.game.winners.some(w => w.playerId === '2'));
    assert.deepEqual(
      [...t.players.values()].map(p => p.chips),
      [30, 40, 20]
    );
    settle(t);
    assert.equal(t.game.pot, 0);
    assert.deepEqual(
      [...t.players.values()].map(p => p.chips),
      [30, 40, 20]
    );
  });
  test('tied pot splits with the odd chip left of dealer and no folded winner', () => {
    const t = table(20, 20, 20);
    startHand(t);
    const g = t.game;
    g.pot = 15;
    g.contributions = { 0: 5, 1: 5, 2: 5 };
    g.communityCards = cards('As Ks Qs Js 10s');
    t.players.get('2').isFolded = true;
    settle(t);
    assert.deepEqual(
      engine.exports.showdownCards(t).map(p => p.playerId),
      ['0', '1']
    );
    assert.deepEqual(g.winners, [
      { playerId: '1', amount: 8 },
      { playerId: '0', amount: 7 },
    ]);
  });
  test('short shove does not reopen a full raise, partial call runs out the board', () => {
    const t = table(100, 13, 100);
    startHand(t);
    assert.ok(act(t, '0', 'raise', 3));
    assert.equal(act(t, '0', 'raise', 10), undefined);
    assert.equal(act(t, '1', 'all_in'), undefined);
    assert.equal(act(t, '2', 'call'), undefined);
    assert.ok(act(t, '0', 'raise', 20));
    assert.equal(act(t, '0', 'call'), undefined);
    assert.equal(t.game.phase, 'flop');
    assert.equal(t.game.activePlayerId, '2');
    assert.equal(act(t, '2', 'all_in'), undefined);
    assert.equal(act(t, '0', 'call'), undefined);
    assert.equal(t.game.communityCards.length, 5);
    assert.equal(t.game.phase, 'finished');
  });
  test('heads-up partial call and blind all-in run out with no phantom turn', () => {
    for (const stacks of [
      [1, 40],
      [10, 4],
      [1, 1],
      [8, 8],
    ]) {
      const t = table(...stacks);
      startHand(t);
      if (t.game.activePlayerId) {
        assert.equal(act(t, '0', 'all_in'), undefined);
        assert.equal(act(t, '1', 'call'), undefined);
      }
      assert.equal(t.game.phase, 'finished');
      assert.equal(
        [...t.players.values()].reduce((n, p) => n + p.chips, 0),
        stacks[0] + stacks[1]
      );
    }
  });
  test('out-of-turn exit preserves the next actor and committed chips', () => {
    const t = table(10, 10, 10, 10);
    startHand(t);
    assert.equal(t.game.activePlayerId, '3');
    foldOnExit(t, t.players.get('1'));
    assert.equal(t.game.activePlayerId, '3');
    assert.equal(t.game.pot, 3);
    assert.equal(act(t, '3', 'fold'), undefined);
    assert.equal(act(t, '0', 'fold'), undefined);
    assert.equal(t.players.get('2').chips, 11);
  });
  test('2–9 seats conserve chips across 160 random deals with all-ins and folds', () => {
    for (let seats = 2; seats <= 9; seats++)
      for (let deal = 0; deal < 20; deal++) {
        const stacks = Array.from({ length: seats }, (_, i) => 1 + ((i * 19 + deal * 3) % 77));
        const total = stacks.reduce((a, b) => a + b, 0);
        const t = table(...stacks);
        startHand(t);
        let n = 0;
        while (t.game.phase !== 'finished') {
          const g = t.game,
            p = t.players.get(g.activePlayerId);
          assert.ok(++n <= seats * 6);
          assert.ok(!p.isFolded && p.chips > 0);
          const choice = (deal + n) % 7;
          const action =
            choice === 0
              ? 'fold'
              : choice === 2
                ? 'all_in'
                : p.currentBet < g.currentBet
                  ? 'call'
                  : 'check';
          assert.equal(act(t, p.id, action), undefined);
          assert.equal(
            [...t.players.values()].reduce((s, p) => s + p.chips, g.pot),
            total
          );
        }
      }
  });

  test('a wheel loses to six-high and two trips use the higher set for a full house', () => {
    const { Hand } = engine.exports;
    assert(
      Hand.compareHands(
        Hand.evaluate(cards('Ah 2h 3s 4s 5d')),
        Hand.evaluate(cards('2c 3h 4d 5c 6d'))
      ) > 0
    );
    assert.equal(Hand.evaluate(cards('2c 2h 2d 8s 8d 8h 4s')).highCard, '8');
  });

  function memoryObject() {
    const db = new Map();
    const storage = {
      get: async key => structuredClone(db.get(key)),
      put: async (key, value) => {
        for (const [k, v] of Object.entries(typeof key === 'string' ? { [key]: value } : key))
          db.set(k, structuredClone(v));
      },
      transaction: async callback => callback(storage),
      setAlarm: async time => db.set('alarm', time),
      deleteAlarm: async () => db.delete('alarm'),
    };
    return { storage, blockConcurrencyWhile: fn => fn(), getWebSockets: () => [] };
  }
  test('lost reserve and settlement responses replay exactly once after both objects restart', async () => {
    const { GameTableDurableObject, WalletManagerDurableObject } = engine.exports;
    const seatState = memoryObject(),
      walletState = memoryObject();
    const env = { WALLET_HMAC_SECRET: crypto.randomUUID() };
    let drop = false;
    const wallet = () => new WalletManagerDurableObject(walletState, env);
    env.WALLET_DO = {
      idFromName: n => n,
      get: () => ({
        fetch: async req => {
          const res = await wallet().fetch(req);
          assert.equal(res.status, 200);
          if (drop) {
            drop = false;
            throw Error('lost response');
          }
          return res;
        },
      }),
    };
    const tableId = crypto.randomUUID(),
      playerId = crypto.randomUUID();
    const table = () => new GameTableDurableObject(seatState, env);
    const run = (path, data) =>
      table().fetch(
        new Request('http://internal/' + path, {
          headers: { 'X-Player-ID': playerId, 'X-Username': 'testuser' },
          method: 'POST',
          body: JSON.stringify(data ?? {}),
        })
      );
    const funds = async () =>
      (
        await (
          await wallet().fetch(new Request('http://wallet/wallet?playerId=' + playerId))
        ).json()
      ).data;
    assert.equal(
      (
        await run('create', {
          config: {
            id: tableId,
            gameType: 'texas_holdem',
            gameFormat: 'cash',
            bettingStructure: 'no_limit',
            minBuyIn: 10,
            maxBuyIn: 200,
            smallBlind: 1,
            bigBlind: 2,
            ante: 0,
            maxPlayers: 2,
          },
        })
      ).status,
      200
    );
    drop = true;
    await assert.rejects(run('join', { buyIn: 100 }), /lost response/);
    assert.equal((await funds()).availableBalance, 9900);
    await table().alarm();
    assert.equal((await (await run('state')).json()).playerCount, 1);
    assert.equal((await funds()).frozenAmount, 100);
    drop = true;
    await assert.rejects(run('leave'), /lost response/);
    assert.equal((await funds()).availableBalance, 10000);
    await table().alarm();
    assert.equal((await (await run('state')).json()).playerCount, 0);
    assert.equal((await funds()).frozenAmount, 0);
    const ledger = await walletState.storage.get('walletState');
    assert.deepEqual(
      Array.from(ledger.transactions[playerId], x => x.type),
      ['deposit', 'buy_in', 'cash_out']
    );
  });

  test('Omaha high must use two hole cards and three board cards, pot limit caps a raise', () => {
    const t = table(100, 100);
    Object.assign(t.config, { gameType: 'omaha', bettingStructure: 'pot_limit' });
    startHand(t);
    assert.equal(t.players.get('0').holeCards.length, 4);
    assert.match(act(t, '0', 'raise', 6), /pot limit/i);
    assert.equal(act(t, '0', 'raise', 5), undefined);
    // The royal flush on board cannot be played. A single spade cannot make a flush.
    t.players.get('0').holeCards = cards('9s Ah Ad 5c');
    t.players.get('1').holeCards = cards('2s 3s 7h 6c');
    assert.equal(act(t, '1', 'call'), undefined);
    t.game.communityCards = cards('As Ks Qs Js 10s');
    settle(t);
    assert.deepEqual(t.game.winners, [{ playerId: '1', amount: 12 }]);
  });

  test('live pots require an all-in cap and matched side action', () => {
    const t = table(50, 600, 600);
    Object.assign(t.config, { smallBlind: 5, bigBlind: 10 });
    startHand(t);
    assert.deepEqual(t.game.sidePots, []);
    assert.equal(act(t, '0', 'all_in'), undefined);
    assert.equal(act(t, '1', 'raise', 315), undefined);
    assert.deepEqual(t.game.sidePots, []);
    assert.equal(act(t, '2', 'call'), undefined);
    assert.deepEqual(t.game.sidePots, [540]);
    assert.equal(t.game.pot, 690);
  });

  test('an unfunded legacy hand retires without minting wallet chips on restart', async () => {
    const state = memoryObject();
    const t = table(100, 100);
    Object.assign(t.config, { id: t.tableId });
    startHand(t);
    for (const p of t.players.values()) delete p.holdId;
    Object.assign(t, {
      spectators: [],
      seatReservations: [],
      createdAt: Date.now(),
      lobbyRevision: 1,
    });
    await state.storage.put('tableState', t);
    const reboot = () => new engine.exports.GameTableDurableObject(state, {});
    const result = await reboot().fetch(
      new Request('http://internal/action', {
        method: 'POST',
        headers: { 'X-Player-ID': t.game.activePlayerId },
        body: JSON.stringify({ action: 'fold' }),
      })
    );
    assert.equal(result.status, 200);
    const view = await (await reboot().fetch(new Request('http://internal/state'))).json();
    assert.equal(view.playerCount, 0);
  });

  test('a busted socket receives the final state and can sync after reloading the object', async () => {
    const state = memoryObject();
    const t = table(20, 20);
    Object.assign(t.config, { id: t.tableId, gameType: 'texas_holdem', maxPlayers: 2 });
    startHand(t);
    Object.assign(t.players.get('0'), { holeCards: cards('As Ah') });
    Object.assign(t.players.get('1'), {
      holeCards: cards('Ks Kh'),
      socketId: 'one',
      username: 'short',
    });
    t.deck = cards('2h 3d 6s 4d 7h 9c Js 5h').reverse();
    assert.equal(act(t, '0', 'all_in'), undefined);
    const received = [];
    const ws = {
      readyState: 1,
      deserializeAttachment: () => ({ playerId: '1', socketId: 'one', username: 'short' }),
      send: message => received.push(JSON.parse(message)),
    };
    state.getWebSockets = () => [ws];
    Object.assign(t, {
      spectators: [],
      seatReservations: [],
      createdAt: Date.now(),
      lobbyRevision: 1,
    });
    await state.storage.put('tableState', t);
    const settlements = [];
    const env = {
      WALLET_HMAC_SECRET: crypto.randomUUID(),
      WALLET_DO: {
        idFromName: String,
        get: () => ({
          fetch: async req => {
            settlements.push(await req.json());
            return Response.json({ success: true });
          },
        }),
      },
    };
    const restart = () => new engine.exports.GameTableDurableObject(state, env);
    const response = await restart().fetch(
      new Request('http://internal/action', {
        headers: { 'X-Player-ID': '1' },
        method: 'POST',
        body: JSON.stringify({ action: 'call' }),
      })
    );
    assert.equal(response.status, 200);
    assert.equal(settlements.length, 1);
    assert.equal(settlements[0].amount, 0);
    const types = received.map(m => m.type);
    assert(types.includes('hand_complete'));
    assert(types.indexOf('player_stood_up') > types.indexOf('hand_complete'));
    assert(types.indexOf('table_state_update') > types.indexOf('player_stood_up'));
    await restart().webSocketMessage(ws, JSON.stringify({ type: 'request_state_sync' }));
    assert.equal(received.at(-1).type, 'state_sync_response');
    assert.equal(received.at(-1).payload.isSpectator, true);
    assert.equal(received.at(-1).payload.isPlayer, false);
  });

  test('registration expiry and interrupted tournament payouts recover through durable alarms', async () => {
    const { GameTableDurableObject, WalletManagerDurableObject } = engine.exports;
    const wallets = memoryObject(), seats = memoryObject();
    const env = { WALLET_HMAC_SECRET: crypto.randomUUID() };
    const wallet = () => new WalletManagerDurableObject(wallets, env);
    let drop = false;
    env.WALLET_DO = {idFromName:n=>n,get:()=>({fetch:async req=>{
      const result = await wallet().fetch(req);
      if (drop) { drop = false; throw Error('payout response lost'); }
      return result;
    }})};
    const table = () => new GameTableDurableObject(seats, env);
    const player = crypto.randomUUID(), id=crypto.randomUUID();
    const call = (path,data={}) => table().fetch(new Request('https://internal/'+path,{
      method:'POST',headers:{'X-Player-ID':player,'X-Creator-ID':player,'X-Username':'player'},
      body:JSON.stringify(data)
    }));
    const config = {id,name:'test',gameType:'texas_holdem',gameFormat:'tournament',
      bettingStructure:'no_limit',minBuyIn:50,maxBuyIn:50,smallBlind:1,bigBlind:2,ante:0,maxPlayers:2};
    assert.equal((await call('create-tournament',{config,handsPerLevel:2})).status,200);
    assert.equal((await call('tournament/register')).status,200);
    const snapshot = await seats.storage.get('tableState');
    snapshot.tournament.expiresAt = Date.now()-10;
    await seats.storage.put('tableState',snapshot);
    drop = true;
    await table().alarm();
    await table().alarm();
    assert.equal((await (await call('tournament')).json()).status,'cancelled');
    const funds = (await (await wallet().fetch(new Request('http://wallet/wallet?playerId='+player))).json()).data;
    assert.equal(funds.availableBalance,10000);
    assert.equal(funds.frozenAmount,0);
    assert.equal((await call('tournament/register')).status,409);
  });

  test('a new level, a disconnected entrant and a lost prize receipt survive separate restarts', async () => {
    const { GameTableDurableObject, WalletManagerDurableObject } = engine.exports;
    const seats = memoryObject(), wallets = memoryObject();
    const env = { WALLET_HMAC_SECRET: crypto.randomUUID() };
    const wallet = () => new WalletManagerDurableObject(wallets,env);
    let losePrizeReceipt = true;
    env.WALLET_DO = {idFromName:n=>n,get:()=>({fetch:async req=>{
      const operation = await req.clone().json();
      const response = await wallet().fetch(req);
      assert(response.ok);
      if (operation.kind === 'settle' && operation.amount === 200 && losePrizeReceipt) {
        losePrizeReceipt = false;
        throw Error('lost prize receipt');
      }
      return response;
    }})};
    const [a,b,id] = Array.from({length:3},()=>crypto.randomUUID());
    const restart = () => new GameTableDurableObject(seats,env);
    const call = (player,path,data={}) => restart().fetch(new Request('https://internal/'+path,{
      method:'POST',headers:{'X-Player-ID':player,'X-Creator-ID':player,'X-Username':'tester'},
      body:JSON.stringify(data)
    }));
    const config = {id,name:'SNG',gameType:'texas_holdem',gameFormat:'tournament',
      bettingStructure:'no_limit',minBuyIn:100,maxBuyIn:100,smallBlind:1,bigBlind:2,ante:0,maxPlayers:2};
    assert((await call(a,'create-tournament',{config,handsPerLevel:1})).ok);
    for (const player of [a,b]) assert((await call(player,'tournament/register')).ok);
    assert((await call(a,'action',{action:'fold'})).ok);
    let state = await seats.storage.get('tableState');
    assert.equal(state.config.bigBlind,2);
    new Map(state.players).get(a).disconnectAt = Date.now()+30000;
    state.nextHand = Date.now()-1;
    await seats.storage.put('tableState',state);
    await restart().alarm();
    state = await seats.storage.get('tableState');
    assert.equal(state.handNumber,2);
    assert.equal(state.config.bigBlind,4);
    const players = new Map(state.players);
    assert.equal(players.get(a).holeCards.length,2);
    players.get(b).holeCards = cards('As Ah');
    players.get(a).holeCards = cards('Ks Kh');
    state.deck = cards('2h 3d 6s 4d 7h 9c Js 5h').reverse();
    await seats.storage.put('tableState',state);
    assert((await call(b,'action',{action:'all_in'})).ok);
    await assert.rejects(call(a,'action',{action:'call'}),/lost prize receipt/);
    assert.equal((await seats.storage.get('tableState')).tournament.status,'settling');
    await restart().alarm();
    await restart().alarm();
    const result = await (await call(a,'tournament')).json();
    assert.equal(result.status,'completed');
    assert.equal(result.winnerId,b);
    // Fetch responses and Jest use different Array prototypes.
    assert(Array.isArray(result.eliminated));
    assert.deepEqual(Array.from(result.eliminated),[a]);
    for (const player of [a,b]) {
      const funds = (await (await wallet().fetch(new Request('https://wallet/wallet?playerId='+player))).json()).data;
      assert.equal(funds.availableBalance,player === a ? 9900 : 10100);
      assert.equal(funds.frozenAmount,0);
    }
  });
};

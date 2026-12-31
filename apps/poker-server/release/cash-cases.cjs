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
  test('unique assignments and minimal movements through successive uneven eliminations',()=>{
    // The legacy deck emits one identical deprecation notice for each deal.
    const warn=console.warn;
    console.warn=(...args)=>{
      if(!String(args[0]).startsWith('DeckManager.shuffle() is deprecated'))warn(...args);
    };
    try {
      const {prepareTournamentHand}=engine.exports;
      for(let capacity=3;capacity<=9;capacity++){
        for(let initial=capacity+1;initial<=4*capacity;initial++){
          const t=table(...Array(initial).fill(1000));
          Object.assign(t.config,{minBuyIn:1000,maxPlayers:initial});
          const event=t.tournament={status:'registering',seatsPerTable:capacity,
            handsPerLevel:100,initialBlind:2,field:[],eliminated:[]};
          let previous=[];
          while(t.players.size>=2){
            assert(prepareTournamentHand(t));
            const boards=event.boards;
            assert.equal(boards.length,Math.ceil(t.players.size/capacity));
            const ids=boards.flatMap(b=>b.ids);
            assert.equal(ids.length,t.players.size);
            assert.deepEqual(new Set(ids),new Set(t.players.keys()));
            const sizes=boards.map(b=>b.ids.length);
            assert(Math.max(...sizes)-Math.min(...sizes)<=1);
            for(const b of boards){
              assert(b.ids.includes(b.game.dealerId));
              assert(b.ids.includes(b.game.activePlayerId));
              b.ids.forEach((id,i)=>{
                assert.equal(t.players.get(id).holdId,'seat'+id);
                assert.equal(t.players.get(id).position.seat,i);
              });
            }
            if(previous.length===boards.length){
              const retained=previous.map(ids=>ids.filter(id=>t.players.has(id)));
              const counts=retained.map(ids=>ids.length);
              if(Math.max(...counts)-Math.min(...counts)<=1)
                assert.deepEqual(boards.map(b=>b.ids),retained);
            }
            assert.equal(prepareTournamentHand(t),false);
            previous=boards.map(b=>b.ids.slice());
            for(const b of boards)b.game.phase='finished';
            event.roundSettled=true;
            t.players.delete(ids[(initial+t.players.size*3)%ids.length]);
          }
        }
      }
    } finally { console.warn=warn; }
  });
  test('short blind payments and dealt seat order survive settlement', () => {
    const t=table(100,1);
    t.players.get('0').username='Alice';
    t.players.get('1').username='Bob';
    t.players.get('1').position.seat=5;
    assert(startHand(t));
    assert.deepEqual(t.game.blindPosts,[
      {playerId:'0',type:'small_blind',amount:1},
      {playerId:'1',type:'big_blind',amount:1}
    ]);
    assert.deepEqual(t.game.seats,[{id:'0',username:'Alice',seat:0,openingStack:100},{id:'1',username:'Bob',seat:5,openingStack:1}]);
  });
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
  test('folds refund only unmatched chips, including the blind and prior streets', () => {
    const headsUp = table(100, 100);
    startHand(headsUp);
    assert.equal(act(headsUp, '0', 'fold'), undefined);
    assert.deepEqual(headsUp.game.refunds, [{ playerId: '1', amount: 1 }]);
    assert.deepEqual(headsUp.game.winners, [{ playerId: '1', amount: 2 }]);
    assert.deepEqual([...headsUp.players.values()].map(p => p.chips), [99, 101]);

    const t = table(100, 100, 100);
    startHand(t);
    for (const [id, action, amount] of [
      ['0', 'call'], ['1', 'call'], ['2', 'check'], ['1', 'bet', 8],
      ['2', 'raise', 20], ['0', 'fold'], ['1', 'fold']
    ]) assert.equal(act(t, id, action, amount), undefined);
    const g = t.game;
    assert.deepEqual(g.refunds, [{ playerId: '2', amount: 12 }]);
    assert.deepEqual(g.winners, [{ playerId: '2', amount: 22 }]);
    assert.deepEqual(g.contributions, { 0: 2, 1: 10, 2: 10 });
    assert.deepEqual(g.pots.map(p => p.amount), [22]);
    assert.deepEqual(g.pots[0].awards, g.winners);
    settle(t);
    assert.deepEqual([...t.players.values()].map(p => p.chips), [98, 90, 112]);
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
      get: async key => structuredClone(Array.isArray(key)
        ? new Map(key.filter(k => db.has(k)).map(k => [k,db.get(k)])) : db.get(key)),
      list: async ({ prefix, startAfter = '', limit }) => structuredClone(new Map(
        [...db].filter(([key]) => key.startsWith(prefix) && key > startAfter).sort().slice(0, limit)
      )),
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
  test('both promotion legs survive wallet restarts as one signed, permanent receipt',async()=>{
    const { WalletManagerDurableObject, sendWallet }=engine.exports;
    const state=memoryObject(),env={WALLET_HMAC_SECRET:crypto.randomUUID()};
    const wallet=()=>new WalletManagerDurableObject(state,env);
    const input={action:'award',player:crypto.randomUUID(),sponsor:crypto.randomUUID(),campaign:'SPRING',welcome:500,bonus:100};
    const request=data=>new Request('https://wallet/wallet/promotions',{method:'POST',body:JSON.stringify(data)});
    const send=data=>sendWallet(wallet(),request(data),env);
    assert.equal((await wallet().fetch(request(input))).status,401);
    for(const invalid of [{sponsor:input.player},{welcome:0.5},{bonus:2001},{sponsor:null},{campaign:'?'}])
      assert.equal((await send({...input,...invalid})).status,400);
    const first=await (await send(input)).json();
    assert(first.data.welcomeTx&&first.data.bonusTx);
    assert.deepEqual(await (await send(input)).json(),first);
    assert.equal((await send({...input,campaign:'FALL'})).status,409);
    for(const [id,amount,tx] of [[input.player,500,first.data.welcomeTx],[input.sponsor,100,first.data.bonusTx]]){
      const ledger=await state.storage.get('wallet:v2:account:'+id);
      assert.equal(ledger.wallet.balance,10000+amount);
      assert.equal(ledger.transactions.length,2);
      assert.equal(ledger.transactions.at(-1).id,tx);
    }
    const totals=(await (await send({action:'totals',codes:['SPRING','FALL']})).json()).data;
    assert.deepEqual({...totals.SPRING},{count:1,welcome:500,bonus:100});
    assert.deepEqual({...totals.FALL},{count:0,welcome:0,bonus:0});
    assert.equal((await send({action:'totals',codes:Array(51).fill('BAD')})).status,400);
    assert.equal((await send({action:'totals',codes:['!']})).status,400);
    assert.equal((await wallet().fetch(new Request('https://wallet/wallet/promotions'))).status,405);
    for(const invalid of [{player:0},{sponsor:'no'},{campaign:null},{bonus:-1},{welcome:2001},{welcome:0},{bonus:1.5}])
      assert.equal((await send({...input,...invalid})).status,400);
    const direct=await (await send({...input,player:crypto.randomUUID(),sponsor:null,bonus:0})).json();
    assert(direct.data.welcomeTx&&!direct.data.bonusTx);
  });
  test('staff wallet receipts survive a restart and preserve rejected debits', async () => {
    const { WalletManagerDurableObject, sendWallet } = engine.exports;
    const state = memoryObject(), env = { WALLET_HMAC_SECRET: crypto.randomUUID() };
    const wallet = () => new WalletManagerDurableObject(state,env);
    const debit = { actor:crypto.randomUUID(), playerId:crypto.randomUUID(), action:'adjust',
      amount:-10001, id:crypto.randomUUID() };
    const request = body=>new Request('https://wallet/wallet/staff',{method:'POST',body:JSON.stringify(body)});
    const send = body=>sendWallet(wallet(),request(body),env);
    assert.equal((await wallet().fetch(request(debit))).status,401);
    assert.equal((await send(debit)).status,409);
    const credit = {...debit,id:crypto.randomUUID(),amount:100};
    const result = await (await send(credit)).json();
    assert.equal(result.data.balance,10100);
    assert.equal((await (await send(credit)).json()).data.transactionId,result.data.transactionId);
    assert.equal((await send({...credit,amount:200})).status,409);
    assert.equal((await send(debit)).status,409);
    const ledger = await (await send({...debit,action:'wallet'})).json();
    assert.equal(ledger.data.available,10100);
    assert.equal(ledger.data.transactions.filter(t=>t.type==='adjustment').length,1);
  });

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
    const ledger = await walletState.storage.get('wallet:v2:account:' + playerId);
    assert.deepEqual(
      Array.from(ledger.transactions, x => x.type),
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

  test('each live turn persists exactly one recoverable snapshot and alarm', async () => {
    const state = memoryObject();
    const t = table(100, 100);
    Object.assign(t.config, { id: t.tableId, gameType: 'texas_holdem', maxPlayers: 2, timeBank: 30 });
    startHand(t);
    Object.assign(t, { spectators: [], seatReservations: [], createdAt: Date.now(), lobbyRevision: 1 });
    await state.storage.put('tableState', t);
    let writes = 0, alarms = 0;
    const { put, setAlarm } = state.storage;
    state.storage.put = (...args) => { writes++; return put(...args); };
    state.storage.setAlarm = (...args) => { alarms++; return setAlarm(...args); };
    for (let turn = 1; turn <= 7; turn++) {
      const game = (await state.storage.get('tableState')).game;
      const room = new engine.exports.GameTableDurableObject(state, {});
      const response = await room.fetch(new Request('http://internal/action', {
        method: 'POST',
        headers: { 'X-Player-ID': game.activePlayerId },
        body: JSON.stringify({ action: turn === 1 ? 'call' : 'check' }),
      }));
      assert.equal(response.status, 200);
      assert.equal(writes, turn);
      assert.equal(alarms, turn);
      const next = (await state.storage.get('tableState')).game;
      assert(next.activePlayerId && next.deadline);
      assert.equal(await state.storage.get('alarm'), next.deadline);
      assert.equal(next.communityCards.length, [0, 3, 3, 4, 4, 5, 5][turn - 1]);
    }
  });
  test('tagged seat recovery avoids decoding viewers and falls back for pre-upgrade sockets', async () => {
    const state = memoryObject(), t = table(100, 100);
    Object.assign(t.config, { id: t.tableId, gameType: 'texas_holdem', maxPlayers: 2 });
    Object.assign(t, { spectators: [], seatReservations: [], createdAt: Date.now(), lobbyRevision: 1 });
    t.players.get('0').socketId = 'seat-token';
    await state.storage.put('tableState', t);
    const seat = { readyState: 1, deserializeAttachment: () => ({ playerId: '0', socketId: 'seat-token' }) };
    let reads = 0;
    const viewer = { readyState: 1, deserializeAttachment: () => { reads++; return { playerId: 's' } } };
    for (const tagged of [true, false]) {
      state.getWebSockets = tag => tag ? (tagged && tag==='seat:0' ? [seat] : []) : [seat, ...Array(100).fill(viewer)];
      const room = new engine.exports.GameTableDurableObject(state, {});
      assert(await room.load());
      assert.equal(reads,tagged ? 0 : 100);
      assert.equal(room.state.players.get('0').disconnectAt, undefined);
    }
    state.getWebSockets = () => [];
    const empty = new engine.exports.GameTableDurableObject(state, {});
    assert(await empty.load());
    assert(empty.state.players.get('0').disconnectAt > Date.now());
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
    let attachment={ playerId:'1',socketId:'one',username:'short' };
    const ws = {
      readyState: 1,
      serializeAttachment: data=>{attachment=structuredClone(data)},
      deserializeAttachment: () => structuredClone(attachment),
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
    const knownVersion=received.at(-1).payload.currentVersion;
    assert(!received.at(-1).payload.profile);
    await restart().webSocketMessage(ws,JSON.stringify({type:'request_state_sync',payload:{compact:true,knownVersion,profile:true}}));
    assert(!received.at(-1).payload.profile);
    assert.equal(received.at(-1).payload.syncResult.type,'unchanged');
    assert(!received.at(-1).payload.tableState);
    let closed;
    ws.close=code=>{closed=code};
    for(let i=0;i<9;i++)await restart().webSocketMessage(ws,JSON.stringify({type:'sync_state'}));
    assert.equal(closed,1008);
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

  function eventFixture(maxPlayers = 4) {
    const { GameTableDurableObject, WalletManagerDurableObject } = engine.exports;
    const seats = memoryObject(), wallets = memoryObject(), results = [];
    const env = {WALLET_HMAC_SECRET:crypto.randomUUID()};
    const wallet = () => new WalletManagerDurableObject(wallets,env);
    const fixture = {seats, results, lost: false};
    env.LOBBY_COORDINATOR = {idFromName:n=>n, get:()=>({fetch:async (_,init)=>{
      results.push(...(JSON.parse(init.body).results??[]));
      return Response.json({});
    }})};
    env.WALLET_DO = {idFromName:n=>n,get:()=>({fetch:async req=>{
      const op = await req.clone().json(), response = await wallet().fetch(req);
      if (fixture.lost && op.kind === 'settle' && op.amount > 0) {
        fixture.lost = false;
        throw Error('lost payout receipt');
      }
      return response;
    }})};
    const ids = Array.from({length:maxPlayers+3},()=>crypto.randomUUID());
    const config = {id:crypto.randomUUID(),name:'MTT',gameType:'texas_holdem',gameFormat:'tournament',
      bettingStructure:'no_limit',minBuyIn:101,maxBuyIn:101,smallBlind:1,bigBlind:2,ante:0,maxPlayers};
    const table = () => new GameTableDurableObject(seats,env);
    const call = (id,path,data={}) => table().fetch(new Request('https://internal/'+path,{
      method:'POST',headers:{'X-Player-ID':id,'X-Creator-ID':id,'X-Username':'tester'},body:JSON.stringify(data)
    }));
    return Object.assign(fixture,{ids,call,table,config,env,
      create: settings=>call(ids[0],'create-tournament',{config,handsPerLevel:1,settings}),
      read: ()=>seats.storage.get('tableState'),
      save: state=>seats.storage.put('tableState',state),
      balance: async id=>(await (await wallet().fetch(new Request('https://wallet/wallet?playerId='+id))).json()).data,
    });
  }

  test('club room authority is reloaded across eviction and wallet holds survive forced exits',async()=>{
    const {DatabaseSync}=require('node:sqlite');
    const db=new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE players(id TEXT PRIMARY KEY)');
      for(const name of ['0018_inbox','0020_clubs']){
        const sql=require('node:fs').readFileSync(__dirname+'/../migrations/'+name+'.sql','utf8');
        db.exec(sql.split('CREATE TRIGGER')[0]);
      }
      const {env,ids,config,call,balance,read,table}=eventFixture(2);
      const [a,b,c]=ids;
      env.DB={
        prepare:sql=>({bind:(...args)=>({all:()=>{
          const results=db.prepare(sql).all(...args);
          return {results,meta:{changes:db.prepare('SELECT changes() n').get().n}};
        }})}),
        batch:async ops=>ops.map(op=>op.all())
      };
      for(const id of ids)db.prepare("INSERT INTO players VALUES(?)").run(id);
      const clubId=crypto.randomUUID();
      db.prepare("INSERT INTO poker_clubs VALUES(?,'Group','',?,'active',1,1,'stamp')").run(clubId,clubId);
      for(const [id,role] of [[a,'owner'],[b,'member']])db.prepare("INSERT INTO club_members VALUES(?,?,?,'active',1)").run(clubId,id,role);
      config.gameFormat='cash';
      assert.equal((await call(b,'create',{config,clubId})).status,403);
      assert((await call(a,'create',{config,clubId})).ok);
      assert.equal((await call(c,'state')).status,404);
      assert.equal((await call(c,'join',{buyIn:101})).status,404);
      assert.equal((await call(b,'close')).status,403);
      for(const id of [a,b])assert((await call(id,'join',{buyIn:101})).ok);
      assert.equal((await call(a,'close')).status,409);
      assert((await read()).config.isPrivate);
      db.prepare("UPDATE club_members SET state='banned' WHERE player=?").run(b);
      assert((await call(a,'club/refresh')).ok);
      assert.equal((await call(b,'state')).status,404);
      assert((await call(a,'leave')).ok);
      assert.equal((await balance(a)).availableBalance+(await balance(b)).availableBalance,20000);
      assert((await call(a,'close')).ok);
      assert.equal((await call(a,'state')).status,404);
      assert(db.prepare('SELECT closed FROM club_rooms').get().closed);
      const next=eventFixture(3);
      next.env.DB=env.DB;
      db.prepare("UPDATE club_members SET state='active' WHERE player=?").run(b);
      assert((await next.call(a,'create-tournament',{config:next.config,clubId,handsPerLevel:3})).ok);
      assert((await next.call(b,'tournament/register')).ok);
      assert.equal((await next.call(b,'tournament/pause')).status,403);
      assert((await next.call(a,'tournament/pause')).ok);
      db.exec("UPDATE poker_clubs SET status='suspended'");
      await next.table().alarm();
      assert.equal((await next.balance(b)).frozenAmount,0);
      assert.equal((await next.read()).tournament.status,'cancelled');
    }finally{db.close()}
  });
  test('event schedule, host controls, FIFO promotion, cancellation and short field refunds', async () => {
    const {ids,call,create,read,save,table,balance} = eventFixture(3);
    const [a,b,c,d,e] = ids;
    const op = (id,action,data)=>call(id,'tournament/'+action,data);
    const startsAt = Date.now()+60000;
    for (const invalid of [{minPlayers:4},{prizePercentages:[35,65]},{prizePercentages:[90]},
      {prizePercentages:[80,15,5]},{startsAt:0},{startsAt:startsAt+30*86400000}])
      assert.equal((await create(invalid)).status,400);
    assert((await create({startsAt,minPlayers:3})).ok);
    assert.equal(await table().durableObjectState.storage.get('alarm'),startsAt);
    assert.equal((await op(b,'pause')).status,403);
    assert((await op(a,'pause')).ok);
    assert.equal((await op(b,'register')).status,409);
    assert((await op(a,'resume')).ok);
    for (const id of [a,b,c]) assert((await op(id,'register')).ok);
    assert.equal((await op(a,'start')).status,409);
    assert.equal((await op(a,'waitlist')).status,409);
    for (const id of [d,e]) assert((await op(id,'waitlist')).ok);
    assert.equal((await balance(d)).frozenAmount,0);
    assert.equal((await (await op(e,'registrations')).json()).waitlistPosition,2);
    assert.equal((await op(b,'remove',{playerId:c})).status,403);
    assert((await op(a,'remove',{playerId:c})).ok);
    assert.equal((await balance(c)).frozenAmount,0);
    assert.equal((await balance(d)).frozenAmount,101);
    assert((await op(e,'unregister')).ok);
    assert((await op(a,'unregister')).ok);
    const state = await read();
    state.tournament.expiresAt = Date.now()-1;
    await save(state);
    await table().alarm();
    assert.equal((await read()).tournament.status,'cancelled');
    for (const id of [b,d]) assert.equal((await balance(id)).frozenAmount,0);
  });

  test('parallel deals, shared bubble, lost lower prize receipt and final table conserve the full pool', async () => {
    const f = eventFixture();
    const {ids,call,create,read,save,table,balance,results} = f;
    const field = ids.slice(0,4);
    assert((await create({seatsPerTable:3, minPlayers:3,prizePercentages:[55,30,15]})).ok);
    for (const id of field) assert((await call(id,'tournament/register')).ok);
    assert.equal((await call(ids[0],'state?table=3')).status,404);
    const second = await (await call(ids[0],'state?table=2')).json();
    assert.equal(second.tableNumber,2);
    assert.equal(second.players.length,2);
    assert.equal(JSON.stringify(second).includes('holeCards'),false);
    const play = async (index, lose=false)=>{
      const state = await read(), board = state.tournament.boards[index];
      const [a,b] = board.ids;
      new Map(state.players).get(a).holeCards = cards('As Ah');
      new Map(state.players).get(b).holeCards = cards('Ks Kh');
      board.deck = cards('2h 3d 6s 4d 7h 9c Js 5h').reverse();
      await save(state);
      const first = board.game.activePlayerId;
      assert((await call(first,'action',{action:'all_in'})).ok);
      f.lost = lose;
      const response = call(first===a ? b : a,'action',{action:'call'});
      if (lose) await assert.rejects(response,/lost payout receipt/);
      else assert((await response).ok);
    };
    await play(1);
    assert.equal((await read()).players.length,4);
    assert.equal((await read()).nextHand,undefined);
    await play(0,true);
    await table().alarm();
    const between = await read();
    assert.equal(between.players.length,2);
    assert.equal(between.tournament.finishes.length,2);
    assert.equal(between.tournament.finishes.reduce((sum,f)=>sum+f.prize,0),60);
    between.nextHand = Date.now()-1;
    await save(between);
    await table().alarm();
    const final = await read();
    assert.equal(final.tournament.boards.length,1);
    assert.equal(final.config.bigBlind,4);
    await play(0);
    await table().alarm();
    const event = await (await call(ids[0],'tournament')).json();
    assert.equal(event.status,'completed');
    assert.deepEqual(Array.from(event.finishes,x=>x.place),[1,2,3,3]);
    assert.deepEqual(Array.from(event.finishes,x=>x.prize),[223,121,30,30]);
    assert.deepEqual(results.map(r=>r.hand),[1,2,3]);
    assert.deepEqual(results.map(r=>r.detail.tableNumber),[2,1,1]);
    for (const {playerId,prize} of event.finishes) {
      const funds = await balance(playerId);
      assert.equal(funds.frozenAmount,0);
      assert.equal(funds.availableBalance,9899+prize);
    }
  });

  test('four tables start from a durable schedule and expire independent turn clocks', async () => {
    const {ids,call,create,read,save,table} = eventFixture(36);
    assert((await create({startsAt:Date.now()+60000})).ok);
    for (const id of ids.slice(0,36)) assert((await call(id,'tournament/register')).ok);
    let state = await read();
    assert.equal(state.tournament.status,'registering');
    state.tournament.expiresAt = Date.now()-1;
    await save(state);
    await table().alarm();
    state = await read();
    assert.equal(state.tournament.boards.length,4);
    for (const board of state.tournament.boards) {
      assert.equal(board.ids.length,9);
      board.game.deadline = Date.now()-1;
    }
    await save(state);
    await table().alarm();
    for (const b of (await read()).tournament.boards) assert.equal(b.actions[0].automatic,true);
  });

  test('a balanced partial field preserves every surviving seat and wallet hold', async () => {
    const {ids,call,create,read,save,table} = eventFixture(7);
    const [a,b] = ids;
    assert((await create({seatsPerTable:3,minPlayers:4})).ok);
    assert.equal((await call(a,'tournament/start')).status,409);
    for (const id of ids.slice(0,6)) assert((await call(id,'tournament/register')).ok);
    assert.equal((await call(b,'tournament/start')).status,403);
    assert((await call(a,'tournament/start')).ok);
    let state = await read();
    const before = new Map(state.players);
    const [first,second] = state.tournament.boards;
    const [winner,loser] = first.ids;
    before.get(winner).holeCards = cards('As Ah');
    before.get(loser).holeCards = cards('Ks Kh');
    first.deck = cards('2h 3d 6s 4d 7h 9c Js 5h').reverse();
    await save(state);
    for (const [index,actions] of [[0,['all_in','call','fold']],[1,['fold','fold']]]) {
      for (const action of actions) {
        const actor = (await read()).tournament.boards[index].game.activePlayerId;
        assert((await call(actor,'action',{action})).ok);
      }
    }
    state = await read();
    assert.equal(state.players.length,5);
    state.nextHand = Date.now()-1;
    await save(state);
    await table().alarm();
    const next = await read();
    const [left,right] = next.tournament.boards;
    assert.equal(left.ids.length,2);
    assert.deepEqual(right.ids,second.ids);
    assert.equal(left.ids.filter(id=>second.ids.includes(id)).length,0);
    assert.equal(new Set([...left.ids,...right.ids]).size,5);
    for (const [id,player] of next.players) assert.equal(player.holdId,before.get(id).holdId);
  });
};

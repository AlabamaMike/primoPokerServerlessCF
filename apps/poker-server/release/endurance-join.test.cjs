const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reconcileJoin } = require('./endurance-join.cjs');

const user = { id: 'self', room: { id: 'room' }, net: -3 };
const ok = () => {};

function proof(seated, blind = 2) {
  const player = {
    id: 'self',
    seatIndex: 1,
    chips: 150 - blind,
    currentBet: blind,
    waiting: false,
    awaitingArrival: false,
  };
  return {
    snapshot: {
      tableState: { tableId: 'room', players: seated ? [player] : [] },
      isPlayer: seated,
      isSpectator: !seated,
      playerData: seated ? { ...player } : undefined,
    },
    currentSeat: {
      tableId: 'room',
      state: seated ? 'seated' : 'absent',
      seatIndex: seated ? 1 : null,
      expiresAt: null,
    },
    wallet: { balance: seated ? 9847 : 9997, pending: seated ? 150 : 0, cached: false },
  };
}

test('lost acknowledgement adopts one funded seat without repeating the buy-in', async () => {
  for (const blind of [0, 1, 2]) {
    const result = await reconcileJoin(user, () => proof(true, blind), assert.fail, ok);
    assert.equal(result, 'adopted');
  }
});

test('absent and unchanged allows one join followed by another complete read', async () => {
  const events = [];
  const read = () => {
    events.push('read');
    return proof(events.includes('join'));
  };
  const retry = () => {
    events.push('join');
    return 1;
  };
  assert.equal(await reconcileJoin(user, read, retry, ok), 'retried');
  assert.deepEqual(events, ['read', 'join', 'read']);
});

test('inconsistent, stale or unavailable evidence cannot authorize a join', async () => {
  let sends = 0;
  const retry = () => {
    sends++;
    return 1;
  };
  for (const seated of [true, false]) {
    for (const mutate of [
      v => (v.currentSeat.state = 'unknown'),
      v => (v.currentSeat.state = 'disconnected'),
      v => (v.currentSeat.expiresAt = 123),
      v => (v.currentSeat.seatIndex = 0),
      v => (v.currentSeat.tableId = 'other'),
      v => (v.currentSeat = null),
      v => (v.snapshot.tableState.tableId = 'other'),
      v => (v.snapshot.isSpectator = seated),
      v => (v.snapshot.isPlayer = !seated),
      v => (v.snapshot.playerData = { id: 'other' }),
      v => v.snapshot.tableState.players.push({ id: 'self' }),
      v => (v.wallet.cached = true),
      v => (v.wallet.pending += 150),
      v => (v.wallet.balance += 3),
      v => (v.wallet = proof(!seated).wallet),
    ]) {
      const data = proof(seated);
      mutate(data);
      await assert.rejects(reconcileJoin(user, () => data, retry, ok));
    }
  }
  for (const change of [
    { waiting: true },
    { awaitingArrival: true },
    { chips: 150 },
    { currentBet: 0 },
    { id: 'other' },
  ]) {
    const data = proof(true);
    Object.assign(data.snapshot.tableState.players[0], change);
    await assert.rejects(reconcileJoin(user, () => data, retry, ok));
  }
  await assert.rejects(
    reconcileJoin(
      user,
      () => proof(false),
      retry,
      () => {
        throw Error('expired');
      }
    )
  );
  await assert.rejects(
    reconcileJoin(
      user,
      () => {
        throw Error('offline');
      },
      retry,
      ok
    )
  );
  await assert.rejects(
    reconcileJoin({ ...user, pendingJoin: { sawCards: true } }, () => proof(false), retry, ok)
  );
  assert.equal(sends, 0);
});

test('a dropped, rejected or inconsistent retry stops without a third send', async () => {
  for (const result of ['dropped', 'absent', 'wrong seat', 'missing hold']) {
    let sends = 0;
    const retry = () => {
      sends++;
      if (result === 'dropped') throw Error('closed');
      return result === 'wrong seat' ? 0 : 1;
    };
    const read = () => {
      const data = proof(sends === 1 && result !== 'absent');
      if (sends && result === 'missing hold') data.wallet.pending = 0;
      return data;
    };
    await assert.rejects(reconcileJoin(user, read, retry, ok));
    assert.equal(sends, 1);
  }
});

// Synthetic accounts play at one heads-up table each, with no other holds.
const assert = require('node:assert/strict');
const buyIn = 150;
const initialBalance = 10000;

function funded(user, { snapshot, currentSeat, wallet }) {
  const tableId = user.room.id;
  assert(
    snapshot.tableState.tableId === tableId &&
      currentSeat?.tableId === tableId &&
      currentSeat.expiresAt === null,
    'Missing or stale seat evidence'
  );
  const players = snapshot.tableState.players;
  const mine = players.filter(p => p.id === user.id);
  const balance = initialBalance + (user.net ?? 0);
  assert(wallet.cached === false, 'Stale wallet evidence');
  if (currentSeat.state === 'absent') {
    assert(
      !user.pendingJoin?.sawCards &&
        currentSeat.seatIndex === null &&
        snapshot.isSpectator === true &&
        snapshot.isPlayer === false &&
        !snapshot.playerData &&
        !mine.length &&
        wallet.pending === 0 &&
        wallet.balance === balance,
      'Unconfirmed absence after join'
    );
    return false;
  }
  const seat = currentSeat.seatIndex;
  const [player] = mine;
  assert(
    currentSeat.state === 'seated' &&
      [0, 1].includes(seat) &&
      snapshot.isPlayer === true &&
      snapshot.isSpectator === false &&
      mine.length === 1 &&
      player.seatIndex === seat &&
      players.filter(p => p.seatIndex === seat).length === 1 &&
      snapshot.playerData?.id === user.id &&
      snapshot.playerData.seatIndex === seat &&
      player.waiting === false &&
      player.awaitingArrival === false &&
      Number.isSafeInteger(player.chips) &&
      player.chips >= 0 &&
      [0, 1, 2].includes(player.currentBet) &&
      player.chips + player.currentBet === buyIn &&
      wallet.pending === buyIn &&
      wallet.balance === balance - buyIn,
    'Unconfirmed funding after join'
  );
  return true;
}

// Only a proven absence allows another send. A second uncertain outcome fails
// the run, even if the retry itself received a successful acknowledgement.
async function reconcileJoin(user, read, retry, guard) {
  const before = await read();
  guard();
  if (funded(user, before)) return 'adopted';
  const seat = await retry();
  const after = await read();
  guard();
  assert(funded(user, after) && after.currentSeat.seatIndex === seat, 'Unverified join retry');
  return 'retried';
}
module.exports = { buyIn, initialBalance, reconcileJoin };

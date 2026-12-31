// The console can only start a fresh staging exercise. Neither the operator
// nor the HTTP client supplies a target, a bookmark or fixture data.
import { Economy, sendWallet, observeWallet } from '@primo-poker/persistence';
import type { StaffEnv } from './admin';

type Kind = 'wallet' | 'directory';
const name = (run: string) => 'staging-rehearsal:' + run;
export const rehearsalURL = 'https://rehearsal.invalid/restore';

export async function scratchRequest(
  req: Request,
  state: DurableObjectState,
  stage: string | undefined,
  namespace: DurableObjectNamespace,
  kind: Kind
) {
  const refuse = () => new Response(null, { status: 403 });
  if (stage !== 'staging' || req.url !== rehearsalURL || req.method !== 'POST') return refuse();
  const { run, step, bookmark } = await req.json<{
    run: string;
    step: string;
    bookmark?: string;
  }>();
  if (!/^[0-9a-f-]{36}$/.test(run) || !state.id.equals(namespace.idFromName(name(run))))
    return refuse();
  const store = state.storage;
  if (step === 'seed') {
    if (await store.get('rehearsal')) return refuse();
    if (kind === 'directory') {
      store.transactionSync(() => {
        store.sql.exec(
          'INSERT INTO hands VALUES(?,?,?)',
          run,
          Date.now(),
          JSON.stringify({ gameId: run, pot: 4 })
        );
        store.sql.exec('INSERT INTO dealt VALUES(?,?,?)', 'seat', run, Date.now());
        store.sql.exec("INSERT INTO recorded VALUES('room',1)");
      });
    }
    await store.put('rehearsal', run);
    return Response.json({ ok: true });
  }
  if ((await store.get('rehearsal')) !== run) return refuse();
  if (step === 'contain' && kind === 'wallet') {
    // A controlled discrepancy in a disposable namespace, never a real wallet correction.
    const bad = {
      invalid: 0,
      discrepancies: 1,
      gross: 10000,
      held: 500,
      available: 9500,
      history: { anomalies: 0 },
    };
    const now = Date.now();
    const inspect = (at: number, id: string) => observeWallet(store, bad, id, at);
    await inspect(now - 120000, 'old');
    if ((await inspect(now, 'first')).incident || (await inspect(now, 'first')).incident)
      throw Error('Stale confirmation');
    const hold = await inspect(now, 'second');
    if (!hold.incident || (await inspect(now, 'repeat')).incident !== hold.incident)
      throw Error('Containment failed');
    return Response.json({ incident: hold.incident });
  }
  if (step === 'expiry' && kind === 'wallet') {
    // Only this newly allocated staging wallet can advance a synthetic clock.
    // No timestamp or economy command originates from the console.
    const now = Date.now(),
      player = run;
    const start = new Economy(store, now);
    const grant = {
      action: 'grant' as const,
      player,
      points: 250,
      idempotencyKey: crypto.randomUUID(),
    };
    const premium = {
      action: 'redeem' as const,
      player,
      sku: 'premium-30',
      expectedPoints: 150,
      idempotencyKey: crypto.randomUUID(),
    };
    const ticket = {
      action: 'redeem' as const,
      player,
      sku: 'entry-100',
      expectedPoints: 100,
      idempotencyKey: crypto.randomUUID(),
    };
    for (const command of [
      {
        action: 'policy' as const,
        enabled: true,
        review: 'Staging fixture',
        revision: 0,
        idempotencyKey: crypto.randomUUID(),
      },
      grant,
      grant,
      premium,
      premium,
      ticket,
    ]) {
      if (!(await start.dispatch(command)).ok) throw Error('Economy fixture failed');
    }
    const end = new Economy(store, now + 30 * 86400000);
    for (const expected of [2, 0]) {
      const response = await end.dispatch({ action: 'sweep' });
      if ((await response.json<{ data: { expired: number } }>()).data.expired !== expected)
        throw Error('Expiry replay failed');
    }
    const after = await end.dispatch(premium);
    const account = await (
      await end.dispatch({ action: 'account', player })
    ).json<{ data: { points: number; items: unknown[] } }>();
    if (!after.ok || account.data.items.length || account.data.points !== 0)
      throw Error('Expired reward replayed');
    return Response.json({ ok: true });
  }
  if (step === 'checkpoint') return Response.json({ bookmark: await store.getCurrentBookmark() });
  if (step === 'damage' && kind === 'directory') {
    store.transactionSync(() => {
      store.sql.exec('DELETE FROM dealt WHERE game=?', run);
      store.sql.exec('DELETE FROM hands WHERE game=?', run);
      store.sql.exec("UPDATE recorded SET hand=2 WHERE room='room'");
    });
    return Response.json({ ok: true });
  }
  if (step === 'read' && kind === 'directory') {
    const row = store.sql
      .exec<{ hand: number; hands: number }>(
        `SELECT hand,
      (SELECT count(*) FROM dealt d JOIN hands h ON h.game=d.game WHERE player='seat' AND d.game=? AND json_extract(h.data,'$.pot')=4) hands
      FROM recorded WHERE room='room'`,
        run
      )
      .one();
    return Response.json({ hand: row.hand, hands: row.hands });
  }
  if (step === 'restore' && bookmark) {
    await store.onNextSessionRestoreBookmark(bookmark);
    state.abort('Reopen isolated staging rehearsal');
    throw Error('Rehearsal restart required');
  }
  if (step === 'cleanup') {
    await store.deleteAll();
    return Response.json({ ok: true });
  }
  return refuse();
}

type Release = (stub: DurableObjectStub, incident: string) => Promise<Response>;
async function exercise(env: StaffEnv, kind: Kind, release?: Release) {
  const run = crypto.randomUUID();
  const ns = kind === 'wallet' ? env.WALLET_DO : env.LOBBY_COORDINATOR;
  const id = ns.idFromName(name(run));
  const call = async (step: string, bookmark?: string) => {
    const res = await ns
      .get(id)
      .fetch(rehearsalURL, { method: 'POST', body: JSON.stringify({ run, step, bookmark }) });
    if (!res.ok) throw Error('Rehearsal rejected');
    return res.json<{
      ok?: boolean;
      incident?: string;
      bookmark?: string;
      hand?: number;
      hands?: number;
    }>();
  };
  // Exercise real seat receipts, ledger serialization, and signed wallet calls.
  const move = async (action: 'reserve' | 'settle') => {
    const res = await sendWallet(
      ns.get(id),
      new Request('https://wallet/wallet/table-funds', {
        method: 'POST',
        body: JSON.stringify({
          playerId: run,
          tableId: 'room',
          holdId: run,
          kind: action,
          amount: action === 'reserve' ? 500 : 625,
        }),
      }),
      env
    );
    if (!res.ok) throw Error('Synthetic transfer failed');
  };
  async function check(restored: boolean) {
    if (kind === 'wallet') {
      const res = await ns.get(id).fetch('https://wallet/wallet/spendable?playerId=' + run);
      if (!res.ok || (await res.json<{ balance: number }>()).balance !== (restored ? 9500 : 10125))
        throw Error('Synthetic balance mismatch');
    } else {
      const data = await call('read');
      if (data.hand !== (restored ? 1 : 2) || data.hands !== Number(restored))
        throw Error('Synthetic history mismatch');
    }
  }
  await call('seed');
  try {
    if (kind === 'wallet') await move('reserve');
    await check(true);
    const { bookmark } = await call('checkpoint');
    if (!bookmark) throw Error('No rehearsal point');
    if (kind === 'wallet') await move('settle');
    else await call('damage');
    await check(false);
    const start = Date.now();
    // abort invalidates the stub. Only a successful independent read of
    // the prior state counts as recovery. A rejected fetch alone proves nothing.
    await call('restore', bookmark).catch(() => undefined);
    await check(true);
    if (kind === 'wallet') {
      await move('reserve');
      await check(true);
      const operation = (path: string, body: object) =>
        sendWallet(
          ns.get(id),
          new Request('https://wallet/wallet/' + path, {
            method: 'POST',
            body: JSON.stringify({ playerId: run, ...body }),
          }),
          env
        );
      if (!(await operation('withdraw', { amount: 25 })).ok) throw Error('Test withdrawal failed');
      const staff = { actor: 'recovery-test', id: crypto.randomUUID(), action: 'wallet' };
      const history = await (
        await operation('staff', staff)
      ).json<{ data: { transactions: { type: string; id: string }[] } }>();
      const transactionId = history.data.transactions.find(t => t.type === 'withdrawal')?.id;
      if (!transactionId) throw Error('Missing withdrawal receipt');
      const { incident } = await call('contain');
      if (!incident || !release) throw Error('Missing safety hold');
      const reserve = () =>
        sendWallet(
          ns.get(id),
          new Request('https://wallet/wallet/table-funds', {
            method: 'POST',
            body: JSON.stringify({
              playerId: run,
              tableId: 'second',
              holdId: 'second',
              kind: 'reserve',
              amount: 100,
            }),
          }),
          env
        );
      if (
        (await reserve()).status !== 409 ||
        (await operation('withdraw', { amount: 25 })).status !== 409
      )
        throw Error('New exposure allowed');
      const refund = { ...staff, id: crypto.randomUUID(), action: 'refund', transactionId };
      if (!(await operation('staff', refund)).ok || !(await operation('staff', refund)).ok)
        throw Error('Refund refused');
      await check(true);
      await move('settle');
      await move('settle');
      await check(false);
      if (
        (await reserve()).status !== 409 ||
        (await release(ns.get(id), crypto.randomUUID())).status !== 409
      )
        throw Error('Unexpected automatic release');
      if (!(await release(ns.get(id), incident)).ok || !(await reserve()).ok)
        throw Error('Containment release failed');
      if (!(await call('expiry')).ok) throw Error('Missing expiry verification');
    }
    return Date.now() - start;
  } finally {
    if (!(await call('cleanup')).ok) throw Error('Rehearsal cleanup failed');
  }
}

export async function rehearse(env: StaffEnv, release?: Release) {
  if (env.ENVIRONMENT !== 'staging') throw Error('Staging only');
  const walletMs = await exercise(env, 'wallet', release);
  const directoryMs = await exercise(env, 'directory');
  return { walletMs, directoryMs };
}

// Only the serialized wallet can confirm a mismatch or unlock a held wallet.
export type Evidence = {
  gross: number;
  available: number;
  held: number;
  discrepancies: number;
  invalid: number;
  history: { anomalies: number };
};
export type Guard = {
  incident: string | null;
  since: number | null;
  first: number | null;
  probe: string | null;
};
const key = 'safety:wallet';
export async function containment(storage: DurableObjectStorage): Promise<Guard> {
  return (
    (await storage.get<Guard>(key)) ?? { incident: null, since: null, first: null, probe: null }
  );
}
export function assessment(e: Evidence) {
  if (
    ![e.gross, e.available, e.held, e.discrepancies, e.invalid, e.history?.anomalies].every(
      Number.isSafeInteger
    )
  )
    return 'unknown';
  return e.invalid > 0 ||
    e.discrepancies > 0 ||
    e.history.anomalies > 0 ||
    e.gross !== e.available + e.held
    ? 'mismatch'
    : 'clear';
}
export async function observeWallet(
  store: DurableObjectStorage,
  e: Evidence,
  probe: string,
  now: number
) {
  const guard = await containment(store);
  if (guard.incident || guard.probe === probe) return guard;
  if (assessment(e) !== 'mismatch') {
    if (guard.first === null) return guard;
    const clear = { ...guard, first: null, probe: null };
    await store.put(key, clear);
    return clear;
  }
  const confirm = guard.first !== null && guard.first <= now && now - guard.first <= 60000;
  const next: Guard = confirm
    ? { ...guard, incident: crypto.randomUUID(), since: now, probe }
    : { ...guard, first: now, probe };
  await store.put(
    confirm
      ? {
          [key]: next,
          ['safety:opened:' + next.incident]: {
            ...next,
            evidence: {
              invalid: e.invalid,
              discrepancies: e.discrepancies,
              anomalies: e.history.anomalies,
            },
          },
        }
      : { [key]: next }
  );
  return next;
}
export async function releaseWallet(
  store: DurableObjectStorage,
  e: Evidence,
  incident: string,
  actor: string,
  id: string
) {
  const receipt = 'safety:release:' + incident;
  const prior = await store.get<{ actor: string; id: string }>(receipt);
  if (prior) return prior.id === id && prior.actor === actor;
  if (!incident || (await containment(store)).incident !== incident || assessment(e) !== 'clear')
    return false;
  await store.put({
    [key]: { incident: null, since: null, first: null, probe: null },
    [receipt]: { actor, id, at: Date.now() },
  });
  return true;
}

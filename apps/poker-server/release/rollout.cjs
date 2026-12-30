// /settings can refer to the newest upload even after a rollback. Read the
// immutable version that actually receives traffic before skipping an upgrade.
async function activeRelease(get, target, versionId, requireWalletReader = false) {
  const deployed = await get(target + '/versions/' + versionId);
  const version = deployed.resources.bindings.find(b => b.name === 'VERSION')?.text;
  if (deployed.id !== versionId || !version) throw Error('Unknown active Worker version');
  // First dual reader. Every subsequent upload declares its wallet capability.
  const compatible = version === '5459e2724104' || deployed.resources.bindings.some(
    b => b.name === 'WALLET_LAYOUT' && b.text === '2'
  );
  if (requireWalletReader && !compatible) throw Error('Unsafe wallet rollback version');
  return version;
}

// Different edges can answer consecutive requests during propagation. Require
// a stable window within the funded turn. Never retry game actions or assertions.
async function waitForRollout(ready, pause, now = Date.now) {
  const deadline = now() + 90000;
  let since;
  let passes = 0;
  while (now() < deadline) {
    if (await ready()) {
      since ??= now();
      if (++passes >= 3 && now() - since >= 20000) return;
    } else {
      since = undefined;
      passes = 0;
    }
    await pause(1000);
  }
  throw Error('New staging build did not stabilize');
}

module.exports = { activeRelease, waitForRollout };

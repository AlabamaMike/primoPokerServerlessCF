import { analyze, defaults, type Hand } from './integrity-signals';

// Fixed, isolated scenarios for the staging acceptance check. No request
// supplies hands, and this has no SQL or game service capabilities.
export function calibration() {
  function example(n: number, mode: 'control' | 'clock' | 'farm'): Hand {
    const group = n % 20;
    const a = mode === 'control' ? 'seat-' + group : mode;
    const b = a + '-other';
    const fold = mode === 'farm' || n % 3 === 0;
    const decisionMs = mode === 'clock' ? 1250 + (n % 10) : 300 + ((n * 151) % 3200);
    const paid = fold ? 1 : 2;
    return {
      gameId: mode + n,
      tableId: 'example',
      completedAt: 10000000 - n * 10000,
      format: mode === 'clock' ? 'tournament' : 'cash',
      bigBlind: 2,
      durationMs: fold ? decisionMs : 7000,
      players: [
        { id: a, paid, award: 0 },
        { id: b, paid, award: 2 * paid },
      ],
      actions: [
        {
          playerId: a,
          action: fold ? 'fold' : 'call',
          phase: 'pre_flop',
          decisionMs,
          automatic: false,
          raised: false,
        },
        ...(!fold
          ? ['pre_flop', 'flop', 'turn', 'river'].flatMap(phase =>
              (phase === 'pre_flop' ? [b] : [b, a]).map(playerId => ({
                playerId,
                action: 'check',
                phase,
                automatic: false,
                raised: false,
                decisionMs: decisionMs + 200,
              }))
            )
          : []),
      ],
    };
  }
  const control = analyze(
    Array.from({ length: 1000 }, (_, n) => example(n, 'control')),
    defaults,
    () => undefined
  );
  const injected = analyze(
    Array.from({ length: 25 }, (_, n) => [example(n, 'clock'), example(n, 'farm')]).flat(),
    defaults,
    () => undefined
  );
  return {
    controlHands: control.totals.cash,
    controlPlayers: 40,
    flaggedControls: control.findings.length,
    signals: [...new Set(injected.findings.flatMap(f => f.signals.map(s => s.kind)))].sort(),
  };
}

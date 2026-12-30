type AuthHour = { workload: string; calls: number };
export function betaAlerts(
  rows: AuthHour[],
  seats: { disconnects: number; connections: number } | null
) {
  const alerts: string[] = [];
  for (const action of ['login', 'register']) {
    const calls = (result: string) =>
      rows
        .filter(row => row.workload === 'api.auth.' + action + '.' + result)
        .reduce((sum, row) => sum + row.calls, 0);
    const failed = calls('failure'),
      total = failed + calls('success');
    if (total >= 20 && failed / total >= 0.3)
      alerts.push(
        action === 'login' ? 'High sign-in failure rate' : 'High registration failure rate'
      );
  }
  if (seats && seats.disconnects >= 10 && seats.disconnects >= 0.5 * seats.connections)
    alerts.push('High seated disconnect volume');
  return alerts;
}

export function costSpike(
  forecast: number | null,
  baseline: { samples: number; average: number | null } | null,
  factor: number
) {
  if (forecast === null || !baseline || baseline.samples < 6 || baseline.average === null)
    return false;
  return forecast > baseline.average * factor && forecast - baseline.average >= 1;
}

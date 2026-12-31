// Use the verified binding for each target. Only the deployment process has
// D1 management access. A rejected query halts the release.
const { readFileSync } = require('node:fs');
module.exports = async function operationsDB(request, base, stage, expectedVersion, inspectOnly = false) {
  const script = staging =>
    base + '/workers/scripts/primo-poker-server' + (staging ? '-staging' : '');
  const get = async path => (await request({ method: 'GET', path })).result;
  const settings = await get(script(stage) + '/settings');
  const peer = await get(script(!stage) + '/settings');
  const db = target => target.bindings.find(b => b.name === 'DB' && b.type === 'd1')?.id;
  const versions = (await get(script(stage) + '/deployments')).deployments[0].versions;
  if (
    !db(settings) ||
    !db(peer) ||
    db(settings) === db(peer) ||
    settings.bindings.find(b => b.name === 'ENVIRONMENT')?.text !==
      (stage ? 'staging' : 'production') ||
    versions.length !== 1 ||
    versions[0].version_id !== expectedVersion ||
    versions[0].percentage !== 100
  )
    throw Error('Unexpected database binding or Worker version');
  const query = async (sql, params = []) => {
    const response = await request({
      method: 'POST',
      path: base + '/d1/database/' + db(settings) + '/query',
      body: JSON.stringify({ sql, params }),
    });
    if (!response.success || !response.result?.length || response.result.some(r => !r.success))
      throw Error('D1 operation failed');
    return response.result.at(-1).results;
  };
  // Read the previous successful release before deciding whether to run the
  // initial 24-hour gate. Never apply production migrations at this point.
  if (inspectOnly) return query;
  const sequence = [
    '0010_game_players_fk.sql',
    '0011_operations.sql',
    '0012_staff_identity.sql',
    '0013_operations_telemetry.sql',
    '0014_cloudflare_billing.sql',
    '0015_reliability.sql',
    '0016_player_safety.sql',
    '0017_email.sql',
    '0018_inbox.sql',
    '0019_session_devices.sql',
    '0020_clubs.sql',
    '0021_leagues.sql',
    '0022_season_champions.sql',
    '0023_launch_controls.sql',
    '0024_beta_feedback.sql',
    '0025_engagement.sql',
    '0026_launch_review.sql',
    '0027_acquisition.sql',
    '0028_community.sql',
    '0029_staff_delivery.sql',
  ];
  const rows = await query('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1');
  const last = sequence.indexOf(rows[0]?.name);
  if (last < 0) throw Error('Review D1 migration order');
  for (const migration of sequence.slice(last + 1)) {
    // All statements are additive and retryable. Record the migration last.
    const sql = readFileSync(__dirname + '/../migrations/' + migration, 'utf8');
    for (const stmt of sql
      .split(migration === '0018_inbox.sql' ? '-- next' : ';')
      .map(s => s.trim())
      .filter(Boolean))
      await query(stmt);
    await query('INSERT INTO d1_migrations(name) VALUES(?)', [migration]);
  }
  for (const table of [
    "launch_revisions","launch_invites","launch_redemptions","launch_seats",
    "beta_feedback",
    "engagement_preferences",
    "launch_proofs","launch_reviews",
    "promo_campaigns","referral_codes","acquisitions","promo_awards",
    "friend_groups","group_people","community_games","community_access",
    'poker_clubs','club_members','club_audit','club_reports','club_rooms','club_limits',
    'club_templates','club_seasons','league_events',
    'ops_hour',
    'ops_meter',
    'ops_snapshot',
    'ops_contacts','ops_dispatch',
    'ops_policy',
    'support_cases',
    'case_events',
    'staff_mfa',
    'security_codes',
    'player_security',
    'mail_events',
    'mail_preferences',
    'mail_guard',
    'mail_provider',
    'inbox_settings',
    'player_inbox',
    'inbox_meter',
    'inbox_announcements',
    'inbox_limits',
  ])
    await query('SELECT * FROM ' + table + ' LIMIT 0');
  const championIndex = await query("SELECT name FROM sqlite_master WHERE type='index' AND name='season_champions'");
  if (championIndex.length !== 1) throw Error('Missing season champion index');
  const triggers = await query(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'inbox_%'"
  );
  for (const expected of [
    'inbox_request',
    'inbox_response',
    'inbox_withdraw',
    'inbox_block',
    'inbox_volume',
  ])
    if (!triggers.some(row => row.name === expected)) throw Error('Incomplete inbox migration');
  await query('SELECT checked,bookmark,verified,wallet,directory FROM ops_recovery LIMIT 0');
  await query('SELECT bucket,attempts,until_ms FROM auth_windows LIMIT 0');
  await query('SELECT collected,months FROM ops_billing LIMIT 0');
  await query('SELECT id,role,key_hash,expires_at FROM staff_accounts LIMIT 0');
  await query('SELECT session_id,device,browser FROM session_devices LIMIT 0');
  await query('SELECT token_hash,staff_id,expires_at FROM staff_sessions LIMIT 0');
  await query('SELECT player_id,status,type FROM account_restrictions LIMIT 0');
  await query('SELECT id,outcome,result FROM staff_audit LIMIT 0');
  if ((await query('PRAGMA foreign_key_check')).length) throw Error('D1 integrity check failed');
  console.log('PASS', stage ? 'staging' : 'production', 'D1 operations schema and foreign keys');
  return query;
};

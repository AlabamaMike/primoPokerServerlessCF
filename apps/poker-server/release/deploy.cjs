const { readFileSync, writeFileSync, appendFileSync, readdirSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { spawn, fork } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const upload = require('./upload.cjs');
const uploadObserver = require('./upload-observer.cjs');
const uploadConsole = require('./upload-console.cjs');
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
const d1Token = process.env.CLOUDFLARE_D1_API_TOKEN;
const base = '/accounts/' + account;
const name = stage => 'primo-poker-server' + (stage ? '-staging' : '');
const consoleName = stage => 'primo-poker-admin' + (stage ? '-staging' : '');
const consoleUrl = stage => 'https://' + consoleName(stage) + '.alabamamike.workers.dev';
const url = stage => 'https://' + name(stage) + '.alabamamike.workers.dev/api/';
// Keep the event loop running while the test process exercises the Worker.
// Blocking here prevents idle Cloudflare management connections expiring.
function runProbe(args, timeout) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: __dirname,
      stdio: 'inherit',
      timeout,
      env: { PATH: process.env.PATH },
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(Error(args[0] + ' failed with ' + (signal || code)));
    });
  });
}
async function request({ method, path, body }) {
  const credential = path.startsWith(base + '/d1/') ? d1Token : token;
  if (!credential) throw Error('Missing database credential');
  const response = await fetch('https://api.cloudflare.com/client/v4' + path, {
    method,
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(60000),
    headers: {
      Authorization: 'Bearer ' + credential,
      ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!response.ok) throw Error('Cloudflare ' + method + ' failed with HTTP ' + response.status);
  return response.json();
}
async function current(stage, staff = false) {
  const target = staff ? consoleName(stage) : name(stage);
  if (
    staff &&
    !(await request({ method: 'GET', path: base + '/workers/scripts' })).result.some(
      s => s.id === target
    )
  )
    return null;
  const path = base + '/workers/scripts/' + target + '/deployments';
  const versions = (await request({ method: 'GET', path })).result.deployments[0].versions;
  if (versions.length !== 1 || versions[0].percentage !== 100)
    throw Error('Unexpected traffic split');
  return versions[0].version_id;
}
// Test the real upgrade boundary on staging. The probe gets no deployment
// credentials. Its ready signal means two funded seats have an active hand.
async function stagingUpgrade(sha, versionId, publish) {
  const expected = sha.slice(0, 12);
  const get = async path => (await request({ method: 'GET', path })).result;
  const target = base + '/workers/scripts/' + name(true);
  if ((await require('./rollout.cjs').activeRelease(get, target, versionId)) === expected)
    return publish();
  const child = fork(__dirname + '/staging.cjs', ['stage', 'redeploy', expected], {
    cwd: __dirname,
    env: { PATH: process.env.PATH },
    timeout: 155000,
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code =>
      code === 0 ? resolve() : reject(Error('Funded staging upgrade failed'))
    );
  });
  const ready = new Promise(resolve => child.once('message', resolve));
  if ((await Promise.race([ready, done])) !== 'funded') throw Error('Staging hand was not ready');
  const [published, probe] = await Promise.allSettled([publish(), done]);
  if (published.status === 'rejected') throw published.reason;
  if (probe.status === 'rejected') throw probe.reason;
  return published.value;
}
async function ready(stage, sha) {
  let passes = 0;
  for (let i = 0; i < 30; i++) {
    try {
      // An old deployment can still have a cached /health response for five minutes.
      const res = await fetch(url(stage) + 'health?probe=' + crypto.randomUUID(), {
        signal: AbortSignal.timeout(10000),
        cache: 'no-store',
      });
      const h = (await res.json()).data;
      if (
        h?.version !== sha.slice(0, 12) ||
        h.status !== 'healthy' ||
        h.environment !== (stage ? 'staging' : 'production')
      )
        throw Error();
      for (const [path, status] of [
        ['tables', 200],
        ['lobby/tables', 200],
        ['profiles', 200],
        ['wallet/balance', 401],
        ['notifications', 401],
        ['admin/me', 404],
      ]) {
        if (
          (await fetch(url(stage) + path, { signal: AbortSignal.timeout(10000) })).status !== status
        )
          throw Error();
      }
      for (const [path, status] of [
        ['/', 200],
        ['/api/admin/me', 401],
        ['/api/wallet', 404],
        ['/api/notifications', 404],
      ]) {
        if (
          (
            await fetch(consoleUrl(stage) + path, {
              signal: AbortSignal.timeout(10000),
              redirect: 'error',
            })
          ).status !== status
        )
          throw Error();
      }
      if (++passes === 3) return;
    } catch {
      passes = 0;
    }
    await delay(4000);
  }
  throw Error('Health verification failed for ' + name(stage));
}
async function release() {
  if (!account || !token) throw Error('Configure CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN');
  const js = readFileSync(__dirname + '/dist/backend.mjs');
  const sha = createHash('sha256').update(js).digest('hex');
  const consoleJS = readFileSync(__dirname + '/console.mjs');
  const consoleSHA = createHash('sha256').update(consoleJS).digest('hex');
  const consoleProd = await current(false, true);
  const consoleStage = await current(true, true);
  const observerJS = readFileSync(__dirname + '/observer.mjs');
  const observerSHA = createHash('sha256').update(observerJS).digest('hex');
  const schedule = async stage => {
    const path = base + '/workers/scripts/' + name(stage) + '/schedules';
    const old = (await request({ method: 'GET', path })).result.schedules;
    const needed = ['7 * * * *', '*/10 * * * *'].filter(cron => !old.some(s => s.cron === cron));
    if (needed.length)
      await request({
        method: 'PUT',
        path,
        body: JSON.stringify([
          ...old.map(({ cron }) => ({ cron })),
          ...needed.map(cron => ({ cron })),
        ]),
      });
  };
  const prod = await current(false);
  const stage = await current(true);
  const operationsDB = require('./operations-db.cjs');
  // A rerun after an operator release can verify both deployed bundles
  // without admin grants, database writes or a new production upload.
  const checkModule = async (target, hash, filename) => {
    const path = base + '/workers/scripts/' + target + '/content/v2';
    const response = await fetch('https://api.cloudflare.com/client/v4' + path, {
      headers: { Authorization: 'Bearer ' + token },
    });
    return require('./deployed-bundle.cjs')(response, hash, filename);
  };
  const matches = async staging => {
    if (!(await current(staging, true))) return false;
    const path = base + '/workers/scripts/' + consoleName(staging) + '/settings';
    const { bindings, tail_consumers: staffTails } = (await request({ method: 'GET', path }))
      .result;
    if (
      bindings.length !== 2 ||
      !bindings.some(
        b =>
          b.name === 'STAFF_SERVICE' &&
          b.service === name(staging) &&
          b.entrypoint === 'StaffService'
      ) ||
      !bindings.some(b => b.name === 'CONSOLE_ORIGIN' && b.text === consoleUrl(staging))
    )
      throw Error('Unexpected console bindings');
    const observer = 'primo-poker-observer' + (staging ? '-staging' : '');
    const get = async target =>
      (await request({ method: 'GET', path: base + '/workers/scripts/' + target })).result;
    const player = await get(name(staging) + '/settings');
    if (
      ![staffTails, player.tail_consumers].every(t => t?.length === 1 && t[0].service === observer)
    )
      return false;
    const config = await get(observer + '/settings');
    const mail = player.bindings.find(b => b.type === 'send_email' && b.name === 'EMAIL');
    if (
      !mail ||
      !['noreply', 'security', 'support', 'tournaments'].every(local =>
        mail.allowed_sender_addresses?.includes(local + '@mail.primopoker.club')
      ) ||
      mail.allowed_sender_addresses.length !== 4 ||
      !!mail.allowed_destination_addresses?.length !== staging ||
      mail.destination_address
    )
      return false;
    const schedules = (await get(name(staging) + '/schedules')).schedules;
    if (!schedules.some(x => x.cron === '*/10 * * * *')) return false;
    const d1 = player.bindings.find(b => b.name === 'DB')?.id;
    if (
      !d1 ||
      !config.bindings.some(b => b.name === 'DB' && b.id === d1) ||
      !config.bindings.some(
        b =>
          b.name === 'ANALYTICS' &&
          b.dataset === (staging ? 'primo_poker_ops_staging' : 'primo_poker_ops')
      ) ||
      !config.bindings.some(b => b.name === 'RELEASE' && b.text === sha.slice(0, 12)) ||
      !(await get(name(staging) + '/schedules')).schedules.some(x => x.cron === '7 * * * *')
    )
      return false;
    return (
      (await checkModule(observer, observerSHA, 'observer.mjs')) &&
      (await checkModule(name(staging), sha, 'backend.mjs')) &&
      (await checkModule(consoleName(staging), consoleSHA, 'console.mjs'))
    );
  };
  const alreadyLive = (await matches(false)) && (await matches(true));
  if (!alreadyLive && !d1Token)
    throw Error(
      'New releases require CLOUDFLARE_D1_API_TOKEN for isolated staff tests and D1 migrations. No changes made.'
    );
  const promote = process.argv[2] === '--promote';
  const run = process.env.GITHUB_RUN_ID;
  const observerVersion = async staging => {
    const path =
      base + '/workers/scripts/primo-poker-observer' + (staging ? '-staging' : '') + '/deployments';
    const versions = (await request({ method: 'GET', path })).result.deployments[0].versions;
    if (versions.length !== 1 || versions[0].percentage !== 100)
      throw Error('Unexpected observer traffic split');
    return versions[0].version_id;
  };
  const fingerprint = async () =>
    createHash('sha256')
      .update(
        JSON.stringify([
          run,
          process.env.GITHUB_SHA,
          sha,
          consoleSHA,
          observerSHA,
          await current(true),
          await current(true, true),
          await observerVersion(true),
          await current(false),
          await current(false, true),
          await observerVersion(false),
        ])
      )
      .digest('hex');
  let endurance;
  if (promote) {
    const lock = JSON.parse(readFileSync('reports/lock.json', 'utf8'));
    if (!run || alreadyLive || lock.fingerprint !== (await fingerprint()) || !(await matches(true)))
      throw Error('Release or active versions changed during the soak');
    const reports = readdirSync('reports')
      .filter(f => /^(load|probe)-[0-9]+\.json$/.test(f))
      .map(f => JSON.parse(readFileSync('reports/' + f, 'utf8')));
    endurance = require('./endurance-policy.cjs').verify(reports, sha, run);
    if (!Number.isSafeInteger(lock.created) || reports.some(r => r.start < lock.created))
      throw Error('Out-of-order endurance evidence');
    console.log('PASS continuous staging coverage', endurance);
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      require('./endurance-policy.cjs').reportMarkdown(reports, endurance)
    );
  }
  let finishCalendar, stageQuery;
  const recordProof = async (query, proof) => {
    const [row] = await query(
      `INSERT INTO launch_proofs(id,version,verified,run,evidence)
      VALUES(?,?,?,?,?) RETURNING id`,
      [
        proof.id,
        sha.slice(0, 12),
        proof.verified,
        process.env.GITHUB_RUN_ID || 'manual',
        JSON.stringify(proof.evidence),
      ]
    );
    if (row?.id !== proof.id) throw Error('Release proof was not recorded');
    console.log('PASS launch evidence saved for', sha.slice(0, 12));
  };
  if (promote) {
    stageQuery = await operationsDB(request, base, true, stage);
    await ready(true, sha);
  } else if (!alreadyLive) {
    const query = await operationsDB(request, base, true, stage);
    stageQuery = query;
    await require('./readiness.cjs').rehearsal(request, base);
    await uploadObserver(request, base, true, observerJS, sha);
    console.log(
      await stagingUpgrade(sha, stage, () => upload(request, base, true, js, sha, stage))
    );
    await schedule(true);
    console.log(await uploadConsole(request, base, true, consoleJS, consoleSHA, consoleStage));
    await ready(true, sha);
    const staffVersion = await current(true, true);
    const version = await current(true);
    finishCalendar = await require('./admin-cases.cjs')(url(true), query);
    if (staffVersion !== (await current(true, true)) || version !== (await current(true)))
      throw Error('Staging changed during staff tests');
  } else {
    console.log('Verified identical SHA256 on staging and production. No D1 or Worker writes.');
    await ready(true, sha);
  }
  const testedConsole = await current(true, true);
  const tested = await current(true);
  if (!(await matches(true))) throw Error('Unexpected staging artifact');
  await require('./monitor.cjs')(url(true), 'staging');
  await runProbe(['staging.cjs', 'stage'], 480000);
  await runProbe(['browser-refusals.cjs'], 90000);
  if (testedConsole !== (await current(true, true)) || tested !== (await current(true)))
    throw Error('Staging changed during tests');
  await ready(true, sha);
  if (testedConsole !== (await current(true, true)) || tested !== (await current(true)))
    throw Error('Staging changed after verification');
  if (!(await matches(true))) throw Error('Staging settings changed');
  if (!alreadyLive) {
    if (!promote) {
      await runProbe(['capacity.cjs', 'active', '12', '10', '--launch'], 360000);
      await runProbe(['capacity.cjs', 'active', '12', '25', '--launch'], 360000);
      await runProbe(['capacity.cjs', '200'], 360000);
      await finishCalendar();
    }
    if (
      testedConsole !== (await current(true, true)) ||
      tested !== (await current(true)) ||
      !(await matches(true))
    )
      throw Error('Staging changed during active load test');
    if (!promote) {
      const inspect = await operationsDB(request, base, false, prod, true);
      const prior = await inspect(
        "SELECT 1 FROM launch_proofs WHERE json_extract(evidence,'$.endurance.hours')>=24 LIMIT 1"
      );
      if (!prior.length) {
        if (!run || !process.env.GITHUB_OUTPUT)
          throw Error('Initial production upgrade requires the endurance workflow');
        writeFileSync(
          'lock.json',
          JSON.stringify({ created: Date.now(), fingerprint: await fingerprint() })
        );
        appendFileSync(process.env.GITHUB_OUTPUT, 'endurance=true\n');
        console.log('Staging acceptance passed. Production held for 24-hour verification.');
        return;
      }
    }
    const proof = {
      id: crypto.randomUUID(),
      verified: Date.now(),
      evidence: {
        endurance,
        backend: sha,
        console: consoleSHA,
        observer: observerSHA,
        activeTables: [10, 25],
        rounds: 12,
        mixedSockets: 200,
        checks: [
          'D1 restore',
          'staff isolation',
          'browser',
          'gameplay',
          'wallet',
          'tournaments',
          'reconnect',
          'capacity',
        ],
      },
    };
    await recordProof(stageQuery, proof);
    const query = await operationsDB(request, base, false, prod);
    const guard = await require('./readiness.cjs').promotionGuard(request, base, prod, query);
    const { previousBuild } = guard;
    const observer = 'primo-poker-observer';
    const before = (
      await request({ method: 'GET', path: base + '/workers/scripts/' + observer + '/deployments' })
    ).result.deployments[0].versions[0].version_id;
    return require('./rollback.cjs')(
      request,
      base,
      [
        {
          name: observer,
          before,
          upload: () => uploadObserver(request, base, false, observerJS, sha),
          matches: () => checkModule(observer, observerSHA, 'observer.mjs'),
        },
        {
          name: name(false),
          before: prod,
          upload: () => upload(request, base, false, js, sha, prod),
          matches: () => checkModule(name(false), sha, 'backend.mjs'),
        },
        {
          name: consoleName(false),
          before: consoleProd,
          upload: () => uploadConsole(request, base, false, consoleJS, consoleSHA, consoleProd),
          matches: () => checkModule(consoleName(false), consoleSHA, 'console.mjs'),
        },
      ],
      async () => {
        await schedule(false);
        if (!(await matches(false))) throw Error('Unexpected production artifact');
        await ready(false, sha);
        await require('./monitor.cjs')(url(false), 'production');
        await guard.verify();
        await recordProof(query, proof);
      },
      async () =>
        previousBuild !== 'e3d69ecefb10' ||
        !(await query('SELECT 1 FROM staff_mfa WHERE last_step IS NOT NULL LIMIT 1')).length
    );
  } else if (consoleProd !== (await current(false, true)) || prod !== (await current(false)))
    throw Error('Production changed during verification');
  if (!(await matches(false))) throw Error('Unexpected production artifact');
  await ready(false, sha);
}
release().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

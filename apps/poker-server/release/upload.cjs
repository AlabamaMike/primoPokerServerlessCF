// Single upload implementation for automation and the connected Cloudflare API.
// Bindings belong to the target. Never copy a staging resource into production.
async function upload(request, base, stage, js, sha, expectedVersion, testRecipient) {
  const id = 'primo-poker-server' + (stage ? '-staging' : '');
  const target = base + '/workers/scripts/' + id;
  const get = async path => (await request({ method: 'GET', path })).result;
  const current = (await get(target + '/deployments')).deployments[0].versions;
  if (
    current.length !== 1 ||
    current[0].percentage !== 100 ||
    current[0].version_id !== expectedVersion
  )
    throw Error('Deployment changed during release');
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', js)), b =>
    b.toString(16).padStart(2, '0')
  ).join('');
  if (hash !== sha) throw Error('Bundle digest mismatch');
  const scripts = await get(base + '/workers/scripts');
  if (scripts.find(s => s.id === id)?.migration_tag !== 'v7')
    throw Error('Review Durable Object migrations before deploying');
  const old = await get(target + '/settings');
  const find = name => old.bindings.find(b => b.name === name);
  for (const n of ['JWT_SECRET', 'DATABASE_ENCRYPTION_KEY', 'WALLET_HMAC_SECRET']) {
    if (find(n)?.type !== 'secret_text') throw Error('Missing secret binding ' + n);
  }
  if (
    find('ENVIRONMENT')?.text !== (stage ? 'staging' : 'production') ||
    !find('DB')?.id ||
    !find('WALLET_DO')?.namespace_id ||
    !find('GAME_TABLES')?.namespace_id ||
    !find('LOBBY_COORDINATOR')?.namespace_id ||
    !find('SESSION_STORE')?.namespace_id
  )
    throw Error('Incorrect environment or incomplete bindings');
  const other = await get(
    base + '/workers/scripts/primo-poker-server' + (stage ? '' : '-staging') + '/settings'
  );
  const foreign = new Set(other.bindings.map(b => b.id || b.namespace_id).filter(Boolean));
  if (old.bindings.some(b => foreign.has(b.id || b.namespace_id)))
    throw Error('Shared state across environments');
  const currentMail = find('EMAIL');
  if (currentMail && currentMail.type !== 'send_email') throw Error('Unexpected email binding');
  const allowed_sender_addresses = ['noreply', 'security', 'support', 'tournaments'].map(
    local => local + '@mail.primopoker.club'
  );
  const recipients = stage
    ? testRecipient
      ? [testRecipient]
      : currentMail?.allowed_destination_addresses
    : undefined;
  if (stage && (!Array.isArray(recipients) || !recipients.length))
    throw Error('Set a controlled staging inbox before release');
  const live = await require('./rollout.cjs').activeRelease(get, target, expectedVersion, true);
  if (
    find('VERSION')?.text === sha.slice(0, 12) &&
    live === sha.slice(0, 12) &&
    currentMail &&
    JSON.stringify(currentMail.allowed_sender_addresses?.slice().sort()) ===
      JSON.stringify(allowed_sender_addresses.slice().sort()) &&
    JSON.stringify(currentMail.allowed_destination_addresses ?? []) ===
      JSON.stringify(recipients ?? [])
  )
    return { id, sha, unchanged: true };
  const bindings = [
    { name: 'WALLET_LAYOUT', type: 'plain_text', text: '2' },
    {
      name: 'EMAIL',
      type: 'send_email',
      allowed_sender_addresses,
      ...(stage ? { allowed_destination_addresses: recipients } : {}),
    },
  ];
  const keep_bindings = ['secret_text', 'r2_bucket', 'analytics_engine', 'queue'];
  for (const b of old.bindings) {
    const { type, name } = b;
    if (keep_bindings.includes(type) || name === 'EMAIL' || name === 'WALLET_LAYOUT') continue;
    if (type === 'plain_text')
      bindings.push({ name, type, text: name === 'VERSION' ? sha.slice(0, 12) : b.text });
    else if (type === 'durable_object_namespace' && !b.script_name)
      bindings.push({ type, name, class_name: b.class_name });
    else if (type === 'kv_namespace') bindings.push({ type, name, namespace_id: b.namespace_id });
    else if (type === 'd1') bindings.push({ type, name, id: b.id });
    else throw Error('Review binding before deployment ' + name);
  }
  const md = {
    tail_consumers: [{ service: 'primo-poker-observer' + (stage ? '-staging' : '') }],
    main_module: 'backend.mjs',
    compatibility_date: old.compatibility_date,
    compatibility_flags: old.compatibility_flags,
    bindings,
    keep_bindings,
  };
  if (old.observability) md.observability = old.observability;
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(md)], { type: 'application/json' }));
  form.append(
    'backend.mjs',
    new Blob([js], { type: 'application/javascript+module' }),
    'backend.mjs'
  );
  const response = await request({ method: 'PUT', path: target, body: form });
  if (!response.success)
    throw Error('Cloudflare upload failed ' + response.errors?.map(e => e.code));
  return { id, sha, tag: response.result?.migration_tag };
}
module.exports = upload;

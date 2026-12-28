// The public Worker exposes StaffService only to an explicit service binding.
// Do not copy any player secrets, storage, or other capabilities into this Worker.
async function uploadConsole(request, base, stage, bytes, sha, expectedVersion) {
  const suffix = stage ? '-staging' : '';
  const id = 'primo-poker-admin' + suffix;
  const path = base + '/workers/scripts/' + id;
  const target = 'primo-poker-server' + suffix;
  const get = async path => (await request({ method: 'GET', path })).result;
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b =>
    b.toString(16).padStart(2, '0')
  ).join('');
  if (hash !== sha) throw Error('Console digest mismatch');
  const exists = (await get(base + '/workers/scripts')).some(s => s.id === id);
  const origin = 'https://' + id + '.alabamamike.workers.dev';
  if (exists) {
    const versions = (await get(path + '/deployments')).deployments[0].versions;
    const { bindings } = await get(path + '/settings');
    if (
      versions.length !== 1 ||
      versions[0].percentage !== 100 ||
      versions[0].version_id !== expectedVersion ||
      bindings.length !== 2 ||
      !bindings.some(
        b => b.name === 'STAFF_SERVICE' && b.service === target && b.entrypoint === 'StaffService'
      ) ||
      !bindings.some(b => b.name === 'CONSOLE_ORIGIN' && b.text === origin)
    )
      throw Error('Review console deployment or bindings');
  } else if (expectedVersion !== null) throw Error('Console disappeared');
  const metadata = {
    tail_consumers: [{service:'primo-poker-observer'+(stage?'-staging':'')}],
    main_module: 'console.mjs',
    compatibility_date: '2025-09-30',
    bindings: [
      { type: 'service', name: 'STAFF_SERVICE', service: target, entrypoint: 'StaffService' },
      { type: 'plain_text', name: 'CONSOLE_ORIGIN', text: origin },
    ],
  };
  const body = new FormData();
  body.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  body.append(
    'console.mjs',
    new Blob([bytes], { type: 'application/javascript+module' }),
    'console.mjs'
  );
  const upload = await request({ method: 'PUT', path, body });
  if (!upload.success) throw Error('Console upload failed ' + upload.errors?.map(e => e.code));
  const result = await request({
    method: 'POST',
    path: path + '/subdomain',
    body: JSON.stringify({ enabled: true, previews_enabled: false }),
  });
  if (!result.success) throw Error('Console subdomain unavailable');
  return { id, sha };
}
module.exports = uploadConsole;

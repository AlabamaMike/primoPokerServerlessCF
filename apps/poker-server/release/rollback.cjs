// Roll back code only. Never roll back D1, active games or wallet journals.
// Record only acknowledged uploads, and never supersede another release.
module.exports = async function guardedPromotion(request, base, targets, verify, canRestore) {
  const path = name => base + '/workers/scripts/' + name + '/deployments';
  async function version(name) {
    const v = (await request({ method: 'GET', path: path(name) })).result.deployments[0].versions;
    if (v.length !== 1 || v[0].percentage !== 100) throw Error('Unexpected traffic split');
    return v[0].version_id;
  }
  const changed = [];
  try {
    for (const t of targets) {
      if ((await version(t.name)) !== t.before) throw Error('Worker changed before promotion');
      await t.upload();
      const after = await version(t.name);
      if (after !== t.before) changed.push({ ...t, after });
      if (!(await t.matches())) throw Error('Unexpected Worker module');
    }
    await verify();
  } catch (error) {
    if (!changed.length) throw error;
    // Do not move to a pre-MFA release if staff have enrolled in the meantime.
    if (!(await canRestore()))
      throw Error('Automatic rollback blocked by staff enrollment. Operator review required.');
    for (const t of changed) {
      if ((await version(t.name)) !== t.after || !(await t.matches()))
        throw Error('Concurrent release or unknown module. Operator review required.');
    }
    for (const t of changed.reverse()) {
      if ((await version(t.name)) !== t.after) throw Error('Concurrent release. Rollback stopped.');
      const response = await request({
        method: 'POST',
        path: path(t.name),
        body: JSON.stringify({
          strategy: 'percentage',
          versions: [{ version_id: t.before, percentage: 100 }],
          annotations: {
            'workers/message': 'Restore previous version after failed release checks',
          },
        }),
      });
      if (!response.success || (await version(t.name)) !== t.before)
        throw Error('Rollback verification failed');
    }
    throw Error('Previous Worker versions restored. ' + error.message);
  }
};

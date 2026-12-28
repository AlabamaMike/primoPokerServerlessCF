const { createHash } = require('node:crypto');

// Cloudflare serves module Workers as multipart data. Check the entire
// module digest before treating a release as an already deployed build.
module.exports = async function deployedBundle(response, sha, filename = 'backend.mjs') {
  if (!response.ok) throw Error('Could not read deployed Worker');
  const parts = await response.formData();
  const module = parts.get(filename);
  if (!module || typeof module.arrayBuffer !== 'function') throw Error('Missing Worker module');
  return (
    createHash('sha256')
      .update(Buffer.from(await module.arrayBuffer()))
      .digest('hex') === sha
  );
};

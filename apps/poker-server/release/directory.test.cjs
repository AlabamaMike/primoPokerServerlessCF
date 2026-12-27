const { test } = require('node:test');
const path = require('node:path');
const { buildSync } = require('esbuild');

// Resolve the same TypeScript imports as the Worker without a workspace install.
const { outputFiles } = buildSync({
  entryPoints: [path.resolve(__dirname, '../../../packages/persistence/src/lobby-directory.ts')],
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
});
const directory = { exports: {} };
new Function('module', 'require', outputFiles[0].text)(directory, require);
require('./directory-cases.cjs')(test, directory.exports.LobbyDirectory);

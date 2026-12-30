const path = require('node:path');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { build } = require('esbuild');
const root = path.resolve(__dirname, '../../..');
const packages = [
  'api',
  'core',
  'types',
  'shared',
  'logging',
  'security',
  'persistence',
  'profiles',
];
const outfile = path.join(__dirname, 'dist/backend.mjs');
const alias = Object.fromEntries(
  packages.map(k => ['@primo-poker/' + k, './packages/' + k + '/src'])
);
// Prefer the tested versions even in a workspace that has installed other dependencies.
for (const dep of ['hono', 'itty-router', 'jose'])
  alias[dep] = path.join(__dirname, 'node_modules', dep);
// The API generator relies on the version 3 schema introspection interface.
alias.zod = require.resolve('zod/v3');
build({
  absWorkingDir: root,
  entryPoints: ['apps/poker-server/src/index.ts'],
  platform: 'browser',
  conditions: ['worker', 'browser'],
  external: ['node:*', 'cloudflare:*'],
  format: 'esm',
  target: 'es2022',
  bundle: true,
  minify: true,
  outfile,
  alias,
  nodePaths: [path.join(__dirname, 'node_modules')],
  logLevel: 'info',
})
  .then(() =>
    console.log('SHA256', createHash('sha256').update(readFileSync(outfile)).digest('hex'))
  )
  .catch(() => (process.exitCode = 1));

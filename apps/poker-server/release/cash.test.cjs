const test = require('node:test');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const { outputFiles } = require('esbuild').buildSync({
  stdin: {
    contents: `
    export * from './cash-engine'
    export {sendWallet} from './signed-wallet'
    export {GameTableDurableObject} from './game-table-do'
    export {WalletManagerDurableObject} from './wallet-manager-do'
    export {Hand} from '@primo-poker/core'
  `,
    resolveDir: path.join(root, 'packages/persistence/src'),
    loader: 'ts',
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  alias: Object.fromEntries(
    ['core', 'logging', 'types', 'shared', 'persistence', 'security', 'profiles', 'api'].map(k => [
      '@primo-poker/' + k,
      path.join(root, 'packages', k, 'src'),
    ])
  ),
  nodePaths: [path.join(__dirname, 'node_modules')],
});
const engine = { exports: {} };
new Function('module', 'require', outputFiles[0].text)(engine, require);
require('./cash-cases.cjs')(test, engine);

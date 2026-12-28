// Run the release scenarios directly on instrumented source as well as on the bundle.
require('../../../../apps/poker-server/release/cash-cases.cjs')(test, {
  exports: {
    ...require('../cash-engine'),
    ...require('../sit-and-go'),
    ...require('../signed-wallet'),
    ...require('../game-table-do'),
    ...require('../wallet-manager-do'),
    Hand: require('@primo-poker/core').Hand,
  },
});
require('../../../../apps/poker-server/release/directory-cases.cjs')(
  (name, fn) =>
    test(name, async () => {
      const cleanup = [];
      try {
        await fn({ after: cb => cleanup.push(cb) });
      } finally {
        for (const cb of cleanup) cb();
      }
    }),
  require('../lobby-directory').LobbyDirectory
);

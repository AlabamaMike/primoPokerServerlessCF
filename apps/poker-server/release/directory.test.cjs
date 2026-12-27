const { test } = require('node:test');
const { LobbyDirectory } = require('../../../packages/persistence/src/lobby-directory.ts');

require('./directory-cases.cjs')(test, LobbyDirectory);

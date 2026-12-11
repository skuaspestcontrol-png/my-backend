const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { resolveRuntimeDataDir } = require('../lib/runtimeData');

test('portal and module JSON resolution follows the configured persistent root', () => {
  const root = path.resolve('synthetic-build', 'backend');
  const persistent = path.resolve('synthetic-state', 'data');
  assert.equal(resolveRuntimeDataDir(root, {}), path.join(root, 'data'));
  assert.equal(resolveRuntimeDataDir(root, { PERSISTENT_DATA_DIR: '../other-data' }), path.resolve(root, '../other-data'));
  assert.equal(resolveRuntimeDataDir(root, { DATA_DIR: persistent, PERSISTENT_DATA_DIR: 'stale' }), persistent);
});

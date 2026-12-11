const path = require('node:path');

function resolveRuntimeDataDir(backendRoot, env = process.env) {
  const configured = String(env.DATA_DIR || env.PERSISTENT_DATA_DIR || '').trim();
  return path.resolve(backendRoot, configured || 'data');
}

module.exports = { resolveRuntimeDataDir };

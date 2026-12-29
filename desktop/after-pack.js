const fs = require('node:fs');
const path = require('node:path');

/**
 * electron-builder FileMatcher skips nested node_modules for extraResources.
 * Next.js standalone server.js needs its traced node_modules at runtime,
 * so copy the standalone node_modules into resources/frontend after packing.
 */
async function afterPack(context) {
  const projectRoot = path.resolve(__dirname, '..');
  const source = path.join(projectRoot, 'frontend_v2', '.next', 'standalone', 'node_modules');
  const target = path.join(context.appOutDir, 'resources', 'frontend', 'node_modules');
  if (!fs.existsSync(source)) {
    throw new Error(`Frontend standalone node_modules not found: ${source}`);
  }
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true, force: true, dereference: true });
}

module.exports = afterPack;
module.exports.default = afterPack;

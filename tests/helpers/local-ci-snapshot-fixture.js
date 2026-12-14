'use strict';

const fs = require('fs');
const path = require('path');

// Full CI deliberately sets TMPDIR inside its checkout. Nested snapshot tests
// need an independent Linux temporary parent, not that inherited npm ancestry.
function snapshotFixtureDirectory() {
  const parent = ['/var/tmp', '/tmp'].find(candidate => {
    try {
      let current = candidate;
      while (true) {
        const stat = fs.lstatSync(current);
        if (!stat.isDirectory() || fs.realpathSync(current) !== current ||
            ((stat.mode & 0o022) && !(stat.mode & 0o1000))) return false;
        try { fs.lstatSync(path.join(current, 'node_modules')); return false; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        const next = path.dirname(current);
        if (next === current) return true;
        current = next;
      }
    } catch (_) { return false; }
  });
  if (!parent) throw new Error('Snapshot tests require a safe external Linux temporary parent.');
  const directory = fs.mkdtempSync(path.join(parent, 'local-ci-snapshot-test-'));
  fs.chmodSync(directory, 0o700); // Only this freshly owned directory.
  return { directory, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

function installedNpmCli({ selected = process.env.npm_execpath, node = process.execPath } = {}) {
  // npm is a host tool, not a project dependency. npm/npx expose their absolute CLI
  // through npm_execpath; direct Jest can use standard layouts beside the running Node.
  if (selected !== undefined && (typeof selected !== 'string' || !path.isAbsolute(selected))) {
    throw new Error('npm_execpath must name an absolute installed npm/npx CLI');
  }
  const candidates = selected !== undefined ? [selected] : [
    path.resolve(path.dirname(node), '../lib/node_modules/npm/bin/npm-cli.js'),
    path.resolve(path.dirname(node), '../share/nodejs/npm/bin/npm-cli.js')
  ];
  for (const candidate of candidates) {
    let cli;
    try { cli = fs.realpathSync(candidate); }
    catch (error) {
      if (selected === undefined && ['ENOENT', 'ENOTDIR'].includes(error.code)) continue;
      throw error;
    }
    const packageRoot = path.resolve(path.dirname(cli), '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    if (pkg.name !== 'npm' || pkg.bin?.npm !== 'bin/npm-cli.js' || pkg.bin?.npx !== 'bin/npx-cli.js' ||
        !['npm-cli.js', 'npx-cli.js'].some(name => path.join(packageRoot, 'bin', name) === cli) ||
        !fs.statSync(cli).isFile()) throw new Error('Selected executable is not the installed npm/npx CLI');
    const npmCli = path.join(packageRoot, pkg.bin.npm);
    if (fs.realpathSync(npmCli) !== npmCli || !fs.statSync(npmCli).isFile()) throw new Error('Installed npm CLI identity is invalid');
    return npmCli;
  }
  throw new Error('Installed npm CLI unavailable: run Jest through npm/npx or provide a standard Node/npm installation');
}

module.exports = { snapshotFixtureDirectory, installedNpmCli };

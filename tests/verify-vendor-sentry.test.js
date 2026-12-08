'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { verifyVendoredSentry } = require('../scripts/verify-vendor-sentry');

describe('vendored Sentry verification', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-test-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('rejects ranges and installed version mismatch before building', async () => {
    const packageFile = path.join(dir, 'package.json');
    fs.writeFileSync(packageFile, JSON.stringify({ dependencies: { '@sentry/browser': '^11.24.0' } }));
    await expect(verifyVendoredSentry({ packageFile })).rejects.toThrow('exact-pinned');
    fs.writeFileSync(packageFile, JSON.stringify({ dependencies: { '@sentry/browser': '11.24.0' } }));
    const installed = path.join(dir, 'installed.json');
    fs.writeFileSync(installed, JSON.stringify({ version: '11.23.0' }));
    await expect(verifyVendoredSentry({ packageFile, resolvePackage: () => installed })).rejects.toThrow('does not match');
  });

  test('verifies the actual bundle and refuses altered bytes', () => {
    const root = path.resolve(__dirname, '..');
    const script = path.join(root, 'scripts/verify-vendor-sentry.js');
    const good = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
    expect(good.status).toBe(0);
    const target = path.join(dir, 'altered.js');
    fs.copyFileSync(path.join(root, 'public/vendor/sentry-browser.esm.min.js'), target);
    fs.appendFileSync(target, '\nmodified');
    const code = 'require(process.argv[1]).verifyVendoredSentry({target: process.argv[2]}).catch(e => { console.error(e.message); process.exitCode = 1; });';
    const bad = spawnSync(process.execPath, ['-e', code, script, target], { cwd: root, encoding: 'utf8' });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('missing or mismatched');
  }, 30000);
});

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const root = path.resolve(__dirname, '..');
const vendorFile = path.join(root, 'public/vendor/sentry-browser.esm.min.js');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function verifyVendoredSentry({ sync = false, packageFile = path.join(root, 'package.json'),
  resolvePackage = () => require.resolve('@sentry/browser/package.json'), target = vendorFile } = {}) {
  const pinned = JSON.parse(fs.readFileSync(packageFile, 'utf8')).dependencies?.['@sentry/browser'];
  if (!/^\d+\.\d+\.\d+$/.test(String(pinned || ''))) throw new Error('@sentry/browser must be exact-pinned.');
  const packagePath = resolvePackage();
  const installed = JSON.parse(fs.readFileSync(packagePath, 'utf8')).version;
  if (installed !== pinned) throw new Error(`Installed @sentry/browser@${installed} does not match ${pinned}.`);
  const entry = path.join(path.dirname(packagePath), 'build/npm/esm/prod/index.js');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-sentry-'));
  try {
    const wrapper = path.join(temp, 'entry.js');
    fs.writeFileSync(wrapper, `export { init, browserTracingIntegration } from ${JSON.stringify(entry)};\n`);
    const { build } = await import('vite');
    await build({ root, configFile: false, logLevel: 'silent', build: {
      outDir: path.join(temp, 'out'), emptyOutDir: true, sourcemap: false, minify: true,
      lib: { entry: wrapper, formats: ['es'], fileName: () => 'sentry-browser.esm.min.js' }
    } });
    const built = path.join(temp, 'out/sentry-browser.esm.min.js');
    if (sync) fs.copyFileSync(built, target);
    if (!fs.existsSync(target) || sha256(built) !== sha256(target)) {
      throw new Error('Vendored Sentry bundle missing or mismatched; run npm run sync:vendor-sentry.');
    }
    return { ok: true, version: installed };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  try {
    const result = await verifyVendoredSentry({ sync: process.argv.includes('--sync') });
    console.log(`Vendored @sentry/browser@${result.version} verified.`);
  } catch (err) {
    console.error(`Vendored Sentry check FAILED: ${err.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) void main();
module.exports = { sha256, verifyVendoredSentry };

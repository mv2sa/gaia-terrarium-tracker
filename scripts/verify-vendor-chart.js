'use strict';

// Project Arcadia pins Chart.js exactly and serves it locally (no CDN) so Trends charts render
// deterministically offline and in tests -- see the "Chart runtime" decision in
// docs/projects/project-arcadia.md. This script is the single source of truth that:
//   1. `chart.js` stays an exact-pinned (not range) dependency in package.json;
//   2. the installed `chart.js` package actually matches that pinned version; and
//   3. public/vendor/chart.umd.min.js (the file <script src> loads in the browser) is
//      byte-identical to the installed package's own UMD bundle.
// This also gives knip a real, reachable `require('chart.js/...')` call so the pinned
// dependency and the vendored bundle are tracked as legitimate usage rather than ignored.
//
// Usage:
//   node scripts/verify-vendor-chart.js         # verify only (default; `npm run check:vendor-chart`)
//   node scripts/verify-vendor-chart.js --sync  # copy the installed bundle over the vendored one

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PACKAGE_FILE = path.join(__dirname, '..', 'package.json');
const VENDOR_FILE = path.join(__dirname, '..', 'public', 'vendor', 'chart.umd.min.js');
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+$/;

function sha256(filePath, readFile = fs.readFileSync) {
  return crypto.createHash('sha256').update(readFile(filePath)).digest('hex');
}

function verifyVendoredChart({
  readFile = fs.readFileSync,
  existsImpl = fs.existsSync,
  packageFile = PACKAGE_FILE,
  vendorFile = VENDOR_FILE,
  resolveChartEntry = () => require.resolve('chart.js')
} = {}) {
  const pkg = JSON.parse(readFile(packageFile, 'utf8'));
  const pinned = pkg.dependencies && pkg.dependencies['chart.js'];
  if (!EXACT_VERSION_RE.test(String(pinned || ''))) {
    return { ok: false, reason: `chart.js must be an exact-pinned dependency in package.json (found "${pinned}").` };
  }
  let chartDir;
  try {
    // chart.js's package.json "exports" map only publishes ".", "./auto", and "./helpers", so
    // resolve the package root from its main entry point rather than require()-ing
    // "chart.js/package.json" directly (that subpath is not in "exports" and would throw).
    chartDir = path.dirname(path.dirname(resolveChartEntry()));
  } catch (err) {
    return { ok: false, reason: `chart.js is not installed (${err.message}). Run npm install.` };
  }
  const chartPackageJsonPath = path.join(chartDir, 'package.json');
  const installedPkg = JSON.parse(readFile(chartPackageJsonPath, 'utf8'));
  if (installedPkg.version !== pinned) {
    return { ok: false, reason: `Installed chart.js@${installedPkg.version} does not match the pinned dependency ${pinned}. Run npm install.` };
  }
  const installedBundle = path.join(chartDir, 'dist', 'chart.umd.min.js');
  if (!existsImpl(installedBundle)) {
    return { ok: false, reason: `Installed chart.js@${installedPkg.version} is missing dist/chart.umd.min.js at ${installedBundle}.` };
  }
  if (!existsImpl(vendorFile)) {
    return { ok: false, reason: `Vendored bundle is missing at ${vendorFile}. Run with --sync to create it.`, installedBundle, vendorFile, version: installedPkg.version };
  }
  const installedHash = sha256(installedBundle, readFile);
  const vendorHash = sha256(vendorFile, readFile);
  if (installedHash !== vendorHash) {
    return {
      ok: false,
      reason: `public/vendor/chart.umd.min.js does not byte-match the installed chart.js@${installedPkg.version} UMD bundle. Run with --sync to update it.`,
      installedBundle,
      vendorFile,
      version: installedPkg.version
    };
  }
  return { ok: true, version: installedPkg.version, installedBundle, vendorFile };
}

function syncVendoredChart({ installedBundle, vendorFile, copyFile = fs.copyFileSync }) {
  copyFile(installedBundle, vendorFile);
}

function main({
  argv = process.argv.slice(2),
  logger = console,
  exit = process.exit,
  verify = verifyVendoredChart,
  sync = syncVendoredChart
} = {}) {
  const result = verify();
  if (result.ok) {
    logger.log(`Vendored Chart.js bundle matches the pinned chart.js@${result.version} package.`);
    return exit(0);
  }
  if (argv.includes('--sync') && result.installedBundle && result.vendorFile) {
    sync(result);
    logger.log(`Synced public/vendor/chart.umd.min.js from the installed chart.js@${result.version} package.`);
    return exit(0);
  }
  logger.error(`Vendored Chart.js bundle check FAILED: ${result.reason}`);
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  PACKAGE_FILE,
  VENDOR_FILE,
  sha256,
  verifyVendoredChart,
  syncVendoredChart,
  main
};

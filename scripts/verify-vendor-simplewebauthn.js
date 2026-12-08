'use strict';

// A2-09.3b vendors the real `@simplewebauthn/browser` ESM package source (unmodified, source
// files only -- no .d.ts/.map, and no unused types/dom.js) under
// public/vendor/simplewebauthn-browser/ so the passkey registration ceremony can `import {
// startRegistration }` from a real relative path that both the native-ESM browser runtime
// (public/app.js is served directly from public/, not bundled) and the Vite build resolve
// identically. This mirrors scripts/verify-vendor-chart.js: it is the single source of truth that:
//   1. `@simplewebauthn/browser` stays an exact-pinned (not range) dependency in package.json;
//   2. the installed `@simplewebauthn/browser` package actually matches that pinned version; and
//   3. every vendored public/vendor/simplewebauthn-browser/**/*.js file is byte-identical to the
//      installed package's own esm/ source file.
// This also gives knip a real, reachable `require.resolve('@simplewebauthn/browser')` call so the
// pinned dependency is tracked as legitimate usage rather than an unused dependency finding.
//
// Usage:
//   node scripts/verify-vendor-simplewebauthn.js         # verify only (default; `npm run check:vendor-simplewebauthn`)
//   node scripts/verify-vendor-simplewebauthn.js --sync  # copy the installed files over the vendored ones

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PACKAGE_FILE = path.join(__dirname, '..', 'package.json');
const VENDOR_DIR = path.join(__dirname, '..', 'public', 'vendor', 'simplewebauthn-browser');
// The whole public/vendor/ tree is excluded from the lint/size/complexity/dead-code gates, so this
// script guards the ENTIRE root: every file must be either the Chart.js UMD bundle (whose CONTENT
// is verified separately by scripts/verify-vendor-chart.js) or a byte-verified @simplewebauthn file.
// Anything else could smuggle unverified first-party code past those gates.
const VENDOR_ROOT = path.join(__dirname, '..', 'public', 'vendor');
const CHART_VENDOR_FILE = 'chart.umd.min.js';
const EXACT_VERSION_RE = /^\d+\.\d+\.\d+$/;

// The exact runtime import graph reachable from esm/index.js. types/dom.js is a TypeScript-only
// declaration file never imported by runtime code, so it is deliberately not vendored.
const VENDORED_RELATIVE_FILES = [
  'index.js',
  'methods/startRegistration.js',
  'methods/startAuthentication.js',
  'helpers/base64URLStringToBuffer.js',
  'helpers/browserSupportsWebAuthn.js',
  'helpers/browserSupportsWebAuthnAutofill.js',
  'helpers/bufferToBase64URLString.js',
  'helpers/identifyAuthenticationError.js',
  'helpers/identifyRegistrationError.js',
  'helpers/isValidDomain.js',
  'helpers/platformAuthenticatorIsAvailable.js',
  'helpers/toAuthenticatorAttachment.js',
  'helpers/toPublicKeyCredentialDescriptor.js',
  'helpers/webAuthnAbortService.js',
  'helpers/webAuthnError.js',
  'types/index.js'
];

function sha256(filePath, readFile = fs.readFileSync) {
  return crypto.createHash('sha256').update(readFile(filePath)).digest('hex');
}

// Lists every file under `dir` as forward-slash relative paths (recursively). Used to reject any
// file present in the vendor tree that is not part of the verified upstream file set.
function listFilesRecursive(dir, readdirImpl = fs.readdirSync, base = dir) {
  const out = [];
  let entries;
  try {
    entries = readdirImpl(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full, readdirImpl, base));
    } else {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out;
}

function verifyVendoredSimplewebauthn({
  readFile = fs.readFileSync,
  existsImpl = fs.existsSync,
  packageFile = PACKAGE_FILE,
  vendorDir = VENDOR_DIR,
  vendorRoot = VENDOR_ROOT,
  resolveEntry = () => require.resolve('@simplewebauthn/browser')
} = {}) {
  const pkg = JSON.parse(readFile(packageFile, 'utf8'));
  const pinned = pkg.dependencies && pkg.dependencies['@simplewebauthn/browser'];
  if (!EXACT_VERSION_RE.test(String(pinned || ''))) {
    return { ok: false, reason: `@simplewebauthn/browser must be an exact-pinned dependency in package.json (found "${pinned}").` };
  }
  let packageDir;
  try {
    // The package's "exports" map only publishes ".", so resolve the package root from the
    // resolved entry file (CJS resolves to script/index.js; either way it is one directory
    // under the package root) rather than require()-ing
    // "@simplewebauthn/browser/package.json" directly.
    packageDir = path.dirname(path.dirname(resolveEntry()));
  } catch (err) {
    return { ok: false, reason: `@simplewebauthn/browser is not installed (${err.message}). Run npm install.` };
  }
  const installedPackageJsonPath = path.join(packageDir, 'package.json');
  const installedPkg = JSON.parse(readFile(installedPackageJsonPath, 'utf8'));
  if (installedPkg.version !== pinned) {
    return { ok: false, reason: `Installed @simplewebauthn/browser@${installedPkg.version} does not match the pinned dependency ${pinned}. Run npm install.` };
  }
  const installedEsmDir = path.join(packageDir, 'esm');
  const mismatches = [];
  for (const relativeFile of VENDORED_RELATIVE_FILES) {
    const installedFile = path.join(installedEsmDir, relativeFile);
    const vendorFile = path.join(vendorDir, relativeFile);
    if (!existsImpl(installedFile)) {
      mismatches.push(`installed @simplewebauthn/browser@${installedPkg.version} is missing esm/${relativeFile}.`);
      continue;
    }
    if (!existsImpl(vendorFile)) {
      mismatches.push(`vendored file is missing at public/vendor/simplewebauthn-browser/${relativeFile}.`);
      continue;
    }
    if (sha256(installedFile, readFile) !== sha256(vendorFile, readFile)) {
      mismatches.push(`public/vendor/simplewebauthn-browser/${relativeFile} does not byte-match the installed esm/${relativeFile}.`);
    }
  }
  // Reject any UNEXPECTED file under the vendor tree. Everything in public/vendor/** is excluded
  // from the lint/size/complexity/dead-code gates, so an extra file there could smuggle in
  // unverified first-party code; only the exact byte-verified upstream file set is allowed.
  // Reject any UNEXPECTED file anywhere under the gate-excluded public/vendor/ root. The only
  // allowed files are the Chart.js UMD bundle and the exact byte-verified @simplewebauthn set;
  // an extra file here could smuggle unverified first-party code past lint/size/complexity/knip.
  const allowedRootFiles = new Set([
    CHART_VENDOR_FILE,
    // Content is independently verified by scripts/verify-vendor-sentry.js.
    'sentry-browser.esm.min.js',
    ...VENDORED_RELATIVE_FILES.map(relativeFile => `simplewebauthn-browser/${relativeFile}`)
  ]);
  for (const actual of listFilesRecursive(vendorRoot)) {
    if (!allowedRootFiles.has(actual)) {
      mismatches.push(`unexpected file public/vendor/${actual} is not part of the verified vendored surface (Chart.js UMD bundle or @simplewebauthn/browser esm); remove it or add it to the verified allowlist.`);
    }
  }
  if (mismatches.length) {
    return { ok: false, reason: mismatches.join(' '), installedEsmDir, vendorDir, version: installedPkg.version };
  }
  return { ok: true, version: installedPkg.version, installedEsmDir, vendorDir };
}

function syncVendoredSimplewebauthn({ installedEsmDir, vendorDir, copyFile = fs.copyFileSync, mkdirImpl = fs.mkdirSync }) {
  for (const relativeFile of VENDORED_RELATIVE_FILES) {
    const target = path.join(vendorDir, relativeFile);
    mkdirImpl(path.dirname(target), { recursive: true });
    copyFile(path.join(installedEsmDir, relativeFile), target);
  }
}

function main({
  argv = process.argv.slice(2),
  logger = console,
  exit = process.exit,
  verify = verifyVendoredSimplewebauthn,
  sync = syncVendoredSimplewebauthn
} = {}) {
  const result = verify();
  if (result.ok) {
    logger.log(`Vendored @simplewebauthn/browser source matches the pinned @simplewebauthn/browser@${result.version} package.`);
    return exit(0);
  }
  if (argv.includes('--sync') && result.installedEsmDir && result.vendorDir) {
    sync(result);
    logger.log(`Synced public/vendor/simplewebauthn-browser/ from the installed @simplewebauthn/browser@${result.version} package.`);
    return exit(0);
  }
  logger.error(`Vendored @simplewebauthn/browser check FAILED: ${result.reason}`);
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  PACKAGE_FILE,
  VENDOR_DIR,
  VENDORED_RELATIVE_FILES,
  sha256,
  verifyVendoredSimplewebauthn,
  syncVendoredSimplewebauthn,
  main
};

'use strict';

const fs = require('fs');
const path = require('path');
const { INCLUDED_TABLES, DROPPED_TABLES, getSourceProjectDescriptors } = require('../../../lib/sensor-authority-dla/source-spec');
const { validateRow } = require('./core-table-fold');
const { validateProfile } = require('../../../lib/resident-profile-schema');
const { normalizeAndAssertPath } = require('./file-path-security');
const { IntegrationContractError } = require('./contracts');
const { SECRET_CANARY, computeTableRootFromRestoredRows } = require('./oracle');
const { readControlArtifactRef } = require('./pilot-control-comparison-record');
const rawEvidence = new WeakMap();

function registerRawSourceEvidence(snapshot, key, size, sha256) {
  let entries = rawEvidence.get(snapshot);
  if (!entries) { entries = new Map(); rawEvidence.set(snapshot, entries); }
  entries.set(key, Object.freeze({ size, sha256 }));
}

function getRegisteredRawSourceEvidence(snapshot) {
  const entries = rawEvidence.get(snapshot);
  if (!entries) throw new Error('Raw source evidence was not registered from pinned descriptors');
  return Object.freeze(Object.fromEntries([...entries].map(([key, value]) => [key, value])));
}

function fail(code, message) { throw new IntegrationContractError(code, message); }

function compareIndependentExpectations({ expectations, restoredTarget } = {}) {
  if (!expectations || !Array.isArray(expectations.tables) || !Array.isArray(expectations.files) ||
      !restoredTarget || !fs.existsSync(restoredTarget)) fail('OFFLINE_EXPECTATIONS_INVALID', 'expectations and restored target are required');
  const target = path.resolve(restoredTarget), descriptors = getSourceProjectDescriptors();
  if (expectations.tables.length !== INCLUDED_TABLES.length ||
      expectations.tables.map(item => item.name).join('\0') !== INCLUDED_TABLES.join('\0')) {
    fail('OFFLINE_TABLE_INVENTORY_MISMATCH', 'offline expectation must contain the exact 41 included tables');
  }
  let totalBytes = 0;
  for (const item of expectations.tables) {
    const expected = readControlArtifactRef(item.ref);
    if (expected.length !== item.size || expected.length !== item.ref.size ||
        require('./contracts').sha256Hex(expected) !== item.sha256 ||
        !/^[0-9a-f]{64}$/.test(item.tableRoot) || !Number.isSafeInteger(item.rowCount)) {
      fail('OFFLINE_TABLE_EXPECTATION_INVALID', `C1/C2 table expectation is invalid for ${item.name}`);
    }
    if (expected.includes(Buffer.from(SECRET_CANARY))) fail('SECURITY_VIOLATION', `Canary found in expected table ${item.name}`);
    const restoredPath = path.join(target, 'sensor-authority', `${item.name}.jsonl`);
    let restored;
    try { restored = fs.readFileSync(restoredPath); }
    catch (_) { fail('RESTORED_TABLE_MISSING', `Restored output omitted ${item.name}`); }
    if (restored.includes(Buffer.from(SECRET_CANARY))) fail('SECURITY_VIOLATION', `Canary found in restored table ${item.name}`);
    if (!restored.equals(expected)) fail('TABLE_HASH_MISMATCH', `Restored bytes differ for ${item.name}`);
    const lines = restored.length ? restored.toString('utf8').trimEnd().split('\n') : [];
    const rows = lines.map(line => JSON.parse(line));
    if (rows.length !== item.rowCount) fail('ROW_COUNT_MISMATCH', `Restored row count differs for ${item.name}`);
    rows.forEach(row => validateRow(row, descriptors[item.name]));
    if (computeTableRootFromRestoredRows(item.name, rows) !== item.tableRoot) {
      fail('CLASS_A_ROOT_MISMATCH', `Restored Class-A root differs for ${item.name}`);
    }
    totalBytes += expected.length;
  }
  for (const dropped of DROPPED_TABLES) {
    if (fs.existsSync(path.join(target, 'sensor-authority', `${dropped}.jsonl`))) {
      fail('SECURITY_VIOLATION', `Dropped table appeared in restoration: ${dropped}`);
    }
  }

  const expectedPaths = new Set();
  for (const item of expectations.files) {
    if (!['N', 'T', 'R'].includes(item.root) || normalizeAndAssertPath(item.path) !== item.path ||
        !Number.isFinite(item.mtimeMs) || !Number.isSafeInteger(item.sourceSize) ||
        !/^[0-9a-f]{64}$/.test(item.sourceSha256)) fail('OFFLINE_FILE_EXPECTATION_INVALID', 'Offline file expectation metadata is invalid');
    const expected = readControlArtifactRef(item.ref);
    if (expected.length !== item.size || require('./contracts').sha256Hex(expected) !== item.sha256) {
      fail('OFFLINE_FILE_EXPECTATION_INVALID', `Offline file reference differs for ${item.root}/${item.path}`);
    }
    if (expected.includes(Buffer.from(SECRET_CANARY))) fail('SECURITY_VIOLATION', `Canary found in expected file ${item.root}/${item.path}`);
    const restoredPath = path.join(target, 'roots', item.root, item.path);
    let restored;
    try { restored = fs.readFileSync(restoredPath); }
    catch (_) { fail('RESTORED_FILE_MISSING', `Restored output omitted ${item.root}/${item.path}`); }
    if (restored.includes(Buffer.from(SECRET_CANARY))) fail('SECURITY_VIOLATION', `Canary found in restored file ${item.root}/${item.path}`);
    if (!restored.equals(expected)) fail('FILE_HASH_MISMATCH', `Restored bytes differ for ${item.root}/${item.path}`);
    if (item.root === 'T' && Math.abs(fs.statSync(restoredPath).mtimeMs - item.mtimeMs) > 1.0) {
      fail('MEDIA_MTIME_DRIFT', `Restored media mtime differs for ${item.path}`);
    }
    if (item.root === 'R' && item.path.endsWith('.json')) {
      const profile = JSON.parse(restored.toString('utf8'));
      const [terrariumId, filename] = item.path.split('/');
      const residentId = filename?.replace(/\.json$/, '');
      const valid = validateProfile(profile, { terrariumId, residentId });
      if (!valid.valid) fail('INVALID_RESTORED_PROFILE', `Restored profile is invalid for ${item.path}`);
    }
    expectedPaths.add(path.resolve(restoredPath));
    totalBytes += expected.length;
  }

  let filesChecked = 0;
  for (const root of ['N', 'T', 'R']) {
    const rootPath = path.join(target, 'roots', root);
    if (!fs.existsSync(rootPath)) {
      if (expectations.files.some(file => file.root === root)) fail('RESTORED_ROOT_MISSING', `Restored root ${root} is missing`);
      continue;
    }
    const walk = directory => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (!entry.isFile() || !expectedPaths.has(path.resolve(file))) {
          fail('UNEXPECTED_RESTORED_FILE', `Unexpected restored file: ${file}`);
        } else {
          filesChecked += 1;
        }
      }
    };
    walk(rootPath);
  }
  return Object.freeze({ matched: true, tablesChecked: INCLUDED_TABLES.length, filesChecked,
    totalScrubBytes: totalBytes, classA: true, classB: true });
}

module.exports = { registerRawSourceEvidence, getRegisteredRawSourceEvidence, compareIndependentExpectations };

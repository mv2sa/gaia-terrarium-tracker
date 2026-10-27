#!/usr/bin/env node
'use strict';

const path = require('path');
const {
  ROLES,
  CONTRACT_REGISTRY,
  DECLARED_LIB_VERSIONED_FILES,
  STATIC_CLOSURE_ROOTS,
  EXPECTED_OBJECT_COUNT,
  EXPECTED_TABLE_COUNT,
  EXPECTED_FINGERPRINT_SHA256,
  normalizePath,
  validateWindowLimits,
  scanLibDirectory,
  checkRegistryUnversionedContract,
  checkStaticSelectors,
  checkSchemaFingerprint,
  checkDurabilityExceptions,
  checkStaticImportClosure,
  checkSchemaVersions
} = require('./schema-version-policy');

function runCli() {
  const args = process.argv.slice(2);
  let root = process.cwd();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-schema-versions.js [--root <path>]');
      console.log('\nEnforces Chronos role-aware schema-version policy:');
      console.log('  - Max historical compatibility window <= 2 predecessors for post-baseline contracts');
      console.log('  - Explicit roles: runtime_writer/admission N only, compat_reader N-1/N-2, offline_recovery, frozen reference');
      console.log('  - Independent axes: DB 10, companion 2, manifest 2, DLA 1, R1DB 1, provisioning 2, assignment 3, transport 1, researchDB 11, analysisraster 1, admission 5');
      console.log('  - Bounded static literal import closure (no predecessor stores, offline recovery, or test references in runtime)');
      console.log('  - Meaningful static selector enforcement (v10 DB, v5 admission)');
      console.log('  - No undeclared schema version files in lib/');
      console.log('  - No unauthorized v11 production authority openers (research 11 separate in tools/blue-whale)');
      console.log('  - No synthetic schema_version stamp on unversioned terrariums.json registry');
      process.exit(0);
    } else if (arg.startsWith('--root=')) {
      root = path.resolve(arg.slice('--root='.length));
    } else if (arg === '--root') {
      root = path.resolve(args[++i]);
    }
  }

  const result = checkSchemaVersions({ root });

  if (!result.ok) {
    console.error(`\nSchema version policy violations found (${result.violations.length}):\n`);
    for (const v of result.violations) {
      console.error(`  [${v.rule}] ${v.file || v.contractId || 'schema-policy'}`);
      console.error(`    ${v.message}`);
      if (v.target) console.error(`    -> target: ${v.target}`);
      console.error('');
    }
    process.exit(1);
  } else {
    console.log(`Schema version policy clean: verified ${result.registryCount} contracts, 0 violations.`);
    process.exit(0);
  }
}

if (require.main === module) {
  runCli();
}

module.exports = {
  ROLES,
  CONTRACT_REGISTRY,
  DECLARED_LIB_VERSIONED_FILES,
  STATIC_CLOSURE_ROOTS,
  EXPECTED_OBJECT_COUNT,
  EXPECTED_TABLE_COUNT,
  EXPECTED_FINGERPRINT_SHA256,
  normalizePath,
  validateWindowLimits,
  scanLibDirectory,
  checkRegistryUnversionedContract,
  checkStaticSelectors,
  checkSchemaFingerprint,
  checkDurabilityExceptions,
  checkStaticImportClosure,
  checkSchemaVersions,
  runCli
};

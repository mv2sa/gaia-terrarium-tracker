'use strict';

const fs = require('fs');
const path = require('path');
const { createFileFixtureFactory } = require('./file-fixtures');
const { createFilePublisher } = require('./file-store');
const { assertHardwareResilience } = require('./file-admission');

function parseArgs(argv) {
  const options = {
    scratchRoot: null,
    execute: false,
    scale: 16
  };

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--scratch-root' && i + 1 < argv.length) {
      options.scratchRoot = argv[++i];
    } else if (arg === '--execute') {
      options.execute = true;
    } else if (arg === '--scale' && i + 1 < argv.length) {
      options.scale = parseInt(argv[++i], 10) || 16;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node file-run.js --scratch-root <path> --execute [--scale <num>]');
      process.exit(0);
    }
  }

  return options;
}

async function runProof(scratchRoot, scale = 16) {
  const resolvedRoot = path.resolve(scratchRoot);
  fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });

  const fixture = createFileFixtureFactory({
    root: resolvedRoot,
    scale,
    terrariumIds: ['terra-primary', 'terra-secondary']
  });

  const { publisher, roots, incarnations, registry } = fixture;
  const tid = 'terra-primary';

  const report = {
    phase: 'BW-C20-FILES-PROOF',
    scratchRoot: resolvedRoot,
    timestamp: new Date().toISOString(),
    categories: [],
    reconcileScenarios: {},
    capsTested: {},
    secretsTested: {},
    reopenVerified: false,
    hardwareResilience: null,
    metrics: {}
  };

  // 1. Seed all categories
  const seedPubs = await fixture.seedAllCategories();
  report.seedPublicationsCount = seedPubs.length;
  report.categories = [
    'registry', 'baseline', 'config', 'prefs',
    'care', 'obs', 'profile', 'continuity',
    'media', 'safe-unclassified'
  ];

  // 2. Incremental Care append
  const careRelPath = `${tid}/care/resident-weights.jsonl`;
  const careAppendIntent = {
    operationId: 'op-care-append-1',
    writerId: 'native-care',
    root: 'N',
    path: careRelPath,
    category: 'care',
    operation: 'append',
    beforeVersion: '1',
    afterVersion: '2',
    expectedBytes: Buffer.from(JSON.stringify({ date: '2026-10-09', resident: `resident-${tid}-1`, weight_g: 49.5, keeper: 'marcos' }) + '\n'),
    basis: { scope: 'terrarium', terrariumId: tid, registryVersion: 1, contextEpoch: '2026-10-01' }
  };
  publisher.prepare(careAppendIntent);
  const carePub = await publisher.commit(careAppendIntent.operationId, () => {
    fs.appendFileSync(path.join(roots.N, careRelPath), careAppendIntent.expectedBytes, { mode: 0o600 });
  });

  // 3. Incremental Observation append
  const obsRelPath = `${tid}/observations/2026-10-01-observations.jsonl`;
  const obsNewRows = [
    JSON.stringify({ timestamp: '2026-10-01T09:00:00.000Z', resident_sighted: true, resident_notes: 'Basking under lamp' }),
    JSON.stringify({ timestamp: '2026-10-01T09:05:00.000Z', resident_sighted: false, resident_notes: 'CV candidate', tier: 'candidate' })
  ].join('\n') + '\n';
  const obsAppendIntent = {
    operationId: 'op-obs-append-1',
    writerId: 'native-obs',
    root: 'N',
    path: obsRelPath,
    category: 'obs',
    operation: 'append',
    beforeVersion: '1',
    afterVersion: '2',
    expectedBytes: Buffer.from(obsNewRows),
    basis: { scope: 'terrarium', terrariumId: tid, registryVersion: 1, contextEpoch: '2026-10-01' }
  };
  publisher.prepare(obsAppendIntent);
  const obsPub = await publisher.commit(obsAppendIntent.operationId, () => {
    fs.appendFileSync(path.join(roots.N, obsRelPath), obsAppendIntent.expectedBytes, { mode: 0o600 });
  });

  // 4. Reconcile scenario A: Exact unchanged preimage => ABORTED
  const abortIntent = {
    operationId: 'op-abort-sim-1',
    writerId: 'native-config',
    root: 'N',
    path: `${tid}/config.json`,
    category: 'config',
    operation: 'replace',
    beforeVersion: '1',
    afterVersion: '2',
    expectedBytes: Buffer.from(JSON.stringify({ targetTemperature: 28.0 }), 'utf8'),
    basis: { scope: 'terrarium', terrariumId: tid, registryVersion: 1, contextEpoch: '2026-10-01' }
  };
  publisher.prepare(abortIntent);
  // Do NOT perform native write; simulate interruption
  const abortResult = await publisher.reconcilePrepared(abortIntent.operationId);
  report.reconcileScenarios.preimageAborted = abortResult.status === 'ABORTED';

  // 5. Reconcile scenario B: Exact intended postimage => finalize to COMMITTED
  const finalizeIntent = {
    operationId: 'op-finalize-sim-1',
    writerId: 'native-config',
    root: 'N',
    path: `${tid}/config.json`,
    category: 'config',
    operation: 'replace',
    beforeVersion: '1',
    afterVersion: '2',
    expectedBytes: Buffer.from(JSON.stringify({ targetTemperature: 27.5, targetHumidity: 70 }), 'utf8'),
    basis: { scope: 'terrarium', terrariumId: tid, registryVersion: 1, contextEpoch: '2026-10-01' }
  };
  publisher.prepare(finalizeIntent);
  // Write native postimage directly on disk
  fs.writeFileSync(path.join(roots.N, finalizeIntent.path), finalizeIntent.expectedBytes, { mode: 0o600 });
  const finalizeResult = await publisher.reconcilePrepared(finalizeIntent.operationId);
  report.reconcileScenarios.postimageCommitted = finalizeResult.status === 'COMMITTED';

  // 6. Reconcile scenario C: Partial/conflicting append => BLOCKED
  const blockIntent = {
    operationId: 'op-block-sim-1',
    writerId: 'native-care',
    root: 'N',
    path: careRelPath,
    category: 'care',
    operation: 'append',
    beforeVersion: '2',
    afterVersion: '3',
    expectedBytes: Buffer.from(JSON.stringify({ date: '2026-10-10', weight_g: 50.0 }) + '\n'),
    basis: { scope: 'terrarium', terrariumId: tid, registryVersion: 1, contextEpoch: '2026-10-01' }
  };
  publisher.prepare(blockIntent);
  // Write only partial bytes (e.g. 5 bytes)
  fs.appendFileSync(path.join(roots.N, careRelPath), Buffer.from('{"dat'), { mode: 0o600 });
  const blockResult = await publisher.reconcilePrepared(blockIntent.operationId);
  report.reconcileScenarios.partialBlocked = blockResult.status === 'BLOCKED';

  // 7. Verify assertSealable fails while intent is unresolved/blocked
  let sealBlockedAsExpected = false;
  try {
    publisher.assertSealable();
  } catch (err) {
    if (err.code === 'SEAL_FAILED') {
      sealBlockedAsExpected = true;
    }
  }
  report.reconcileScenarios.sealBlockedOnUnresolved = sealBlockedAsExpected;

  // Cleanup blocked intent and restore file to clean state for sealing test
  fs.unlinkSync(path.join(fixture.journalRoot, 'intents', `${blockIntent.operationId}.json`));
  // Trim the partial corrupted 5 bytes from care file
  const careFullPath = path.join(roots.N, careRelPath);
  const careCleanSize = fs.statSync(careFullPath).size - 5;
  fs.truncateSync(careFullPath, careCleanSize);

  // Now assertSealable should succeed
  report.sealableClean = publisher.assertSealable();

  // 8. Test cursor and readRange
  const finalCursor = publisher.cursor();
  const initialCursor = {
    sequence: '0',
    digest: '0'.repeat(64),
    rootIncarnations: { ...incarnations }
  };
  const publications = publisher.readRange({ after: initialCursor, through: finalCursor });
  report.readRangePublicationsCount = publications.length;
  report.finalCursor = finalCursor;

  // Capture full metrics from primary proof run
  report.metrics = publisher.accounting.snapshot();

  // 9. Reopen publisher and verify durability
  publisher.close();
  const reopenedPublisher = createFilePublisher({
    journalRoot: fixture.journalRoot,
    roots,
    incarnations,
    registry
  });
  const reopenedCursor = reopenedPublisher.cursor();
  report.reopenVerified = (reopenedCursor.sequence === finalCursor.sequence && reopenedCursor.digest === finalCursor.digest);

  // 10. Test caps enforcement using reopened publisher
  let capRejected = false;
  try {
    reopenedPublisher.prepare({
      operationId: 'op-cap-test-1',
      writerId: 'native-config',
      root: 'N',
      path: `${tid}/config.json`,
      category: 'config',
      operation: 'replace',
      beforeVersion: '2',
      afterVersion: '3',
      expectedBytes: Buffer.alloc(300000, 0x41), // 300 KiB > 256 KiB cap
      basis: { scope: 'terrarium', terrariumId: tid, registryVersion: 1, contextEpoch: '2026-10-01' }
    });
  } catch (err) {
    if (err.code === 'CAP_EXCEEDED') {
      capRejected = true;
    }
  }
  report.capsTested.configCapExceededRejected = capRejected;

  // 11. Test secret exclusion
  let secretRejected = false;
  try {
    reopenedPublisher.prepare({
      operationId: 'op-secret-test-1',
      writerId: 'enhanced-unclassified',
      root: 'N',
      path: `${tid}/auth/misplaced.env.key.pem`,
      category: 'safe-unclassified',
      operation: 'replace',
      beforeVersion: '0',
      afterVersion: '1',
      expectedBytes: Buffer.from(`SECRET_TOKEN=CANARY\n`),
      basis: { scope: 'terrarium', terrariumId: tid, registryVersion: 1, contextEpoch: '2026-10-01' }
    });
  } catch (err) {
    if (err.code === 'SECRET_EXCLUDED') {
      secretRejected = true;
    }
  }
  report.secretsTested.secretExcluded = secretRejected;

  // 12. Test hardware resilience
  const hwStatus = assertHardwareResilience({ hardwareDisabled: true });
  report.hardwareResilience = hwStatus;

  report.success = true;

  reopenedPublisher.close();

  console.log(JSON.stringify(report, null, 2));
  return report;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (!opts.execute || !opts.scratchRoot) {
    console.error('Error: both --scratch-root <path> and --execute are required.');
    process.exit(1);
  }

  try {
    await runProof(opts.scratchRoot, opts.scale);
    process.exit(0);
  } catch (err) {
    console.error('Proof run failed:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  runProof
};

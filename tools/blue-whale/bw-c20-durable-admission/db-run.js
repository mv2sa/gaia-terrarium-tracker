'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createDbFixture } = require('./db-fixtures');

function parseArgs(argv) {
  const options = {
    scratchRoot: null,
    execute: false,
    scale: 16
  };

  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--scratch-root' && i + 1 < argv.length) {
      options.scratchRoot = argv[i + 1];
      i += 1;
    } else if (arg === '--execute') {
      options.execute = true;
    } else if (arg === '--scale' && i + 1 < argv.length) {
      options.scale = parseInt(argv[i + 1], 10) || 16;
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node db-run.js --scratch-root <path> --execute [--scale <num>]');
      process.exit(0);
    }
  }

  return options;
}

function runDatabaseProof(scratchRoot, scale = 16) {
  const resolvedRoot = path.resolve(scratchRoot);
  fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });

  const fixture = createDbFixture({
    scratchRoot: resolvedRoot,
    scale
  });

  const report = {
    phase: 'BW-C20-DATABASE-PROOF',
    scratchRoot: resolvedRoot,
    timestamp: new Date().toISOString(),
    status: 'UNKNOWN',
    incarnation: fixture.incarnation,
    seedRows: fixture.seedRows,
    coverage: null,
    deltas: [],
    reopenVerified: false,
    guardsVerified: {
      migrationBlocked: false,
      unregisteredConnectionBlocked: false
    }
  };

  try {
    // 1. Initial assertions
    fixture.recorder.assertEligible();
    const initialCursor = fixture.recorder.cursor();
    const cov = fixture.recorder.coverage();
    report.coverage = {
      totalTables: cov.totalTables,
      includedCount: cov.includedCount,
      droppedCount: cov.droppedCount,
      historicalBlockedCount: cov.historicalBlockedCount,
      guardsInstalled: cov.guardsInstalled,
      nativeTriggersRetained: cov.nativeTriggersRetained
    };

    // 2. Step 1 Delta (Sensor events + Purpose update + dropped touch)
    const tx1 = fixture.applyDelta(1);
    report.deltas.push({
      step: 1,
      sequence: tx1.sequence,
      digest: tx1.digest,
      changesCount: tx1.changes.length,
      droppedTouches: tx1.droppedTouches
    });

    // 3. Step 2 Delta (Sensor events + Series rename + dropped touch)
    const tx2 = fixture.applyDelta(2);
    report.deltas.push({
      step: 2,
      sequence: tx2.sequence,
      digest: tx2.digest,
      changesCount: tx2.changes.length,
      droppedTouches: tx2.droppedTouches
    });

    // 4. Verify readRange
    const currentCursor = fixture.recorder.cursor();
    const rangeTxs = fixture.recorder.readRange({ after: initialCursor, through: currentCursor });
    if (rangeTxs.length !== 2) {
      throw new Error(`Expected 2 transactions in readRange, found ${rangeTxs.length}`);
    }

    // 5. Test historical migration write blocked
    let migrationBlocked = false;
    try {
      fixture.recorder.transact({
        transactionId: 'test-mig-block',
        writerId: 'sensor-authority',
        requestDigest: 'a'.repeat(64)
      }, txDb => {
        txDb.prepare("INSERT INTO sensor_migration_lineage (legacy_id) VALUES ('op-x')").run();
      });
    } catch (err) {
      if (err.message && err.message.includes('historical migration table write blocked')) {
        migrationBlocked = true;
      }
    }
    report.guardsVerified.migrationBlocked = migrationBlocked;
    if (!migrationBlocked) {
      throw new Error('Historical migration table write was not blocked');
    }

    // 6. Test ordinary unregistered connection rejected
    let unregisteredBlocked = false;
    const rawDb = new Database(fixture.dbPath);
    try {
      rawDb.prepare("INSERT INTO sensor_producers VALUES ('p-raw', 'n-raw', 't', 'l', 1)").run();
    } catch (err) {
      if (err.message && (err.message.includes('no such function') || err.message.includes('unauthorized write'))) {
        unregisteredBlocked = true;
      }
    } finally {
      try { rawDb.close(); } catch (_) {}
    }
    report.guardsVerified.unregisteredConnectionBlocked = unregisteredBlocked;
    if (!unregisteredBlocked) {
      throw new Error('Unregistered ordinary connection was not blocked from DML');
    }

    // 7. Test Reopen persistence & range verification
    const { recorder: reopenedRecorder } = fixture.reopen();
    const reopenedCursor = reopenedRecorder.cursor();
    if (reopenedCursor.sequence !== currentCursor.sequence || reopenedCursor.digest !== currentCursor.digest) {
      throw new Error('Cursor did not match after database reopen');
    }

    const recheckedRange = reopenedRecorder.readRange({ after: null, through: reopenedCursor });
    if (recheckedRange.length !== 2) {
      throw new Error('ReadRange failed after database reopen');
    }

    report.reopenVerified = true;
    report.status = 'PASS';
    return report;
  } finally {
    fixture.close();
  }
}

function main() {
  const options = parseArgs(process.argv);

  if (!options.scratchRoot) {
    console.error('Error: --scratch-root <path> is required.');
    process.exit(1);
  }

  if (!options.execute) {
    console.error('Error: --execute flag must be provided to run database proof.');
    process.exit(1);
  }

  try {
    const report = runDatabaseProof(options.scratchRoot, options.scale);
    console.log(JSON.stringify(report, null, 2));
    process.exit(0);
  } catch (err) {
    console.error('Database proof run failed:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  runDatabaseProof
};

#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { calibrateStraceProbe } = require('./meter');
const { assertFreshScratchRoot, createSafetyError } = require('../bw-c20-synthetic-evaluation/safety');

function parseArgs(argv = process.argv.slice(2)) {
  const options = {
    scratchRoot: null,
    execute: false,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--execute') {
      options.execute = true;
    } else if (arg === '--scratch-root') {
      i++;
      if (i >= argv.length || argv[i].startsWith('--')) {
        throw createSafetyError('ARGUMENT_MISSING', '--scratch-root requires a directory path');
      }
      options.scratchRoot = path.resolve(argv[i]);
    } else {
      throw createSafetyError('ARGUMENT_UNKNOWN', `Unknown CLI argument: ${arg}`);
    }
  }

  return options;
}

async function runVerifyMeter(options = {}) {
  if (options.help) {
    process.stdout.write(
      'Usage: node verify-meter.js --scratch-root <path> [--execute]\n' +
      '  --scratch-root <path>  Required: Fresh private scratch root starting with bw-c20-\n' +
      '  --execute              Required to run calibration probes (dry-run if omitted)\n' +
      '  --help, -h             Show help message\n'
    );
    return { ok: true, dryRun: true };
  }

  if (!options.scratchRoot) {
    throw createSafetyError('ARGUMENT_MISSING', '--scratch-root is required');
  }

  if (!options.execute) {
    process.stdout.write(
      `[DRY-RUN] verify-meter: Planned probe calibration at ${options.scratchRoot}\n` +
      `  - Target modes: classic (-e inject=io_uring_setup:error=ENOSYS) and default\n` +
      `  - Requires: --execute flag to run instrumented strace probes\n`
    );
    return { ok: true, dryRun: true, scratchRoot: options.scratchRoot };
  }

  // 1. Allocate fresh scratch root (mode 0700 caller-owned)
  const root = assertFreshScratchRoot(options.scratchRoot);

  const classicDir = path.join(root, 'classic-probe');
  const defaultDir = path.join(root, 'default-probe');
  fs.mkdirSync(classicDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(defaultDir, { mode: 0o700, recursive: true });

  // 2. Calibrate classic mode probe (MUST be COMPLETE with 42 read bytes and no active ring)
  const classicRes = await calibrateStraceProbe(classicDir, { traceMode: 'classic' });
  if (!classicRes.ok || classicRes.status !== 'COMPLETE' || classicRes.measuredReads !== 42) {
    throw createSafetyError(
      'CLASSIC_PROBE_FAILED',
      `Classic probe calibration failed: status=${classicRes.status}, reads=${classicRes.measuredReads}`
    );
  }
  if (classicRes.parsed?.io_uring_detected) {
    throw createSafetyError(
      'CLASSIC_PROBE_RING_UNEXPECTED',
      'Classic probe unexpectedly detected an active io_uring ring despite injection'
    );
  }

  // 3. Calibrate default mode probe (reports actual ring observation without assumption)
  const defaultRes = await calibrateStraceProbe(defaultDir, { traceMode: 'default' });

  // If an active ring occurred in default mode, fail closed if not marked INCOMPLETE with null bytes
  if (defaultRes.parsed?.io_uring_detected) {
    if (defaultRes.status !== 'INCOMPLETE' || defaultRes.parsed.source_reads_bytes !== null) {
      throw createSafetyError(
        'DEFAULT_PROBE_GUARD_VIOLATION',
        'Default probe detected io_uring ring but failed to mark status INCOMPLETE with null source read bytes'
      );
    }
  }

  // 4. Assemble report
  const report = {
    verifiedAtUtc: new Date().toISOString(),
    scratchRoot: root,
    classic: {
      ok: classicRes.ok,
      status: classicRes.status,
      measuredReads: classicRes.measuredReads,
      io_uring_detected: Boolean(classicRes.parsed?.io_uring_detected),
      io_uring_attempts: classicRes.parsed?.io_uring_attempts || 0,
      io_uring_failed_attempts: classicRes.parsed?.io_uring_failed_attempts || 0,
      representativeness: classicRes.representativeness,
      traceFile: classicRes.traceFile ? path.relative(root, classicRes.traceFile) : null
    },
    default: {
      ok: defaultRes.ok,
      status: defaultRes.status,
      measuredReads: defaultRes.measuredReads || null,
      io_uring_detected: Boolean(defaultRes.parsed?.io_uring_detected),
      io_uring_attempts: defaultRes.parsed?.io_uring_attempts || 0,
      io_uring_failed_attempts: defaultRes.parsed?.io_uring_failed_attempts || 0,
      representativeness: defaultRes.representativeness,
      traceFile: defaultRes.traceFile ? path.relative(root, defaultRes.traceFile) : null
    },
    summary: {
      classicValid: true,
      defaultRingActive: Boolean(defaultRes.parsed?.io_uring_detected),
      defaultStatus: defaultRes.status,
      representativenessNote: 'CONTROLLED_CLASSIC_IO: not default Node/runtime performance'
    }
  };

  const reportPath = path.join(root, 'verification-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });

  process.stdout.write(
    `[PROBE VERIFIED] verify-meter complete:\n` +
    `  Classic: ok=${report.classic.ok} status=${report.classic.status} reads=${report.classic.measuredReads} io_uring_detected=${report.classic.io_uring_detected}\n` +
    `  Default: ok=${report.default.ok} status=${report.default.status} reads=${report.default.measuredReads} io_uring_detected=${report.default.io_uring_detected}\n` +
    `  Report: ${reportPath} (mode 0600)\n`
  );

  return { ok: true, reportPath, report };
}

if (require.main === module) {
  try {
    const options = parseArgs();
    runVerifyMeter(options).catch(err => {
      process.stderr.write(`[VERIFY_METER_ERROR] ${err.code || 'ERROR'}: ${err.message}\n`);
      process.exit(1);
    });
  } catch (err) {
    process.stderr.write(`[VERIFY_METER_ERROR] ${err.code || 'ERROR'}: ${err.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  parseArgs,
  runVerifyMeter
};

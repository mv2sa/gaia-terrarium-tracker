'use strict';

const { parseCliArgs, createSafetyError } = require('../bw-c20-synthetic-evaluation/safety');

function printUsage() {
  console.log(`
Gaia Terrarium Tracker - Blue Whale BW-C20 Source Proof Integration Lane
-------------------------------------------------------------------------
Usage:
  node tools/blue-whale/bw-c20-source-proof/run.js [options]

Required for execution:
  --tools-dir <path>       Directory containing verified restic and borg binaries
  --scratch-root <path>    Fresh, uncreated exclusive scratch directory (mode 0700)
  --execute                Acknowledge and trigger source proof execution

Optional:
  --engines <restic,borg>  Comma-separated list of engines to test (default: restic,borg)
  --scales <128,512,2048>  Comma-separated event scale counts (default: 128)
  --trace-mode <default|classic> Strace measurement mode (default: default)
  --timeout-ms <ms>        Child process execution timeout in ms (default: 60000)
  --help, -h               Show this help message and exit

Safety & Invariants:
  - Default dry-run: Without --execute, no files are written and no engines executed.
  - Scratch isolation: Root must NOT exist prior to launch; allocated mode 0700 outside checkout.
  - Synthetic only: Strictly zero live production paths, secrets, credentials, or hardware ops.
  - Report output: Saved to <scratch-root>/report.json with permissions 0600.
`);
}

function parseRunArgs(argv = process.argv.slice(2)) {
  let traceMode = 'default';
  let traceModeCount = 0;
  const filteredArgv = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--trace-mode') {
      traceModeCount++;
      if (traceModeCount > 1) {
        throw createSafetyError('SAFETY_ARG_INVALID', 'Duplicate --trace-mode specified');
      }
      i++;
      if (i >= argv.length || argv[i].startsWith('--')) {
        throw createSafetyError('SAFETY_ARG_MISSING', '--trace-mode requires a mode (default or classic)');
      }
      const val = argv[i].trim().toLowerCase();
      if (val !== 'default' && val !== 'classic') {
        throw createSafetyError('SAFETY_ARG_INVALID', `Invalid --trace-mode: "${argv[i]}". Must be default or classic`);
      }
      traceMode = val;
    } else if (arg.startsWith('--trace-mode=')) {
      traceModeCount++;
      if (traceModeCount > 1) {
        throw createSafetyError('SAFETY_ARG_INVALID', 'Duplicate --trace-mode specified');
      }
      const val = arg.slice('--trace-mode='.length).trim().toLowerCase();
      if (val !== 'default' && val !== 'classic') {
        throw createSafetyError('SAFETY_ARG_INVALID', `Invalid --trace-mode: "${val}". Must be default or classic`);
      }
      traceMode = val;
    } else {
      filteredArgv.push(arg);
    }
  }

  const options = parseCliArgs(filteredArgv);
  options.traceMode = traceMode;
  return options;
}

async function main() {
  let options;
  try {
    options = parseRunArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Argument error: ${err.message}`);
    process.exit(1);
    return;
  }

  if (options.help || !options.execute) {
    printUsage();
    if (!options.help) {
      console.log('DRY RUN: No execution performed. Pass --execute to run the source proof evaluation.');
      console.log('Parsed plan:');
      console.log(`  Tools dir:    ${options.toolsDir || '(unspecified)'}`);
      console.log(`  Scratch root: ${options.scratchRoot || '(unspecified)'}`);
      console.log(`  Engines:      ${options.engines.join(', ')}`);
      console.log(`  Scales:       ${options.scales.join(', ')}`);
      console.log(`  Trace mode:   ${options.traceMode}`);
    }
    process.exit(0);
    return;
  }

  if (!options.toolsDir) {
    console.error('Execution error: --tools-dir is required when --execute is passed.');
    process.exit(1);
    return;
  }

  if (!options.scratchRoot) {
    console.error('Execution error: --scratch-root is required when --execute is passed.');
    process.exit(1);
    return;
  }

  try {
    console.log(`Starting BW-C20 source proof integration harness...`);
    console.log(`Tools directory: ${options.toolsDir}`);
    console.log(`Scratch root:    ${options.scratchRoot}`);
    console.log(`Engines:         ${options.engines.join(', ')}`);
    console.log(`Scales:          ${options.scales.join(', ')}`);
    console.log(`Trace mode:      ${options.traceMode}`);

    const { runEvaluation } = require('./runner');
    const result = await runEvaluation(options);
    console.log(`\nExecution complete! Report written to: ${result.reportPath}`);
    console.log(`Overall status: ${result.report.overall_status}`);
    process.exit(result.report.overall_status === 'PASS' ? 0 : 1);
  } catch (err) {
    const safeCode = (err && typeof err.code === 'string' && /^[A-Z0-9_]+$/.test(err.code))
      ? err.code
      : 'EVALUATION_FAILED';
    console.error(`Evaluation failed with code: ${safeCode}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseRunArgs,
  main,
  printUsage
};

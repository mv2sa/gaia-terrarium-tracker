'use strict';

const { parseCliArgs } = require('./safety');

function printUsage() {
  console.log(`
Gaia Terrarium Tracker - Blue Whale BW-C20 Synthetic Feasibility Evaluation
---------------------------------------------------------------------------
Usage:
  node tools/blue-whale/bw-c20-synthetic-evaluation/run.js [options]

Required for execution:
  --tools-dir <path>       Directory containing verified restic and borg binaries
  --scratch-root <path>    Fresh, uncreated exclusive scratch directory (mode 0700)
  --execute                Acknowledge and trigger synthetic benchmark execution

Optional:
  --engines <restic,borg>  Comma-separated list of engines to test (default: restic,borg)
  --scales <128,512,2048>  Comma-separated event scale counts (default: 128)
  --timeout-ms <ms>        Child process execution timeout in ms (default: 60000)
  --help, -h               Show this help message and exit

Safety & Invariants:
  - Default dry-run: Without --execute, no files are written and no engines executed.
  - Scratch isolation: Root must NOT exist prior to launch; allocated mode 0700 outside checkout.
  - Synthetic only: Strictly zero live production paths, secrets, credentials, or hardware ops.
  - No archive flags: SENSOR_AUTHORITY_ARCHIVE_ENABLED remains default-off.
  - Report output: Saved to <scratch-root>/report.json with permissions 0600.
`);
}

async function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Argument error: ${err.message}`);
    process.exit(1);
    return;
  }

  if (options.help || !options.execute) {
    printUsage();
    if (!options.help) {
      console.log('DRY RUN: No execution performed. Pass --execute to run the synthetic evaluation.');
      console.log('Parsed plan:');
      console.log(`  Tools dir:    ${options.toolsDir || '(unspecified)'}`);
      console.log(`  Scratch root: ${options.scratchRoot || '(unspecified)'}`);
      console.log(`  Engines:      ${options.engines.join(', ')}`);
      console.log(`  Scales:       ${options.scales.join(', ')}`);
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
    console.log(`Starting BW-C20 synthetic evaluation harness...`);
    console.log(`Tools directory: ${options.toolsDir}`);
    console.log(`Scratch root:    ${options.scratchRoot}`);
    console.log(`Engines:         ${options.engines.join(', ')}`);
    console.log(`Scales:          ${options.scales.join(', ')}`);

    const { runEvaluation } = require('./runner');
    const result = await runEvaluation(options);
    console.log(`\nEvaluation complete! Report written to: ${result.reportPath}`);
    console.log(`Overall status: ${result.report.overall_status}`);
    process.exit(result.report.overall_status === 'PASS' ? 0 : 1);
  } catch (err) {
    console.error(`\nEvaluation FAILED with error: ${err.message}`);
    if (err.stack) console.error(err.stack);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  main,
  printUsage
};

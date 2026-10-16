'use strict';

const fs = require('fs');
const path = require('path');
const { runAllIntegrationProof } = require('./runner');
const { qualifiesResearchScope } = require('./qualification');
const { isBwrapAvailable } = require('./restore-child');
const { verifyBinary, RESTIC_SHA256, BORG_SHA256 } = require('../bw-c20-synthetic-evaluation/engines');

const MAX_DECLARED_SCALE = 2048;
const MAX_RESEARCH_CUTS = 2;
const ALLOWED_ENGINES = new Set(['restic', 'borg']);
const ALLOWED_TRACE_MODES = new Set(['classic', 'default']);

function validateScratchRootPath(scratchPath) {
  if (!scratchPath || typeof scratchPath !== 'string') {
    throw new Error('--scratch-root must be a non-empty string');
  }

  if (!path.isAbsolute(scratchPath)) {
    throw new Error(`--scratch-root must be an absolute path: ${scratchPath}`);
  }

  const resolved = path.resolve(scratchPath);
  const cwd = path.resolve(process.cwd());

  // Must be outside cwd and workspace root
  if (resolved === cwd || resolved.startsWith(cwd + path.sep)) {
    throw new Error(`--scratch-root must be outside current working directory: ${resolved}`);
  }
  if (cwd === resolved || cwd.startsWith(resolved + path.sep)) {
    throw new Error(`--scratch-root cannot contain current working directory: ${resolved}`);
  }

  // Check parent directory
  const parent = path.dirname(resolved);
  if (!fs.existsSync(parent)) {
    throw new Error(`Parent directory of --scratch-root does not exist: ${parent}`);
  }

  // Reject symlinks and foreign owners in ancestors
  let curr = parent;
  while (curr !== path.dirname(curr)) {
    if (fs.existsSync(curr)) {
      const st = fs.lstatSync(curr);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink ancestor forbidden in --scratch-root path: ${curr}`);
      }
      if (process.getuid && st.uid !== 0 && st.uid !== process.getuid()) {
        throw new Error(`Research path ancestry has an unrelated owner: ${curr} (uid ${st.uid})`);
      }
    }
    curr = path.dirname(curr);
  }

  // Reject ANY existing scratch root (even empty): exclusive fresh allocation required
  if (fs.existsSync(resolved)) {
    throw new Error(`Scratch root already exists: ${resolved}. Exclusive fresh allocation required; existing root adoption is forbidden.`);
  }

  return resolved;
}

module.exports.validateScratchRootPath = validateScratchRootPath;

function parseCliArgs(argv) {
  const flagsSeen = new Set();
  const options = {
    execute: false,
    toolsDir: null,
    engines: null,
    scales: null,
    cuts: 2,
    traceMode: 'classic',
    scratchRoot: null,
    simulated: false,
    qualification: false,
    componentComparison: false
  };

  const allowedFlags = new Set([
    '--qualification',
    '--component-comparison',
    '--execute',
    '--tools-dir',
    '--engines',
    '--scales',
    '--cuts',
    '--trace-mode',
    '--scratch-root',
    '--simulated',
    '--help',
    '-h'
  ]);

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (!allowedFlags.has(arg)) {
      console.error(`Unknown argument rejected (fail-closed): ${arg}`);
      process.exit(1);
    }

    if (flagsSeen.has(arg)) {
      console.error(`Duplicate flag rejected: ${arg}`);
      process.exit(1);
    }
    flagsSeen.add(arg);

    if (arg === '--qualification') {
      options.qualification = true;
    } else if (arg === '--component-comparison') {
      options.componentComparison = true;
    } else if (arg === '--execute') {
      options.execute = true;
    } else if (arg === '--simulated') {
      options.simulated = true;
    } else if (arg === '--tools-dir') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        console.error('--tools-dir requires a directory path value');
        process.exit(1);
      }
      options.toolsDir = argv[++i];
    } else if (arg === '--scratch-root') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        console.error('--scratch-root requires a directory path value');
        process.exit(1);
      }
      options.scratchRoot = argv[++i];
    } else if (arg === '--engines') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        console.error('--engines requires a comma-separated list');
        process.exit(1);
      }
      const rawEngines = argv[++i].split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (!rawEngines.length || new Set(rawEngines).size !== rawEngines.length) throw new Error('Engine scope must be nonempty and unique');
      for (const e of rawEngines) {
        if (!ALLOWED_ENGINES.has(e)) {
          console.error(`Unsupported engine rejected: ${e}. Allowed: ${[...ALLOWED_ENGINES].join(', ')}`);
          process.exit(1);
        }
      }
      options.engines = rawEngines;
    } else if (arg === '--scales') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        console.error('--scales requires a comma-separated list');
        process.exit(1);
      }
      const rawScales = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
      if (!rawScales.length || new Set(rawScales).size !== rawScales.length) throw new Error('Scale scope must be nonempty and unique');
      const parsedScales = [];
      for (const s of rawScales) {
        const val = parseInt(s, 10);
        if (!Number.isFinite(val) || val <= 0 || val > MAX_DECLARED_SCALE) {
          console.error(`Scale out of bounds (1..${MAX_DECLARED_SCALE}): ${s}`);
          process.exit(1);
        }
        parsedScales.push(val);
      }
      options.scales = parsedScales;
    } else if (arg === '--cuts') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        console.error('--cuts requires an integer value');
        process.exit(1);
      }
      const cutsVal = parseInt(argv[++i], 10);
      if (!Number.isFinite(cutsVal) || cutsVal <= 0 || cutsVal > MAX_RESEARCH_CUTS) {
        console.error(`Cuts out of bounds (1..${MAX_RESEARCH_CUTS}): ${cutsVal}`);
        process.exit(1);
      }
      options.cuts = cutsVal;
    } else if (arg === '--trace-mode') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        console.error('--trace-mode requires a mode name');
        process.exit(1);
      }
      const mode = argv[++i].trim();
      if (!ALLOWED_TRACE_MODES.has(mode)) {
        console.error(`Invalid trace mode: ${mode}. Allowed: ${[...ALLOWED_TRACE_MODES].join(', ')}`);
        process.exit(1);
      }
      options.traceMode = mode;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node run.js [options]');
      console.log('Options:');
      console.log('  --execute                  Execute live integration proof (default is dry-run)');
      console.log('  --scratch-root <path>      Fresh owned private root directory (mode 0700)');
      console.log('  --tools-dir <path>         Directory of verified restic/borg binaries');
      console.log('  --engines <list>           Comma-separated engines (restic,borg)');
      console.log('  --scales <list>            Comma-separated scales (max 2048)');
      console.log('  --cuts <num>               Successive cuts count (max 2)');
      console.log('  --trace-mode <mode>        Tracing mode (classic|default)');
      console.log('  --component-comparison     Run component comparison pipeline');
      console.log('  --simulated                Run with simulated transport (explicit unit test seam)');
      process.exit(0);
    }
  }

  if (options.componentComparison) {
    if (options.qualification || options.simulated) {
      console.error('Cannot combine --component-comparison with --qualification or --simulated (fail-closed)');
      process.exit(1);
    }
    if (options.cuts !== 2) {
      console.error(`--cuts must be 2 for --component-comparison, got ${options.cuts}`);
      process.exit(1);
    }
    if (!options.engines) {
      options.engines = ['restic'];
    }
    for (const e of options.engines) {
      if (!ALLOWED_ENGINES.has(e)) {
        console.error(`Unsupported engine rejected: ${e}. Allowed: ${[...ALLOWED_ENGINES].join(', ')}`);
        process.exit(1);
      }
    }
    if (options.engines.length !== 1 || !['restic', 'borg'].includes(options.engines[0])) {
      console.error(`Snapshot-first Strategy B requires exactly one candidate engine (['restic'] or ['borg']), got [${options.engines.join(', ')}]`);
      process.exit(1);
    }
    if (!options.scales) {
      options.scales = [128];
    }
    if (options.scales.length > 1) {
      console.error(`Multiple scales rejected for snapshot-first component comparison (fail-closed): got ${options.scales.length} scales`);
      process.exit(1);
    }
  } else {
    if (!options.engines) options.engines = ['restic', 'borg'];
    if (!options.scales) options.scales = [128, 512, 2048];
  }

  return options;
}

async function main() {
  const opts = parseCliArgs(process.argv);

  if (opts.componentComparison) {
    if (!opts.execute) {
      console.log(JSON.stringify({
        mode: 'dry-run',
        status: 'PLAN_VERIFIED',
        componentComparison: true,
        strategy: 'B',
        scope: 'BW-C20-SNAPSHOT-FIRST-B-COMPARISON',
        plan: {
          cuts: 2,
          idleCut: true,
          engines: opts.engines,
          scales: opts.scales
        },
        nativeBlocked: true,
        fullPointAdmission: false,
        metrics: {
          defaultRuntimeIo: 'NOT_MEASURED',
          physicalSourceIo: 'EXCLUDED',
          sourcePhysicalIo: 'EXCLUDED',
          namespaceChildCPURSS: 'NOT_MEASURED',
          wholeWorkflow: 'INCOMPLETE'
        },
        configuration: {
          scratchRoot: opts.scratchRoot || '<unspecified>',
          toolsDir: opts.toolsDir || '<unspecified>',
          engines: opts.engines,
          scales: opts.scales,
          cuts: opts.cuts,
          traceMode: opts.traceMode
        },
        message: 'Dry-run completed successfully. Pass --execute with fresh --scratch-root and verified --tools-dir to run.'
      }, null, 2));
      process.exit(0);
    }

    if (!opts.scratchRoot) {
      console.error('Error: --scratch-root <fresh-owned-private-root> is required when --execute is passed');
      process.exit(1);
    }

    let scratchRoot;
    try {
      scratchRoot = validateScratchRootPath(opts.scratchRoot);
    } catch (err) {
      console.error(`Scratch root preflight failed: ${err.message}`);
      process.exit(1);
    }

    if (!opts.toolsDir) {
      console.error('Error: --tools-dir <path> is required for component comparison');
      process.exit(1);
    }
    const toolsDir = path.resolve(opts.toolsDir);
    if (!fs.existsSync(toolsDir)) {
      console.error(`Error: --tools-dir does not exist: ${toolsDir}`);
      process.exit(1);
    }
    try {
      if (opts.engines.includes('restic')) verifyBinary(path.join(toolsDir, 'restic'), RESTIC_SHA256);
      if (opts.engines.includes('borg')) verifyBinary(path.join(toolsDir, 'borg'), BORG_SHA256);
    } catch (err) {
      console.error(`Engine binary preflight verification failed: ${err.message}`);
      process.exit(1);
    }
    if (!isBwrapAvailable()) {
      console.error('Error: bubblewrap (bwrap) is required for native source-inaccessible child isolation.');
      process.exit(1);
    }

    try {
      const { runComponentComparison } = require('./pilot-comparison-runner');
      const compResult = await runComponentComparison({
        scales: opts.scales,
        cuts: opts.cuts,
        engines: opts.engines,
        toolsDir: opts.toolsDir,
        scratchRoot,
        traceMode: opts.traceMode,
        simulated: false
      });

      console.log(JSON.stringify(compResult, null, 2));
      process.exit(compResult && compResult.fixtureVerified ? 0 : 1);
    } catch (err) {
      console.error('Component comparison execution failed:', err);
      process.exit(1);
    }
  }

  if (opts.qualification) {
    try {
      const { runQualificationEntry } = require('./qualification-entry');
      await runQualificationEntry(opts);
      process.exit(0);
    } catch (err) {
      console.error(err.message || err);
      process.exit(1);
    }
  }

  // Dry-run mode: strictly default, outputs plan without creating directories or mutating files
  if (!opts.execute) {
    console.log(JSON.stringify({
      mode: 'dry-run',
      status: 'PLAN_VERIFIED',
      configuration: {
        scratchRoot: opts.scratchRoot || '<unspecified>',
        toolsDir: opts.toolsDir || '<unspecified>',
        engines: opts.engines,
        scales: opts.scales,
        cuts: opts.cuts,
        traceMode: opts.traceMode,
        simulated: opts.simulated
      },
      message: 'Dry-run completed successfully. Pass --execute with fresh --scratch-root to run.'
    }, null, 2));
    process.exit(0);
  }

  if (!opts.scratchRoot) {
    console.error('Error: --scratch-root <fresh-owned-private-root> is required when --execute is passed');
    process.exit(1);
  }

  let scratchRoot;
  try {
    scratchRoot = validateScratchRootPath(opts.scratchRoot);
  } catch (err) {
    console.error(`Scratch root preflight failed: ${err.message}`);
    process.exit(1);
  }

  // Preflight binary verification for native mode
  if (!opts.simulated) {
    if (!opts.toolsDir) {
      console.error('Error: --tools-dir <path> is required for native proof. Implicit simulation is forbidden.');
      process.exit(1);
    }
    const toolsDir = path.resolve(opts.toolsDir);
    if (!fs.existsSync(toolsDir)) {
      console.error(`Error: --tools-dir does not exist: ${toolsDir}`);
      process.exit(1);
    }
    try {
      if (opts.engines.includes('restic')) {
        verifyBinary(path.join(toolsDir, 'restic'), RESTIC_SHA256);
      }
      if (opts.engines.includes('borg')) {
        verifyBinary(path.join(toolsDir, 'borg'), BORG_SHA256);
      }
    } catch (err) {
      console.error(`Engine binary preflight verification failed: ${err.message}`);
      process.exit(1);
    }

    if (!isBwrapAvailable()) {
      console.error('Error: bubblewrap (bwrap) is required for native source-inaccessible child isolation.');
      process.exit(1);
    }
  }

  // Allocate exclusive fresh scratch directory with permissions 0700

  try {
    const fullResult = await runAllIntegrationProof({
      scales: opts.scales,
      cuts: opts.cuts,
      engines: opts.engines,
      toolsDir: opts.toolsDir,
      scratchRoot,
      traceMode: opts.traceMode,
      simulated: opts.simulated
    });

    // Write full raw report privately to scratchRoot with mode 0600
    const rawReportPath = path.join(scratchRoot, 'research-report.raw.json');
    fs.writeFileSync(rawReportPath, JSON.stringify(fullResult, null, 2) + '\n', { mode: 0o600 });

    // Build sanitized public research receipt for stdout (NEVER emit private paths, keys, or raw traces)
    let totalPublications = 0;
    const sanitizedScaleSummaries = [];

    for (const sr of fullResult.scaleResults) {
      totalPublications += sr.publishedRecords.length;

      let allEnginesMatched = true;
      let allClassAVerified = true;

      for (const cr of sr.cutRestorations) {
        for (const er of Object.values(cr.engineRestorations || {})) {
          if (!er.oracleVerification?.matched) {
            allEnginesMatched = false;
          }
          if (!er.oracleVerification?.classA) {
            allClassAVerified = false;
          }
        }
      }

      sanitizedScaleSummaries.push({
        scale: sr.scale,
        cuts: sr.cuts,
        publicationCount: sr.publishedRecords.length,
        terminalPublicationId: sr.resumedLatest ? sr.resumedLatest.publication_id : null,
        terminalPublicationSha256: sr.resumedLatest ? sr.resumedLatest.sha256 : null,
        enginesVerified: Object.keys(sr.cutRestorations[0]?.engineRestorations || {}),
        childNamespace: opts.simulated ? 'simulated' : 'bwrap',
        childOracleMatched: allEnginesMatched,
        classAVerified: allClassAVerified
      });
    }

    const qualified = qualifiesResearchScope(opts, fullResult);
    const receiptStatus = opts.simulated ? 'SIMULATED_NOT_QUALIFYING' : qualified ? 'VERIFIED_NATIVE' : 'REDUCED_SCOPE_NOT_QUALIFYING';

    const sanitizedReceipt = {
      phase: fullResult.phase,
      receiptStatus,
      qualified,
      timestamp: fullResult.timestamp,
      durationMs: fullResult.durationMs,
      scales: fullResult.scales,
      cuts: fullResult.cuts,
      engines: fullResult.engines,
      totalPublications,
      scaleSummaries: sanitizedScaleSummaries,
      metrics: fullResult.scaleResults[fullResult.scaleResults.length - 1]?.metrics || null,
      rawReportStoredPrivately: true,
      success: opts.simulated ? true : qualified
    };

    console.log(JSON.stringify(sanitizedReceipt, null, 2));
    process.exit(opts.simulated || qualified ? 0 : 1);
  } catch (err) {
    console.error('Integration proof execution failed:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  validateScratchRootPath,
  parseCliArgs,
  main
};

'use strict';

// Argv parsing and cross-stage sequencing for the local-CI orchestrator. The durable A2-03
// contract lives in docs/projects/project-amora-2.md.

const { STAGE_ORDER, ALL_STAGE_COMMANDS } = require('./command-manifest');
const { prepareScratch, cleanVisionBasetemp } = require('./scratch-env');
const { runTier1Checks, runTier2Bootstrap, describeTier1Failure } = require('./preflight');
const { runStage } = require('./stage-runner');
const { ensureFullGate } = require('./full-gate');
const { formatResourceReadiness } = require('./resource-readiness');
const path = require('path');
const {
  getCommitSha,
  buildRunSummary,
  formatHumanSummary,
  writeSummary,
  readLastRun,
  buildFailureSummary,
  formatFailureSummary,
  writeFailureSummary
} = require('./summary');

const COMMANDS_BY_ID = new Map(ALL_STAGE_COMMANDS.map(command => [command.id, command]));

function helpText() {
  return [
    'Local validation (authoritative): npm run ci:all [-- --force --scratch-parent /private/disk]',
    'Publish verified gaia/full-ci after push: node scripts/local-ci.js publish-status --pr <number>',
    `Diagnostic stage: npm run ci:<stage> (${STAGE_ORDER.join(', ')})`,
    'Focused Jest diagnostic: npm test -- tests/<file>.test.js',
    'Bounded flake diagnostic: node scripts/detect-flaky-tests.js --runs=3 --seed=42 <test-files>',
    'Test hygiene diagnostic: node scripts/check-test-hygiene.js <test-files>',
    'Partial stages, focused tests, previews and flake hunts never issue a full-gate receipt.',
    'Provisioning is separate: node scripts/local-ci/toolset-prepare.js --help',
    'See docs/operations/testing.md for prerequisites, evidence limits and owner acceptance.'
  ].join('\n');
}

// Reads a "--flag <value>" space-form value without ever silently treating a missing value as
// "flag not passed" (the previous bug): a missing next token, an empty string, or a token that
// itself looks like another flag (e.g. `--only --keep-going`) are all rejected as "missing value"
// rather than consumed — so a real following flag is left in argv to be parsed normally on the
// next loop iteration instead of being silently swallowed as this flag's value.
function readSpaceFormValue(argv, index, flagName, errors) {
  const next = argv[index + 1];
  if (next === undefined || next === '' || next.startsWith('--')) {
    errors.push(`${flagName} requires a non-empty value.`);
    return { value: null, consumed: false };
  }
  return { value: next, consumed: true };
}

function readEqualsFormValue(arg, prefix, flagName, errors) {
  const value = arg.slice(prefix.length);
  if (!value) {
    errors.push(`${flagName} requires a non-empty value.`);
    return null;
  }
  return value;
}

function parseArgs(argv) {
  const flags = { bootstrap: false, keepGoing: false, only: null, from: null, force: false, scratchParent: null };
  const positional = [];
  const errors = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bootstrap') {
      flags.bootstrap = true;
    } else if (arg === '--force') {
      flags.force = true;
    } else if (arg === '--scratch-parent') {
      const { value, consumed } = readSpaceFormValue(argv, i, '--scratch-parent', errors);
      if (value !== null) flags.scratchParent = value;
      if (consumed) i += 1;
    } else if (arg.startsWith('--scratch-parent=')) {
      flags.scratchParent = readEqualsFormValue(arg, '--scratch-parent=', '--scratch-parent', errors);
    } else if (arg === '--keep-going') {
      flags.keepGoing = true;
    } else if (arg === '--only') {
      const { value, consumed } = readSpaceFormValue(argv, i, '--only', errors);
      if (value !== null) flags.only = value;
      if (consumed) i += 1;
    } else if (arg.startsWith('--only=')) {
      const value = readEqualsFormValue(arg, '--only=', '--only', errors);
      if (value !== null) flags.only = value;
    } else if (arg === '--from') {
      const { value, consumed } = readSpaceFormValue(argv, i, '--from', errors);
      if (value !== null) flags.from = value;
      if (consumed) i += 1;
    } else if (arg.startsWith('--from=')) {
      const value = readEqualsFormValue(arg, '--from=', '--from', errors);
      if (value !== null) flags.from = value;
    } else if (arg.startsWith('--')) {
      errors.push(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (flags.scratchParent && !path.isAbsolute(flags.scratchParent)) errors.push('--scratch-parent must be an absolute directory.');
  return { flags, positional, errors };
}

function isValidStage(stage) {
  return STAGE_ORDER.includes(stage);
}

// Resolves the requested stage set (always canonically ordered/deduped) from parsed args. Returns
// { stages, errors } — never throws, so `main` can report a clean, actionable message instead of
// a stack trace for a typo'd stage name.
function resolveRequestedStages({ flags, positional }) {
  if (flags.only && flags.from) {
    return { stages: [], errors: ['--only and --from cannot be combined.'] };
  }

  if (flags.only) {
    if (!isValidStage(flags.only)) {
      return { stages: [], errors: [`--only: unknown stage "${flags.only}". Valid stages: ${STAGE_ORDER.join(', ')}.`] };
    }
    return { stages: [flags.only], errors: [] };
  }

  if (flags.from) {
    if (!isValidStage(flags.from)) {
      return { stages: [], errors: [`--from: unknown stage "${flags.from}". Valid stages: ${STAGE_ORDER.join(', ')}.`] };
    }
    return { stages: STAGE_ORDER.slice(STAGE_ORDER.indexOf(flags.from)), errors: [] };
  }

  if (positional.length === 0) {
    return { stages: [...STAGE_ORDER], errors: [] };
  }

  const distinctPositional = [...new Set(positional)];

  if (distinctPositional.length === 1 && distinctPositional[0] === 'all') {
    return { stages: [...STAGE_ORDER], errors: [] };
  }

  if (distinctPositional.includes('all')) {
    const others = distinctPositional.filter(stage => stage !== 'all');
    return {
      stages: [],
      errors: [`"all" cannot be combined with specific stage names (${others.join(', ')}). Pass "all" alone, or list only the specific stages you want.`]
    };
  }

  const unknown = distinctPositional.filter(stage => !isValidStage(stage));
  if (unknown.length > 0) {
    return { stages: [], errors: [`Unknown stage(s): ${unknown.join(', ')}. Valid stages: ${STAGE_ORDER.join(', ')} (or "all").`] };
  }

  const requestedSet = new Set(distinctPositional);
  return { stages: STAGE_ORDER.filter(stage => requestedSet.has(stage)), errors: [] };
}

// "Never silently skip a prerequisite": every canonical stage before the LAST requested stage that
// isn't itself in the requested set gets disclosed, along with its last-known status (from the
// previous .local-ci-tmp/last-run.json, if any) — see the A2-03 resume-disclosure contract.
function computeDisclosure(requestedStages, lastRun) {
  if (requestedStages.length === STAGE_ORDER.length) {
    return [];
  }
  const requestedSet = new Set(requestedStages);
  const maxIndex = Math.max(...requestedStages.map(stage => STAGE_ORDER.indexOf(stage)));
  const lastStatusByStage = new Map((lastRun ? lastRun.stages : []).map(stage => [stage.name, stage.status]));
  return STAGE_ORDER.filter((stage, index) => index < maxIndex && !requestedSet.has(stage)).map(stage => ({
    stage,
    lastKnownStatus: lastStatusByStage.get(stage) || 'unknown',
    lastKnownCommit: lastRun?.commitSha || 'unknown'
  }));
}

function formatDisclosureBanner(disclosure, requestedStages) {
  if (disclosure.length === 0) {
    return null;
  }
  const omittedText = disclosure
    .map(item => `${item.stage} (last known: ${item.lastKnownStatus} @ ${item.lastKnownCommit})`)
    .join(', ');
  return [
    `Resuming with stages: ${requestedStages.join(', ')}.`,
    `Earlier/interleaved stages were NOT re-run in this invocation: ${omittedText}.`,
    'Their last-known result above is from a previous run (or "unknown" if none exists) — it is not being re-verified now.'
  ].join('\n');
}

function attachVisionBasetempCleanup(stage, scratchOpts, cleanVisionBasetempImpl) {
  if (stage !== 'python') {
    return {};
  }
  const cleanup = command => {
    if (command.id === 'test-vision-pytest' || command.label === 'test-vision-pytest') {
      cleanVisionBasetempImpl(scratchOpts);
    }
  };
  return { onCommandStart: cleanup, onCommandEnd: cleanup };
}

function runRequestedStages({
  requestedStages,
  keepGoing,
  baseEnv,
  cwd,
  scratchOpts,
  runStageImpl,
  cleanVisionBasetempImpl
}) {
  const stageResults = [];
  let failFastTriggered = false;

  for (const stage of requestedStages) {
    if (failFastTriggered) {
      stageResults.push({ stage, status: 'skipped-by-fail-fast', commands: [] });
      continue;
    }
    const callbacks = attachVisionBasetempCleanup(stage, scratchOpts, cleanVisionBasetempImpl);
    let result;
    try {
      result = runStageImpl(stage, { baseEnv, cwd, scratchOpts, ...callbacks });
    } catch (err) {
      return {
        stageResults,
        failureMessage: `Stage "${stage}" crashed before returning a result: ${err.message}`
      };
    }
    stageResults.push(result);
    if (result.status === 'fail' && !keepGoing) {
      failFastTriggered = true;
    }
  }

  return { stageResults, failureMessage: null };
}

function prepareScratchForRun({ prepareScratchImpl, scratchOpts, reportFailure }) {
  try {
    prepareScratchImpl({ opts: scratchOpts });
    return true;
  } catch (err) {
    reportFailure('scratch-setup', {
      consoleMessages: [`Unable to prepare local-CI scratch directories: ${err.message}`]
    });
    return false;
  }
}

function dispatchFullGate({ flags, cwd, ensureFullGateImpl, reportFailure, logger, exit }) {
  if (flags.bootstrap || flags.keepGoing) {
    reportFailure('argv', { consoleMessages: ['Full gate receipts require an exact all run; use explicit stages for bootstrap or keep-going diagnostics.'] });
    return;
  }
  let readinessReported = false;
  const reportReadiness = readiness => {
    readinessReported = true;
    const log = readiness?.status === 'conditional' && typeof logger.warn === 'function' ? logger.warn : logger.log;
    log(`local-ci ${formatResourceReadiness(readiness)}`);
  };
  return ensureFullGateImpl({ cwd, onResourceReadiness: reportReadiness, ...(flags.force ? { force: true } : {}),
    ...(flags.scratchParent ? { scratchParent: flags.scratchParent } : {}) }).then(result => {
    if (result?.resourceReadiness && !readinessReported) {
      const log = result.resourceReadiness.status === 'conditional' && typeof logger.warn === 'function' ? logger.warn : logger.log;
      log(`local-ci ${formatResourceReadiness(result.resourceReadiness)}`);
    }
    logger.log(result.success ? `Full gate ${result.reused ? 'receipt reused' : 'passed'}.` : `Full gate failed: ${result.error}`);
    exit(result.success ? 0 : 1);
    return result;
  }).catch(error => {
    logger.error(`Full gate failed: ${error.message}`);
    exit(1);
    return { success: false, reused: false };
  });
}

function resolveInvocation(argv, reportFailure) {
  const { flags, positional, errors: argErrors } = parseArgs(argv);
  if (argErrors.length > 0) {
    reportFailure('argv', { consoleMessages: argErrors });
    return null;
  }
  const { stages: requestedStages, errors: stageErrors } = resolveRequestedStages({ flags, positional });
  if (stageErrors.length > 0) {
    reportFailure('stage-resolution', { consoleMessages: stageErrors });
    return null;
  }
  const fullRequest = !flags.only && !flags.from && (positional.length === 0 || positional.every(stage => stage === 'all'));
  if (!fullRequest && (flags.force || flags.scratchParent)) {
    reportFailure('argv', { consoleMessages: ['--force and --scratch-parent require an exact all run; partial/from runs never publish receipts.'] });
    return null;
  }
  return { flags, requestedStages, fullRequest };
}

function createFailureReporter({
  logger,
  exit,
  getCommitShaImpl,
  cwd,
  nowIso,
  argv,
  scratchOpts,
  writeFailureSummaryImpl
}) {
  // Every early-exit path (bad args, an unresolved stage name, or a preflight/bootstrap problem)
  // still leaves ACTIONABLE evidence behind, not just a console line that vanishes when the
  // terminal scrolls: consoleMessages are the (usually short) human-facing summary, while
  // persistedMessages — which defaults to the same list — can carry more complete detail for the
  // durable last-failure.json record (see scratch-env.js's lastFailurePath() for why this is a
  // separate file from last-run.json).
  return function reportFailure(phase, { consoleMessages, persistedMessages = consoleMessages }) {
    consoleMessages.forEach(message => logger.error(`local-ci: ${message}`));
    const failureSummary = buildFailureSummary({
      commitSha: getCommitShaImpl({ cwd }),
      invokedAt: nowIso(),
      args: argv,
      phase,
      messages: persistedMessages
    });
    try {
      writeFailureSummaryImpl(failureSummary, { opts: scratchOpts });
    } catch (err) {
      logger.error(`local-ci: unable to persist failure evidence: ${err.message}`);
    }
    logger.log(formatFailureSummary(failureSummary));
    exit(1);
  };
}

function logTier1Findings(findings, logger) {
  for (const item of findings) {
    (item.level === 'error' ? logger.error : logger.warn)(`local-ci preflight [${item.level}] (${item.stage}): ${item.message}`);
  }
}

// Full persisted detail for a preflight failure: every individual error message plus the
// human-facing summary sentence, so last-failure.json is a complete record even for someone who
// never saw the live console output.
function persistedPreflightMessages(findings, summaryMessage) {
  return [...findings.filter(item => item.level === 'error').map(item => item.message), summaryMessage];
}

function executePreflightAndBootstrap({
  flags,
  requestedStages,
  tier1,
  runTier1ChecksImpl,
  runTier2BootstrapImpl,
  baseEnv,
  cwd,
  scratchOpts,
  logger,
  reportFailure
}) {
  const resourceFailures = tier1.findings.filter(item => item.level === 'error' && item.stage === 'resources');
  if (resourceFailures.length > 0) {
    const messages = resourceFailures.map(item => item.message);
    reportFailure('resource-admission', {
      consoleMessages: ['Resource admission failed; bootstrap installers and expensive stages were not started.'],
      persistedMessages: [...messages, 'Resource admission failed before bootstrap or stage execution.']
    });
    return false;
  }
  if (flags.bootstrap) {
    const tier2 = runTier2BootstrapImpl(requestedStages, { baseEnv, cwd, scratchOpts });
    if (!tier2.ok) {
      const failedCommands = tier2.results.filter(result => result.status !== 'pass');
      const failedText = failedCommands
        .map(result => `${result.id} (${result.status}${result.exitCode !== undefined ? `, exit ${result.exitCode}` : ''})`)
        .join(', ');
      reportFailure('bootstrap', {
        consoleMessages: [`--bootstrap install failed: ${failedText}. See the command output above. Cannot proceed.`]
      });
      return false;
    }

    // --bootstrap must never bypass an unresolved tier-1 error: it only installs what it is able
    // to (npm ci / Playwright browsers, preflight.js module docstring) — a tier-1 finding that
    // requires manual installation (e.g. an external lint tool) is NOT guaranteed resolved just
    // because bootstrap's own commands all succeeded. Preflight is therefore always re-evaluated
    // from scratch after a successful bootstrap and gates proceeding to stages exactly like the
    // no-bootstrap path below.
    const tier1AfterBootstrap = runTier1ChecksImpl(requestedStages, {});
    logTier1Findings(tier1AfterBootstrap.findings, logger);
    if (!tier1AfterBootstrap.ok) {
      const summaryMessage = describeTier1Failure(tier1AfterBootstrap.findings);
      reportFailure('preflight-after-bootstrap', {
        consoleMessages: [summaryMessage],
        persistedMessages: persistedPreflightMessages(tier1AfterBootstrap.findings, summaryMessage)
      });
      return false;
    }
  } else if (!tier1.ok) {
    const summaryMessage = describeTier1Failure(tier1.findings);
    reportFailure('preflight', {
      consoleMessages: [summaryMessage],
      persistedMessages: persistedPreflightMessages(tier1.findings, summaryMessage)
    });
    return false;
  }
  return true;
}

function logResumeDisclosure({ requestedStages, readLastRunImpl, scratchOpts, logger }) {
  const lastRun = readLastRunImpl({ opts: scratchOpts });
  const disclosure = computeDisclosure(requestedStages, lastRun);
  const banner = formatDisclosureBanner(disclosure, requestedStages);
  if (banner) {
    logger.log(banner);
  }
}

function executeStagePipeline({
  flags,
  requestedStages,
  baseEnv,
  cwd,
  scratchOpts,
  runStageImpl,
  cleanVisionBasetempImpl,
  reportFailure
}) {
  const { stageResults, failureMessage } = runRequestedStages({
    requestedStages,
    keepGoing: flags.keepGoing,
    baseEnv,
    cwd,
    scratchOpts,
    runStageImpl,
    cleanVisionBasetempImpl
  });
  if (failureMessage) {
    reportFailure('stage-execution', { consoleMessages: [failureMessage] });
    return null;
  }
  return stageResults;
}

function finalizeRunSummary({
  stageResults,
  getCommitShaImpl,
  cwd,
  nowIso,
  argv,
  scratchOpts,
  writeSummaryImpl,
  logger,
  exit
}) {
  const runSummary = buildRunSummary({
    commitSha: getCommitShaImpl({ cwd }),
    invokedAt: nowIso(),
    args: argv,
    stageResults,
    commandsById: COMMANDS_BY_ID
  });
  writeSummaryImpl(runSummary, { opts: scratchOpts });
  logger.log(formatHumanSummary(runSummary));

  const overallFailed = stageResults.some(result => result.status === 'fail');
  exit(overallFailed ? 1 : 0);
}

function main({
  argv = process.argv.slice(2),
  logger = console,
  exit = code => { process.exitCode = code; },
  cwd = process.cwd(),
  baseEnv = process.env,
  scratchOpts = {},
  runTier1ChecksImpl = runTier1Checks,
  runTier2BootstrapImpl = runTier2Bootstrap,
  runStageImpl = runStage,
  getCommitShaImpl = getCommitSha,
  cleanVisionBasetempImpl = cleanVisionBasetemp,
  prepareScratchImpl = prepareScratch,
  writeSummaryImpl = writeSummary,
  writeFailureSummaryImpl = writeFailureSummary,
  readLastRunImpl = readLastRun,
  nowIso = () => new Date().toISOString()
  ,ensureFullGateImpl = ensureFullGate,
  acquireHeavyRunLeaseImpl = null
} = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    logger.log(helpText());
    exit(0);
    return;
  }
  if (argv[0] === 'publish-status') {
    return require('./publish-ci-status').publishCommand({ argv, cwd, logger, exit });
  }
  const reportFailure = createFailureReporter({
    logger,
    exit,
    getCommitShaImpl,
    cwd,
    nowIso,
    argv,
    scratchOpts,
    writeFailureSummaryImpl
  });

  const invocation = resolveInvocation(argv, reportFailure);
  if (!invocation) {
    return;
  }
  const { flags, requestedStages, fullRequest } = invocation;
  if (fullRequest) {
    return dispatchFullGate({ flags, cwd, ensureFullGateImpl, reportFailure, logger, exit });
  }

  const heavyRequested = requestedStages.some(stage => ['node', 'frontend', 'python', 'browser', 'visual'].includes(stage));
  let releaseHeavyRun;
  if (heavyRequested && acquireHeavyRunLeaseImpl) {
    try { releaseHeavyRun = acquireHeavyRunLeaseImpl(); }
    catch (_) {
      reportFailure('resource-admission', {
        consoleMessages: ['Resource admission refused an active or unknown local-CI heavy run; no stage started.']
      });
      return;
    }
  }
  try {
    logResumeDisclosure({ requestedStages, readLastRunImpl, scratchOpts, logger });

    if (!prepareScratchForRun({ prepareScratchImpl, scratchOpts, reportFailure })) return;

    const tier1 = runTier1ChecksImpl(requestedStages, {});
    logTier1Findings(tier1.findings, logger);

    if (!executePreflightAndBootstrap({
      flags,
      requestedStages,
      tier1,
      runTier1ChecksImpl,
      runTier2BootstrapImpl,
      baseEnv,
      cwd,
      scratchOpts,
      logger,
      reportFailure
    })) return;

    const stageResults = executeStagePipeline({
      flags,
      requestedStages,
      baseEnv,
      cwd,
      scratchOpts,
      runStageImpl,
      cleanVisionBasetempImpl,
      reportFailure
    });
    if (!stageResults) return;

    finalizeRunSummary({
      stageResults,
      getCommitShaImpl,
      cwd,
      nowIso,
      argv,
      scratchOpts,
      writeSummaryImpl,
      logger,
      exit
    });
  } finally {
    if (releaseHeavyRun) {
      try { releaseHeavyRun(); }
      catch (_) {
        logger.error('local-ci: heavy-run cleanup is unconfirmed; the owned lease was retained.');
        exit(1);
      }
    }
  }
}

module.exports = {
  helpText,
  parseArgs,
  resolveRequestedStages,
  computeDisclosure,
  formatDisclosureBanner,
  runRequestedStages,
  prepareScratchForRun,
  main
};

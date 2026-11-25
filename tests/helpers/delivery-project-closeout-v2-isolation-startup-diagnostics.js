'use strict';

const MARKER = '@@CLOSEOUT_STARTUP:v1:';
const STAGES = new Set(['admission', 'bridge', 'connect', 'activate', 'client-run']);
const CATEGORIES = new Set(['filesystem-enoent', 'filesystem-eacces', 'filesystem-enospc',
  'module-not-found', 'assertion', 'unknown']);
const SCENARIOS = new Set(['public-cli-hook', 'owned-snapshot-mask', 'closeout-reconnect']);

function emitStartupFailure(scenarioId, stage, error, write = value => process.stderr.write(value)) {
  if (!STAGES.has(stage) || !SCENARIOS.has(scenarioId)) return;
  let category = 'unknown';
  try {
    const codes = { ENOENT: 'filesystem-enoent', EACCES: 'filesystem-eacces',
      ENOSPC: 'filesystem-enospc', MODULE_NOT_FOUND: 'module-not-found' };
    const code = error?.code;
    if (typeof code === 'string' && Object.hasOwn(codes, code)) category = codes[code];
    else if (['AssertionError', 'JestAssertionError', 'MatcherError'].includes(error?.name)) category = 'assertion';
  } catch (_) { /* Untrusted errors never affect the original failure. */ }
  try { write(`${MARKER}${process.pid}:${scenarioId}:${stage}:${category}\n`); }
  catch (_) { /* Diagnostic only. */ }
}

function hasScenarioProgress(state) {
  return state.startupProgressConflict || state.masks?.length || state.bodyFailure || state.bodyComplete ||
    state.scenarioComplete || state.reconnectProgress ||
    state.phases.some(event => event.phase !== 'childstartup' && event.phase !== 'closing');
}

function parseStartupMarker(line, state) {
  const match = /^@@CLOSEOUT_STARTUP:v1:(\d{1,12}):([a-z0-9-]+):([a-z-]+):([a-z-]+)$/u.exec(line);
  if (!match) return null;
  const [, pidText, scenarioId, stage, category] = match, pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid < 2 || pid !== state.child?.pid || !SCENARIOS.has(scenarioId) || scenarioId !== state.scenarioId ||
      state.currentPhase !== 'childstartup' || !STAGES.has(stage) || !CATEGORIES.has(category) ||
      state.startupDiagnostic || hasScenarioProgress(state)) return null;
  return { pid, scenarioId, phase: 'childstartup', stage, category };
}

function retainStartupDiagnostic(state, decode, maxBytes) {
  if (state.startupDiagnosticRetained || !state.closeSeen || !SCENARIOS.has(state.scenarioId) ||
      !Number.isSafeInteger(state.childIdentity?.pid) || state.childIdentity.pid < 2 ||
      state.childIdentity.pid !== state.child?.pid || !state.phases.some(event => event.phase === 'childstartup') ||
      hasScenarioProgress(state)) return;
  let diagnostic = state.startupDiagnostic;
  if (!diagnostic) {
    if (!Number.isSafeInteger(state.closeInfo?.code) || state.closeInfo.code === 0 || state.closeInfo.signal) return;
    let stage = 'unknown';
    try {
      const report = decode(state.stdout, maxBytes);
      if (report.success === false && report.numRuntimeErrorTestSuites === 1 &&
          report.numTotalTestSuites === 1 && Array.isArray(report.testResults) &&
          report.testResults.length === 1 && report.testResults[0]?.name === state.admission.sourcePath) stage = 'suite-load';
    } catch (_) { /* No trustworthy structured result. */ }
    diagnostic = { pid: state.childIdentity.pid, scenarioId: state.scenarioId,
      phase: 'childstartup', stage, category: 'unknown' };
  }
  state.startupDiagnostic = diagnostic;
  state.startupDiagnosticRetained = true;
  try { state.witness?.append({ kind: 'startup-diagnostic', ...diagnostic,
    monotonicNs: process.hrtime.bigint().toString() }); }
  catch (_) { /* Diagnostic failure cannot replace the primary failure. */ }
}

module.exports = { MARKER, emitStartupFailure, parseStartupMarker, retainStartupDiagnostic };

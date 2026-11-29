'use strict';

// The store validator checks nested closed records and descriptors. Check the
// outer reader envelope before touching its properties, without invoking getters.
function readerEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('Invalid evidence.');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.some(key => typeof key !== 'string' || !descriptors[key].enumerable ||
      !Object.hasOwn(descriptors[key], 'value'))) throw new Error('Invalid evidence.');
  const status = descriptors.status?.value;
  if (['no-history', 'unavailable'].includes(status) && keys.length === 1) return { status };
  if (status !== 'observed' || keys.sort().join(',') !== 'history,status') throw new Error('Invalid evidence.');
  return { status, history: descriptors.history.value };
}

function nativeStartupView(runs) {
  const groups = new Map();
  let observedRuns = 0;
  for (const { runId, native } of runs) {
    if (!native) continue;
    observedRuns++;
    for (const { scenario, startup, stage, category, root } of native) {
      const key = JSON.stringify([scenario, startup, stage, category, root]);
      if (!groups.has(key)) groups.set(key, { scenario, startup, stage, category, root, runs: [] });
      groups.get(key).runs.push(runId);
    }
  }
  const repeated = [...groups.values()].filter(row => row.runs.length >= 2);
  // Coverage gap over the entire retained full-gate window, not a count of failed Node commands.
  return { authority: false, observedRuns, unavailableRuns: runs.length - observedRuns, repeated };
}

function projectGateRecurrence(evidence) {
  try {
    const input = readerEnvelope(evidence);
    if (input.status !== 'observed') return { status: input.status };
    const history = require('./gate-recurrence').validateRecurrenceHistory(input.history);
    const runs = history.runs;
    const cases = new Map(), commands = new Map();
    const coverage = { jestAvailableRuns: 0, jestMissingRuns: 0, jestPartialRuns: 0,
      observed: 0, omitted: 0, omittedFailures: 0, omittedWatchedPasses: 0,
      jest: 'case-level-when-available', vitest: 'command-only', playwright: 'command-only', pytest: 'command-only' };
    const outcomes = { passed: 0, failed: 0, aborted: 0 };
    for (const run of runs) {
      outcomes[run.outcome]++;
      for (const command of run.commands) {
        const key = `${command.id}:${command.status}`;
        if (!commands.has(key)) commands.set(key, { id: command.id, status: command.status, runs: [] });
        commands.get(key).runs.push(run.runId);
      }
      if (!run.jest) { coverage.jestMissingRuns++; continue; }
      const jest = run.jest;
      coverage.jestAvailableRuns++;
      if (jest.omitted > 0 || jest.omittedFailures > 0 || jest.omittedWatchedPasses > 0) coverage.jestPartialRuns++;
      for (const key of ['observed', 'omitted', 'omittedFailures', 'omittedWatchedPasses']) {
        coverage[key] += jest[key];
        if (!Number.isSafeInteger(coverage[key])) throw new Error('Invalid evidence count.');
      }
      for (const item of jest.cases) {
        const key = `${item.id}:${item.file}`;
        if (!cases.has(key)) cases.set(key, { id: item.id, file: item.file, history: [] });
        cases.get(key).history.push({ runId: run.runId, candidateTree: run.candidateTree, comparisonBase: run.comparisonBase,
          sourceDigest: run.sourceDigest, dependencyDigest: run.dependencyDigest, policyDigest: run.policyDigest,
          toolchainDigest: run.toolchainDigest, environmentDigest: run.environmentDigest,
          seed: jest.seed, status: item.status });
      }
    }
    const caseRows = [...cases.values()].map(row => {
      const groups = new Map();
      for (const item of row.history) {
        const key = [item.candidateTree, item.comparisonBase, item.sourceDigest, item.dependencyDigest, item.policyDigest,
          item.toolchainDigest, item.environmentDigest, item.seed].join(':');
        if (!groups.has(key)) groups.set(key, new Set());
        groups.get(key).add(item.status);
      }
      const failures = row.history.filter(item => item.status === 'failed').length;
      return { ...row, failures, recurring: failures >= 2, passes: row.history.length - failures,
        passFailSuspicion: [...groups.values()].some(statuses => statuses.size === 2) };
    }).sort((a, b) => Number(b.recurring) - Number(a.recurring) ||
      Number(b.passFailSuspicion) - Number(a.passFailSuspicion));
    const repeatedCommands = [...commands.values()].filter(row => row.runs.length >= 2);
    return { status: 'observed', scope: 'local-observed-full-gates', window: { runCount: runs.length, maxRuns: 30,
      startedAt: runs.length ? runs[0].startedAt : null, endedAt: runs.length ? Math.max(...runs.map(run => run.endedAt)) : null, outcomes },
    coverage, counts: { cases: caseRows.length, recurringCases: caseRows.filter(row => row.recurring).length,
      suspectedNondeterminism: caseRows.filter(row => row.passFailSuspicion).length, repeatedCommands: repeatedCommands.length },
    cases: caseRows.slice(0, 20), omittedCases: Math.max(0, caseRows.length - 20),
    commands: repeatedCommands.slice(0, 20), omittedCommands: Math.max(0, repeatedCommands.length - 20),
    nativeStartup: nativeStartupView(runs) };
  } catch (_) { return { status: 'unavailable' }; }
}

module.exports = { projectGateRecurrence };

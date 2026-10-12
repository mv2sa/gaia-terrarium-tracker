'use strict';

// Human-readable + persisted-JSON run summary for the local-CI orchestrator (A2-03).
//
// Every invocation writes .local-ci-tmp/last-run.json (see scripts/local-ci/scratch-env.js) with
// the commit SHA, the exact args/commands used, and a per-stage/per-command pass-fail-warn
// breakdown — this is the "evidence" a PR description can point at instead of a screenshot.

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { lastRunPath, lastFailurePath, assertScratchRootSafe } = require('./scratch-env');

function exactCommandText(command) {
  return [command.run.cmd, ...command.run.args].join(' ');
}

function getCommitSha({ execImpl = execSync, cwd } = {}) {
  try {
    return execImpl('git rev-parse HEAD', { cwd, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

// commandsById: Map<string, command> from command-manifest, used only to look up each result's
// exact spawned text without duplicating that data inside the stage-runner's result objects.
function buildRunSummary({ commitSha, invokedAt, args, stageResults, commandsById }) {
  return {
    commitSha,
    invokedAt,
    args,
    stages: stageResults.map(stageResult => ({
      name: stageResult.stage,
      status: stageResult.status,
      commands: stageResult.commands.map(commandResult => ({
        name: commandResult.label,
        status: commandResult.status,
        blocking: commandResult.blocking !== false,
        durationMs: commandResult.durationMs,
        exactCommand: commandsById.has(commandResult.label) ? exactCommandText(commandsById.get(commandResult.label)) : commandResult.label
      }))
    }))
  };
}

// PASS/FAIL/WARN/SKIPPED-BY-FAIL-FAST (the A2-03 evidence contract) — a non-blocking (visual)
// command that didn't pass is always reported as WARN, never FAIL, regardless of its raw
// pass/fail/error status, so the human summary can never be confused with a build-breaking result.
function commandGlyph(command) {
  if (command.status === 'pass') {
    return 'PASS';
  }
  return command.blocking === false ? 'WARN' : command.status.toUpperCase();
}

function formatHumanSummary(runSummary) {
  const lines = [];
  lines.push(`local-CI run @ ${runSummary.commitSha} (${runSummary.invokedAt})`);
  lines.push(`invocation: node scripts/local-ci.js ${runSummary.args.join(' ')}`.trim());
  for (const stage of runSummary.stages) {
    lines.push(`\n[${stage.status.toUpperCase()}] stage: ${stage.name}`);
    for (const command of stage.commands) {
      lines.push(`  ${commandGlyph(command).padEnd(21)} ${command.name} (${command.durationMs}ms) — ${command.exactCommand}`);
    }
  }
  const overall = runSummary.stages.some(stage => stage.status === 'fail') ? 'FAIL' : 'PASS';
  lines.push(`\noverall: ${overall} (commit ${runSummary.commitSha})`);
  return lines.join('\n');
}

function writeSummary(
  runSummary,
  { writeFileImpl = fs.writeFileSync, mkdirImpl = fs.mkdirSync, assertSafeImpl = assertScratchRootSafe, opts = {} } = {}
) {
  const target = lastRunPath(opts);
  assertSafeImpl(target, opts);
  mkdirImpl(path.dirname(target), { recursive: true });
  writeFileImpl(target, `${JSON.stringify(runSummary, null, 2)}\n`);
  return target;
}

function readLastRun({ readFileImpl = fs.readFileSync, existsSyncImpl = fs.existsSync, opts = {} } = {}) {
  const target = lastRunPath(opts);
  if (!existsSyncImpl(target)) {
    return null;
  }
  try {
    return JSON.parse(readFileImpl(target, 'utf8'));
  } catch {
    return null;
  }
}

// A run that fails before any stage executes (bad args, an unresolved stage name, or a
// preflight/bootstrap problem) has no stage results to report, so it gets its own small, durable
// record instead of being force-fit into buildRunSummary()'s stage-shaped structure — see
// scratch-env.js's lastFailurePath() docstring for why this is written to a separate file rather
// than overwriting last-run.json (resume disclosure's per-stage history must survive an
// early-exit failure untouched).
function buildFailureSummary({ commitSha, invokedAt, args, phase, messages }) {
  return { commitSha, invokedAt, args, phase, messages };
}

function formatFailureSummary(failureSummary) {
  const lines = [];
  lines.push(`local-CI run @ ${failureSummary.commitSha} (${failureSummary.invokedAt})`);
  lines.push(`invocation: node scripts/local-ci.js ${failureSummary.args.join(' ')}`.trim());
  lines.push(`\n[FAIL] phase: ${failureSummary.phase}`);
  for (const message of failureSummary.messages) {
    lines.push(`  - ${message}`);
  }
  lines.push(`\noverall: FAIL (commit ${failureSummary.commitSha})`);
  return lines.join('\n');
}

function writeFailureSummary(
  failureSummary,
  { writeFileImpl = fs.writeFileSync, mkdirImpl = fs.mkdirSync, assertSafeImpl = assertScratchRootSafe, opts = {} } = {}
) {
  const target = lastFailurePath(opts);
  assertSafeImpl(target, opts);
  mkdirImpl(path.dirname(target), { recursive: true });
  writeFileImpl(target, `${JSON.stringify(failureSummary, null, 2)}\n`);
  return target;
}

module.exports = {
  getCommitSha,
  buildRunSummary,
  formatHumanSummary,
  writeSummary,
  readLastRun,
  buildFailureSummary,
  formatFailureSummary,
  writeFailureSummary
};

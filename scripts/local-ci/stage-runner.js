'use strict';

// Stage runner for the local-CI orchestrator (A2-03).
//
// Within a stage every command always runs to completion, even if an earlier command in the same
// stage failed ("within-stage full summary" in the A2-03 contract). Across-stage
// fail-fast/--keep-going sequencing is decided by the caller (scripts/local-ci/cli.js) using the
// `status` this module returns; this module never decides whether to run the *next* stage.
//
// A stage's own status is 'fail' if a blocking command failed. Visual commands are now
// blocking too. The generic 'warn' status remains for explicitly non-blocking diagnostics;
// full-gate acceptance independently requires every exact command to pass.

const { commandsForStage, isBlocking } = require('./command-manifest');
const { buildCommandEnv } = require('./scratch-env');
const { runCommand } = require('./process-runner');

function computeStageStatus(commandResults) {
  const blockingFailed = commandResults.some(result => result.blocking && result.status !== 'pass');
  if (blockingFailed) {
    return 'fail';
  }
  const nonBlockingFailed = commandResults.some(result => !result.blocking && result.status !== 'pass');
  return nonBlockingFailed ? 'warn' : 'pass';
}

function runStage(
  stage,
  { baseEnv = process.env, cwd = process.cwd(), scratchOpts = {}, runCommandImpl = runCommand, nowImpl = Date.now, onCommandStart = () => {}, onCommandEnd = () => {} } = {}
) {
  const commands = commandsForStage(stage);
  const commandResults = [];

  for (const command of commands) {
    onCommandStart(command);
    const env = buildCommandEnv(command, { baseEnv, opts: scratchOpts });
    const result = runCommandImpl(command, { env, cwd, nowImpl });
    const commandResult = { ...result, label: command.id, blocking: isBlocking(command) };
    commandResults.push(commandResult);
    onCommandEnd(commandResult);
  }

  return { stage, status: computeStageStatus(commandResults), commands: commandResults };
}

module.exports = { runStage, computeStageStatus };

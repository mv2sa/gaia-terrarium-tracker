'use strict';

// Injectable process-spawn wrapper for the local-CI orchestrator (A2-03).
//
// Kept deliberately tiny and dependency-free so every other orchestrator module can inject a fake
// `spawnImpl` in tests and never spawn a real subprocess (task requirement: "Tests must not spawn
// the real full CI pipeline"). Uses spawnSync with an argv array (never a shell string) so
// arguments are never re-interpreted by a shell.

const { spawnSync } = require('child_process');

function runCommand(command, { env = process.env, cwd = process.cwd(), spawnImpl = spawnSync, nowImpl = Date.now } = {}) {
  const startedAt = nowImpl();
  const result = spawnImpl(command.run.cmd, command.run.args, {
    cwd,
    env,
    stdio: 'inherit'
  });
  const durationMs = nowImpl() - startedAt;

  if (result.error) {
    return { id: command.id, status: 'error', durationMs, signal: result.signal || null, error: result.error };
  }
  const status = result.status === 0 ? 'pass' : 'fail';
  return { id: command.id, status, durationMs, signal: result.signal || null, exitCode: result.status };
}

module.exports = { runCommand };

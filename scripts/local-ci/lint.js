'use strict';

const { commandsForStage } = require('./command-manifest');
const { runCommand } = require('./process-runner');

function runLint({ run = runCommand, logger = console } = {}) {
  const results = commandsForStage('lint').map(command => run(command));
  for (const { id, status } of results) logger.log(`${status.toUpperCase()} ${id}`);
  return results.every(result => result.status === 'pass') ? 0 : 1;
}

if (require.main === module) process.exitCode = runLint();

module.exports = { runLint };

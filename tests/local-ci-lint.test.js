'use strict';

const { commandsForStage } = require('../scripts/local-ci/command-manifest');
const { runLint } = require('../scripts/local-ci/lint');

test.each(['fail', 'error', 'pass'])('runs all linters when the first result is %s', firstStatus => {
  const commands = commandsForStage('lint');
  const run = jest.fn(command => ({ id: command.id, status: command === commands[0] ? firstStatus : 'pass' }));
  const logger = { log: jest.fn() };

  expect(runLint({ run, logger })).toBe(firstStatus === 'pass' ? 0 : 1);
  expect(run.mock.calls).toEqual(commands.map(command => [command]));
  expect(logger.log).toHaveBeenCalledWith(`${firstStatus.toUpperCase()} ${commands[0].id}`);
  expect(logger.log).toHaveBeenLastCalledWith(`PASS ${commands.at(-1).id}`);
});

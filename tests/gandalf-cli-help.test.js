'use strict';

const { main, helpText } = require('../scripts/local-ci/cli');

test('validation help is discoverable without preparing tools or running a gate', () => {
  const logger = { log: jest.fn() }, exit = jest.fn(), gate = jest.fn(), preflight = jest.fn();
  main({ argv: ['all', '--help'], logger, exit, ensureFullGateImpl: gate, runTier1ChecksImpl: preflight });
  expect(exit).toHaveBeenCalledWith(0);
  expect(logger.log).toHaveBeenCalledWith(helpText());
  expect(helpText()).toContain('Focused Jest diagnostic: npm test --');
  expect(gate).not.toHaveBeenCalled();
  expect(preflight).not.toHaveBeenCalled();
});

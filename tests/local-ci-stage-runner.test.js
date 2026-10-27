'use strict';

const { runStage, computeStageStatus } = require('../scripts/local-ci/stage-runner');
const { commandsForStage } = require('../scripts/local-ci/command-manifest');

describe('local-ci stage-runner', () => {
  describe('computeStageStatus', () => {
    it('is "pass" when every command passed', () => {
      expect(computeStageStatus([{ status: 'pass', blocking: true }, { status: 'pass', blocking: false }])).toBe('pass');
    });

    it('is "fail" when any blocking command did not pass', () => {
      expect(computeStageStatus([{ status: 'pass', blocking: true }, { status: 'fail', blocking: true }])).toBe('fail');
    });

    it('is "warn" (never "fail") when only non-blocking commands failed', () => {
      expect(computeStageStatus([{ status: 'pass', blocking: true }, { status: 'fail', blocking: false }])).toBe('warn');
    });

    it('is "fail" even if a non-blocking command also failed alongside a blocking failure', () => {
      expect(computeStageStatus([{ status: 'fail', blocking: true }, { status: 'fail', blocking: false }])).toBe('fail');
    });
  });

  describe('runStage', () => {
    it('runs every command in the stage to completion, even after an earlier one fails ("full summary")', () => {
      const seen = [];
      const runCommandImpl = command => {
        seen.push(command.id);
        return { id: command.id, status: command.id === commandsForStage('lint')[0].id ? 'fail' : 'pass', durationMs: 1, signal: null };
      };
      const result = runStage('lint', { runCommandImpl });
      expect(seen).toEqual(commandsForStage('lint').map(command => command.id));
      expect(result.commands).toHaveLength(commandsForStage('lint').length);
      expect(result.status).toBe('fail');
    });

    it('reports stage status "fail" for the visual stage when every command fails', () => {
      const runCommandImpl = command => ({ id: command.id, status: 'fail', durationMs: 1, signal: null });
      const result = runStage('visual', { runCommandImpl });
      expect(result.status).toBe('fail');
      result.commands.forEach(command => expect(command.blocking).toBe(true));
    });

    it.each(commandsForStage('visual').map(command => command.id))('blocks on %s alone while still running all visual commands', failedId => {
      const runCommandImpl = command => ({ id: command.id, status: command.id === failedId ? 'fail' : 'pass' });
      const result = runStage('visual', { runCommandImpl });
      expect(result.status).toBe('fail');
      expect(result.commands).toHaveLength(commandsForStage('visual').length);
      expect(result.commands).toHaveLength(4);
    });

    it('invokes onCommandStart/onCommandEnd once per command, in order', () => {
      const started = [];
      const ended = [];
      const runCommandImpl = command => ({ id: command.id, status: 'pass', durationMs: 1, signal: null });
      runStage('frontend', {
        runCommandImpl,
        onCommandStart: command => started.push(command.id),
        onCommandEnd: result => ended.push(result.label)
      });
      const expectedIds = commandsForStage('frontend').map(command => command.id);
      expect(started).toEqual(expectedIds);
      expect(ended).toEqual(expectedIds);
    });

    it('builds each command env via buildCommandEnv before spawning (sensors env reaches python commands)', () => {
      const envsSeen = [];
      const runCommandImpl = (command, { env }) => {
        envsSeen.push(env.TERRARIUM_SENSORS_DIR);
        return { id: command.id, status: 'pass', durationMs: 1, signal: null };
      };
      runStage('python', { baseEnv: {}, runCommandImpl, scratchOpts: { root: '/fake/root' } });
      // test-coverage-python (needsSensorsEnv) gets a real path; vision-import-check does not.
      expect(envsSeen).toContain('/fake/root/.local-ci-tmp/terrarium-sensors');
      expect(envsSeen).toContain(undefined);
    });
  });
});

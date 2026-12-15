'use strict';

const EventEmitter = require('events');
const { spawn: realSpawn } = require('child_process');
const {
  BARRIER_LANES,
  WORKER_LANES,
  EARLY_LANES,
  lanePlan,
  laneName,
  laneTmpDir,
  pipePrefixed,
  spawnCommand,
  validResult,
  runLanes
} = require('../scripts/local-ci/lane-runner');
const {
  STAGE_ORDER,
  ALL_STAGE_COMMANDS,
  commandsForStage
} = require('../scripts/local-ci/command-manifest');

function deferred() {
  let resolve, reject;
  const dfd = {
    settled: false,
    promise: null,
    resolve: null,
    reject: null
  };
  dfd.promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  dfd.resolve = value => {
    dfd.settled = true;
    resolve(value);
  };
  dfd.reject = err => {
    dfd.settled = true;
    reject(err);
  };
  return dfd;
}

function syntheticChild(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.setEncoding = jest.fn();
  child.stderr.setEncoding = jest.fn();
  return child;
}

describe('local-ci lane-runner', () => {
  describe('lanePlan', () => {
    it('filters EARLY_LANES, BARRIER_LANES, and WORKER_LANES to stages present and puts remaining stages in late order', () => {
      expect(lanePlan(STAGE_ORDER)).toEqual({
        barrier: [['structure', 'lint']],
        workers: [['node'], ['frontend'], ['python']],
        early: [['structure', 'lint'], ['node'], ['frontend'], ['python']],
        late: ['browser', 'visual']
      });

      expect(lanePlan(['lint', 'python', 'custom1', 'browser'])).toEqual({
        barrier: [['lint']],
        workers: [['python']],
        early: [['lint'], ['python']],
        late: ['custom1', 'browser']
      });

      expect(lanePlan(['structure', 'node'])).toEqual({
        barrier: [['structure']],
        workers: [['node']],
        early: [['structure'], ['node']],
        late: []
      });

      expect(lanePlan(['visual', 'browser', 'frontend'])).toEqual({
        barrier: [],
        workers: [['frontend']],
        early: [['frontend']],
        late: ['visual', 'browser']
      });

      expect(BARRIER_LANES).toEqual([['structure', 'lint']]);
      expect(WORKER_LANES).toEqual([['node'], ['frontend'], ['python']]);
      expect(EARLY_LANES).toEqual([['structure', 'lint'], ['node'], ['frontend'], ['python']]);
    });

    it('throws on duplicate stage in manifest order', () => {
      expect(() => lanePlan(['node', 'frontend', 'node'])).toThrow('Duplicate stage in manifest order.');
      expect(() => lanePlan(['structure', 'structure'])).toThrow('Duplicate stage in manifest order.');
    });
  });

  describe('laneName and laneTmpDir', () => {
    it('joins stage names with +', () => {
      expect(laneName(['structure', 'lint'])).toBe('structure+lint');
      expect(laneName(['node'])).toBe('node');
    });

    it('sanitizes lane temp dir path', () => {
      expect(laneTmpDir('/tmp/scratch', 'structure+lint')).toBe('/tmp/scratch/structure+lint');
      expect(laneTmpDir('/tmp/scratch', 'invalid/name*')).toBe('/tmp/scratch/invalid_name_');
    });
  });

  describe('runLanes concurrency and ordering', () => {
    test.each(['pass', 'fail'])('Reports waits for both heavy siblings after Jest %s', async status => {
      const stageOrder = ['node', 'frontend', 'python'];
      const allCommands = stageOrder.flatMap(commandsForStage);
      const frontend = deferred(), python = deferred();
      const started = [];
      const run = runLanes({ stageOrder, allCommands, cwd: '/', envFor: () => ({}),
        runCommandImpl: async ({ id, stage }) => {
          started.push(id);
          if (stage === 'frontend') await frontend.promise;
          if (stage === 'python') await python.promise;
          const failed = id === 'test' && status === 'fail';
          return { id, status: failed ? 'fail' : 'pass', durationMs: 1, exitCode: failed ? 1 : 0 };
        } });
      await new Promise(resolve => setImmediate(resolve));
      expect(started).toContain('test');
      expect(started).not.toContain('test-reports-liveness');
      frontend.resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(started).not.toContain('test-reports-liveness');
      python.resolve();
      const result = await run;
      expect(started.at(-1)).toBe('test-reports-liveness');
      expect(result.success).toBe(status === 'pass');
      expect(result.results.slice(0, 2).map(item => item.status)).toEqual([status, 'pass']);
    });

    it('executes structure+lint cheap barrier first before any node/frontend/python worker, then overlaps workers in exact order', async () => {
      const stages = ['structure', 'lint', 'node', 'frontend', 'python'];
      const allCommands = stages.flatMap(stage => commandsForStage(stage));
      const started = [];
      const deferreds = new Map();

      function getDeferred(id) {
        if (!deferreds.has(id)) deferreds.set(id, deferred());
        return deferreds.get(id);
      }

      const runCommandImpl = jest.fn(command => {
        started.push(command.id);
        return getDeferred(command.id).promise;
      });

      const runPromise = runLanes({
        stageOrder: stages,
        allCommands,
        cwd: '/',
        envFor: () => ({}),
        runCommandImpl
      });

      await new Promise(resolve => setImmediate(resolve));

      const firstStructure = commandsForStage('structure')[0].id;
      const firstLint = commandsForStage('lint')[0].id;
      const nodeCommands = commandsForStage('node');
      const firstNode = nodeCommands[0].id;
      const secondNode = nodeCommands[1].id;
      const firstFrontend = commandsForStage('frontend')[0].id;
      const firstPython = commandsForStage('python')[0].id;

      // 1. Cheap barrier: ONLY structure starts initially. Workers and lint must not start.
      expect(started).toEqual([firstStructure]);
      expect(started).not.toContain(firstLint);
      expect(started).not.toContain(firstNode);
      expect(started).not.toContain(firstFrontend);
      expect(started).not.toContain(firstPython);

      // 2. Structure finishes before lint starts, workers still do not start
      const structureIds = commandsForStage('structure').map(c => c.id);
      for (let i = 0; i < structureIds.length; i++) {
        const id = structureIds[i];
        expect(started).not.toContain(firstLint);
        expect(started).not.toContain(firstNode);
        expect(started).not.toContain(firstFrontend);
        expect(started).not.toContain(firstPython);
        getDeferred(id).resolve({ id, status: 'pass', durationMs: 1, exitCode: 0 });
        await new Promise(resolve => setImmediate(resolve));
      }

      expect(started).toContain(firstLint);
      expect(started).not.toContain(firstNode);
      expect(started).not.toContain(firstFrontend);
      expect(started).not.toContain(firstPython);

      // Resolve remaining lint commands; workers only start after all lint commands resolve
      const lintIds = commandsForStage('lint').map(c => c.id);
      for (const id of lintIds) {
        expect(started).not.toContain(firstNode);
        expect(started).not.toContain(firstFrontend);
        expect(started).not.toContain(firstPython);
        getDeferred(id).resolve({ id, status: 'pass', durationMs: 1, exitCode: 0 });
        await new Promise(resolve => setImmediate(resolve));
      }

      // 3. Once cheap barrier passed, worker lanes overlap
      expect(started).toContain(firstNode);
      expect(started).toContain(firstFrontend);
      expect(started).toContain(firstPython);

      // 4. Frontend command order is exact
      const frontendIds = commandsForStage('frontend').map(c => c.id);
      expect(started).not.toContain(frontendIds[1]);
      expect(started).not.toContain(frontendIds[2]);
      getDeferred(frontendIds[0]).resolve({ id: frontendIds[0], status: 'pass', durationMs: 1, exitCode: 0 });
      await new Promise(resolve => setImmediate(resolve));
      expect(started).toContain(frontendIds[1]);
      expect(started).not.toContain(frontendIds[2]);
      getDeferred(frontendIds[1]).resolve({ id: frontendIds[1], status: 'pass', durationMs: 1, exitCode: 0 });
      await new Promise(resolve => setImmediate(resolve));
      expect(started).toContain(frontendIds[2]);
      getDeferred(frontendIds[2]).resolve({ id: frontendIds[2], status: 'pass', durationMs: 1, exitCode: 0 });

      // 5. Python command order is exact
      const pythonIds = commandsForStage('python').map(c => c.id);
      expect(started).not.toContain(pythonIds[1]);
      expect(started).not.toContain(pythonIds[2]);
      getDeferred(pythonIds[0]).resolve({ id: pythonIds[0], status: 'pass', durationMs: 1, exitCode: 0 });
      await new Promise(resolve => setImmediate(resolve));
      expect(started).toContain(pythonIds[1]);
      expect(started).not.toContain(pythonIds[2]);
      getDeferred(pythonIds[1]).resolve({ id: pythonIds[1], status: 'pass', durationMs: 1, exitCode: 0 });
      await new Promise(resolve => setImmediate(resolve));
      expect(started).toContain(pythonIds[2]);
      getDeferred(pythonIds[2]).resolve({ id: pythonIds[2], status: 'pass', durationMs: 1, exitCode: 0 });

      // Resolve node command(s) in order
      expect(started).toContain(firstNode);
      expect(started).not.toContain(secondNode);
      getDeferred(firstNode).resolve({ id: firstNode, status: 'pass', durationMs: 1, exitCode: 0 });
      await new Promise(resolve => setImmediate(resolve));
      expect(started).toContain(secondNode);
      getDeferred(secondNode).resolve({ id: secondNode, status: 'pass', durationMs: 1, exitCode: 0 });

      const result = await runPromise;
      expect(result.success).toBe(true);
      expect(result.results).toHaveLength(allCommands.length);
    });

    it('starts browser only after all early lanes finish, prevents browser and visual overlap, and sets inherit appropriately', async () => {
      const stages = STAGE_ORDER;
      const allCommands = ALL_STAGE_COMMANDS;
      const earlyStages = ['structure', 'lint', 'node', 'frontend', 'python'];
      const earlyIds = new Set(earlyStages.flatMap(s => commandsForStage(s).map(c => c.id)));
      const browserIds = new Set(commandsForStage('browser').map(c => c.id));
      const visualIds = new Set(commandsForStage('visual').map(c => c.id));

      const completedEarly = new Set();
      const completedBrowser = new Set();
      const inheritValues = new Map();
      const activeLate = new Set();
      const journeyLanes = new Set();
      const visualLanes = new Set();
      let peakJourneys = 0;
      let peakVisuals = 0;

      const runCommandImpl = jest.fn(async (command, { inherit, env }) => {
        inheritValues.set(command.id, inherit);
        const stage = earlyIds.has(command.id) ? 'early' : browserIds.has(command.id) ? 'browser' : visualIds.has(command.id) ? 'visual' : 'unknown';
        expect(stage).not.toBe('unknown');
        expect(inherit).toBe(command.id === 'test-smoke');
        expect(stage !== 'browser' || completedEarly.size === earlyIds.size).toBe(true);
        expect(stage !== 'visual' || completedBrowser.size === browserIds.size).toBe(true);
        const journey = stage === 'browser' && command.id !== 'test-smoke';
        const isolatedLate = journey || stage === 'visual';
        expect(isolatedLate || activeLate.size === 0).toBe(true);
        expect(!journey || completedBrowser.has('test-smoke')).toBe(true);

        if (stage === 'early') {
          await new Promise(resolve => setImmediate(resolve));
          completedEarly.add(command.id);
          return { id: command.id, status: 'pass', durationMs: 1, exitCode: 0 };
        }

        if (stage === 'browser') {
          if (journey) {
            journeyLanes.add(env.TMPDIR);
            peakJourneys = Math.max(peakJourneys, activeLate.size + 1);
          }
          activeLate.add(command.id);
          await new Promise(resolve => setImmediate(resolve));
          activeLate.delete(command.id);
          completedBrowser.add(command.id);
          return { id: command.id, status: 'pass', durationMs: 1, exitCode: 0 };
        }

        if (stage === 'visual') {
          visualLanes.add(env.TMPDIR);
          peakVisuals = Math.max(peakVisuals, activeLate.size + 1);
          activeLate.add(command.id);
          await new Promise(resolve => setImmediate(resolve));
          activeLate.delete(command.id);
          return { id: command.id, status: 'pass', durationMs: 1, exitCode: 0 };
        }

        throw new Error(`Unexpected command: ${command.id}`);
      });

      const result = await runLanes({
        stageOrder: stages,
        allCommands,
        cwd: '/',
        envFor: (_command, _stage, lane) => ({ TMPDIR: laneTmpDir('/tmp', lane) }),
        runCommandImpl
      });

      expect(result.success).toBe(true);
      expect(peakJourneys).toBe(3);
      expect(journeyLanes.size).toBe(3);
      expect(peakVisuals).toBe(4);
      expect(visualLanes.size).toBe(4);
      expect(activeLate.size).toBe(0);
      expect(completedEarly.size).toBe(earlyIds.size);
      expect(completedBrowser.size).toBe(browserIds.size);

      for (const id of earlyIds) {
        expect(inheritValues.get(id)).toBe(false);
      }
      for (const id of browserIds) {
        expect(inheritValues.get(id)).toBe(id === 'test-smoke');
      }
      for (const id of visualIds) {
        expect(inheritValues.get(id)).toBe(false);
      }
    });

    it('keeps an unisolated visual command serial even when its id is a canonical visual id', async () => {
      const [first, second, third] = commandsForStage('visual');
      const allCommands = [first, { ...second, run: { cmd: 'node', args: [] } }, third];
      let running = 0;
      const result = await runLanes({ stageOrder: ['visual'], allCommands, cwd: '/', envFor: () => ({}),
        commandsForStageImpl: () => allCommands, runCommandImpl: async ({ id }) => {
          expect(running).toBe(0);
          running++;
          await new Promise(resolve => setImmediate(resolve));
          running--;
          return { id, status: 'pass', durationMs: 1, exitCode: 0 };
        } });
      expect(result.success).toBe(true);
    });

    it('surfaces a visual evidence fault immediately, even with a hung sibling', async () => {
      const visuals = commandsForStage('visual');
      const run = runLanes({ stageOrder: ['visual'], allCommands: visuals, cwd: '/', envFor: () => ({}),
        commandsForStageImpl: () => visuals,
        runCommandImpl: ({ id }) => id === visuals[0].id ? new Promise(() => {}) :
          Promise.resolve({ id, status: 'pass', durationMs: 1, exitCode: 0 }),
        onCommandEnd: () => { throw new Error('visual capture failed'); } });
      await expect(run).rejects.toThrow('visual capture failed');
    });

    test.each(['test-smoke', 'test-evergreen-browser'])('failure in %s drains all browser work and blocks visuals', async failedId => {
      const browser = commandsForStage('browser');
      const allCommands = [...browser, ...commandsForStage('visual')];
      const ended = [], hold = deferred();
      const run = runLanes({ stageOrder: ['browser', 'visual'], allCommands, cwd: '/', envFor: () => ({}),
        onCommandEnd: result => ended.push(result.id),
        runCommandImpl: async ({ id }) => {
          if (id === 'test-arcadia-browser') await hold.promise;
          return { id, status: id === failedId ? 'fail' : 'pass', durationMs: 1, exitCode: id === failedId ? 1 : 0 };
        } });
      await new Promise(resolve => setImmediate(resolve));
      expect(ended).toEqual(['test-smoke', 'test-evergreen-browser', 'test-evergreen-owner-browser']);
      hold.resolve();
      const result = await run;
      expect(result.success).toBe(false);
      expect(result.results.map(item => item.id)).toEqual(browser.map(item => item.id));
      expect(result.results.filter(item => item.status === 'fail').map(item => item.id)).toEqual([failedId]);
    });

    it('never overlaps an unisolated command, even with a familiar journey id', async () => {
      const [arcadia, evergreen, owner] = commandsForStage('browser').slice(1);
      const allCommands = [arcadia, { ...evergreen, run: { cmd: 'node', args: [] } }, owner];
      let running = 0;
      const result = await runLanes({ stageOrder: ['browser'], allCommands, cwd: '/', envFor: () => ({}),
        commandsForStageImpl: () => allCommands, runCommandImpl: async ({ id }) => {
          expect(running).toBe(0);
          running++;
          await new Promise(resolve => setImmediate(resolve));
          running--;
          return { id, status: 'pass', durationMs: 1, exitCode: 0 };
        } });
      expect(result.success).toBe(true);
    });

    it('surfaces a browser evidence fault immediately, even with a hung sibling', async () => {
      const journeys = commandsForStage('browser').slice(1);
      const run = runLanes({ stageOrder: ['browser'], allCommands: journeys, cwd: '/', envFor: () => ({}),
        commandsForStageImpl: () => journeys,
        runCommandImpl: ({ id }) => id === journeys[0].id ? new Promise(() => {}) :
          Promise.resolve({ id, status: 'pass', durationMs: 1, exitCode: 0 }),
        onCommandEnd: () => { throw new Error('capture failed'); } });
      await expect(run).rejects.toThrow('capture failed');
    });

    it('rejects a repeated journey before a second concurrent spawn', async () => {
      const journey = commandsForStage('browser')[1];
      const spawn = jest.fn(async ({ id }) => ({ id, status: 'pass', durationMs: 1, exitCode: 0 }));
      await expect(runLanes({ stageOrder: ['browser'], allCommands: [journey], cwd: '/', envFor: () => ({}),
        commandsForStageImpl: () => [journey, journey], runCommandImpl: spawn })).rejects.toThrow('repeated command');
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('returns results in canonical manifest order even when commands resolve in reverse order', async () => {
      const stages = ['structure', 'node', 'frontend', 'python'];
      const allCommands = stages.flatMap(stage => commandsForStage(stage));
      const deferreds = new Map();

      function getDeferred(id) {
        if (!deferreds.has(id)) deferreds.set(id, deferred());
        return deferreds.get(id);
      }

      const runCommandImpl = jest.fn(command => getDeferred(command.id).promise);

      const runPromise = runLanes({
        stageOrder: stages,
        allCommands,
        cwd: '/',
        envFor: () => ({}),
        runCommandImpl
      });

      const allIds = allCommands.map(c => c.id);

      while (true) {
        await new Promise(resolve => setImmediate(resolve));
        const activeUnsettled = allIds
          .filter(id => deferreds.has(id) && !deferreds.get(id).settled)
          .reverse();
        if (activeUnsettled.length === 0) {
          if (allIds.every(id => deferreds.get(id)?.settled)) break;
        }
        for (const id of activeUnsettled) {
          const dfd = getDeferred(id);
          dfd.settled = true;
          dfd.resolve({ id, status: 'pass', durationMs: 1, exitCode: 0 });
        }
      }

      const result = await runPromise;
      expect(result.success).toBe(true);
      expect(result.results.map(r => r.id)).toEqual(allIds);
    });
  });

  describe('lane failure handling', () => {
    test.each([
      ['structure', 'check-design'],
      ['lint', 'lint-js'],
      ['node', 'test'],
      ['frontend', 'build-frontend'],
      ['python', 'vision-import-check']
    ])('a failure in %s (%s): stage finishes, other lanes start no new commands, late stages skipped', async (failedStage, failedId) => {
      const stages = ['structure', 'lint', 'node', 'frontend', 'python', 'browser'];
      const allCommands = stages.flatMap(stage => commandsForStage(stage));
      const deferreds = new Map();
      const started = [];

      function getDeferred(id) {
        if (!deferreds.has(id)) deferreds.set(id, deferred());
        return deferreds.get(id);
      }

      const runCommandImpl = jest.fn(command => {
        started.push(command.id);
        return getDeferred(command.id).promise;
      });

      const runPromise = runLanes({
        stageOrder: stages,
        allCommands,
        cwd: '/',
        envFor: () => ({}),
        runCommandImpl
      });

      // Advance through scheduling until the targeted command has started
      while (!started.includes(failedId)) {
        await new Promise(resolve => setImmediate(resolve));
        const active = started.filter(id => deferreds.has(id) && !deferreds.get(id).settled && id !== failedId);
        if (active.length === 0) break;
        for (const id of active) {
          const dfd = getDeferred(id);
          dfd.settled = true;
          dfd.resolve({ id, status: 'pass', durationMs: 1, exitCode: 0 });
        }
      }

      const failDfd = getDeferred(failedId);
      failDfd.settled = true;
      failDfd.resolve({ id: failedId, status: 'fail', durationMs: 1, exitCode: 1 });
      await new Promise(resolve => setImmediate(resolve));

      while (true) {
        await new Promise(resolve => setImmediate(resolve));
        const activeUnsettled = started.filter(id => deferreds.has(id) && !deferreds.get(id).settled);
        if (activeUnsettled.length === 0) break;
        for (const id of activeUnsettled) {
          const dfd = getDeferred(id);
          dfd.settled = true;
          dfd.resolve({ id, status: 'pass', durationMs: 1, exitCode: 0 });
        }
      }

      const result = await runPromise;
      expect(result.success).toBe(false);

      // 1. That stage's remaining commands still ran
      const stageCommandIds = commandsForStage(failedStage).map(c => c.id);
      for (const id of stageCommandIds) {
        expect(started).toContain(id);
      }

      // 2. Barrier negative path assertions:
      if (failedStage === 'structure') {
        const lintIds = commandsForStage('lint').map(c => c.id);
        for (const id of lintIds) {
          expect(started).not.toContain(id);
        }
        for (const workerStage of ['node', 'frontend', 'python']) {
          for (const id of commandsForStage(workerStage).map(c => c.id)) {
            expect(started).not.toContain(id);
          }
        }
      } else if (failedStage === 'lint') {
        for (const workerStage of ['node', 'frontend', 'python']) {
          for (const id of commandsForStage(workerStage).map(c => c.id)) {
            expect(started).not.toContain(id);
          }
        }
      } else {
        // Barrier passed before worker failure
        for (const barrierStage of ['structure', 'lint']) {
          for (const id of commandsForStage(barrierStage).map(c => c.id)) {
            expect(started).toContain(id);
          }
        }
        // Other worker stages with multiple commands did not start further commands after failure
        for (const otherStage of ['node', 'frontend', 'python']) {
          if (otherStage !== failedStage) {
            const otherIds = commandsForStage(otherStage).map(c => c.id);
            if (otherIds.length > 1) {
              expect(started).toContain(otherIds[0]);
              for (let i = 1; i < otherIds.length; i++) {
                expect(started).not.toContain(otherIds[i]);
              }
            }
          }
        }
      }

      // 3. No late stage ran
      const browserIds = commandsForStage('browser').map(c => c.id);
      for (const id of browserIds) {
        expect(started).not.toContain(id);
      }
    });
  });

  describe('invalid results become status error', () => {
    const invalidCases = [
      ['wrong id', _cmd => ({ id: 'unexpected-id', status: 'pass', durationMs: 1, exitCode: 0 })],
      ['missing duration', cmd => ({ id: cmd.id, status: 'pass', exitCode: 0 })],
      ['pass with nonzero exitCode', cmd => ({ id: cmd.id, status: 'pass', durationMs: 1, exitCode: 1 })],
      ['pass with signal', cmd => ({ id: cmd.id, status: 'pass', durationMs: 1, exitCode: 0, signal: 'SIGTERM' })],
      ['pass with error', cmd => ({ id: cmd.id, status: 'pass', durationMs: 1, exitCode: 0, error: new Error('boom') })],
      ['null result', _cmd => null]
    ];

    test.each(invalidCases)('%s produces status error and fails the run', async (_name, makeResult) => {
      const nodeCommands = commandsForStage('node');
      const command = nodeCommands[0];
      const invalid = makeResult(command);
      expect(validResult(command, invalid)).toBe(false);

      const runCommandImpl = jest.fn(async (cmd) => {
        if (cmd.id === command.id) return invalid;
        return { id: cmd.id, status: 'pass', durationMs: 1, exitCode: 0 };
      });
      const result = await runLanes({
        stageOrder: ['node'],
        allCommands: nodeCommands,
        cwd: '/',
        envFor: () => ({}),
        runCommandImpl
      });

      expect(result.success).toBe(false);
      expect(result.results[0]).toMatchObject({
        id: command.id,
        status: 'error'
      });
    });

    it('validResult accepts valid pass, fail, and error results', () => {
      const command = { id: 'test' };
      expect(validResult(command, { id: 'test', status: 'pass', durationMs: 5, exitCode: 0 })).toBe(true);
      expect(validResult(command, { id: 'test', status: 'fail', durationMs: 5, exitCode: 1 })).toBe(true);
      expect(validResult(command, { id: 'test', status: 'error', durationMs: 5, signal: 'SIGKILL' })).toBe(true);
    });
  });

  describe('internal faults reject immediately, without waiting for hung siblings', () => {
    async function expectImmediateRejection({ runCommandImpl, onCommandStart, onCommandEnd, message }) {
      const stages = ['node', 'frontend'];
      const allCommands = stages.flatMap(stage => commandsForStage(stage));
      const runPromise = runLanes({ stageOrder: stages, allCommands, cwd: '/', envFor: () => ({}),
        runCommandImpl, onCommandStart, onCommandEnd });
      // The frontend sibling never settles; the fault must still surface.
      await expect(runPromise).rejects.toThrow(message);
      const started = runCommandImpl.mock.calls.map(([command]) => command.id);
      expect(started.filter(id => id !== 'test' && id !== 'build-frontend')).toEqual([]);
    }
    const hungFrontend = () => new Promise(() => {});
    const pass = command => Promise.resolve({ id: command.id, status: 'pass', durationMs: 1, exitCode: 0 });

    it('rejects at once when runCommandImpl rejects', async () => {
      const runCommandImpl = jest.fn(command => command.stage === 'node' ? Promise.reject(new Error('command exploded')) : hungFrontend());
      await expectImmediateRejection({ runCommandImpl, message: 'command exploded' });
    });

    it('rejects at once when onCommandStart throws', async () => {
      const runCommandImpl = jest.fn(command => command.stage === 'frontend' ? hungFrontend() : pass(command));
      const onCommandStart = jest.fn(async command => { if (command.stage === 'node') throw new Error('start hook exploded'); });
      await expectImmediateRejection({ runCommandImpl, onCommandStart, message: 'start hook exploded' });
    });

    it('rejects at once when onCommandEnd throws', async () => {
      const runCommandImpl = jest.fn(command => command.stage === 'frontend' ? hungFrontend() : pass(command));
      const onCommandEnd = jest.fn(async command => { if (command.id === 'test') throw new Error('end hook exploded'); });
      await expectImmediateRejection({ runCommandImpl, onCommandEnd, message: 'end hook exploded' });
    });
  });

  describe('command validation in runLanes', () => {
    it('throws on duplicate command ids in allCommands', async () => {
      const commands = [
        { id: 'dup', stage: 'node', run: { cmd: 'node', args: [] } },
        { id: 'dup', stage: 'node', run: { cmd: 'node', args: [] } }
      ];
      await expect(runLanes({
        stageOrder: ['node'],
        allCommands: commands,
        cwd: '/',
        envFor: () => ({})
      })).rejects.toThrow('Duplicate command id in manifest.');
    });

    it('throws on unregistered command id', async () => {
      await expect(runLanes({
        stageOrder: ['node'],
        allCommands: [{ id: 'not-test', stage: 'node', run: { cmd: 'node', args: [] } }],
        cwd: '/',
        envFor: () => ({})
      })).rejects.toThrow('Unregistered or repeated command.');
    });
  });

  describe('pipePrefixed', () => {
    it('prefixes each line with the given prefix', () => {
      const stream = new EventEmitter();
      stream.setEncoding = jest.fn();
      const out = { write: jest.fn(() => true) };
      const onError = jest.fn();

      pipePrefixed(stream, '[prefix] ', out, onError);
      stream.emit('data', 'line1\nline2\n');

      expect(out.write).toHaveBeenCalledWith('[prefix] line1\n[prefix] line2\n');
      expect(onError).not.toHaveBeenCalled();
    });

    it('converts lone \\r to newline while preserving \\r\\n', () => {
      const stream = new EventEmitter();
      stream.setEncoding = jest.fn();
      const out = { write: jest.fn(() => true) };
      const onError = jest.fn();

      pipePrefixed(stream, '[p] ', out, onError);
      stream.emit('data', 'lone\rcarriage\nand\r\ncrlf\n');

      expect(out.write).toHaveBeenCalledWith('[p] lone\n[p] carriage\n[p] and\r\n[p] crlf\n');
      expect(onError).not.toHaveBeenCalled();
    });

    it('holds partial lines until newline and flushes trailing fragment via flusher', () => {
      const stream = new EventEmitter();
      stream.setEncoding = jest.fn();
      const out = { write: jest.fn(() => true) };
      const onError = jest.fn();

      const flush = pipePrefixed(stream, '[p] ', out, onError);
      stream.emit('data', 'part1');
      expect(out.write).not.toHaveBeenCalled();

      stream.emit('data', 'part2\npart3');
      expect(out.write).toHaveBeenCalledWith('[p] part1part2\n');
      out.write.mockClear();

      flush();
      expect(out.write).toHaveBeenCalledWith('[p] part3\n');

      out.write.mockClear();
      flush();
      expect(out.write).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    });

    it('splits lines longer than 64 KiB', () => {
      const stream = new EventEmitter();
      stream.setEncoding = jest.fn();
      const out = { write: jest.fn(() => true) };
      const onError = jest.fn();

      pipePrefixed(stream, '[p] ', out, onError);
      const huge = 'a'.repeat(64 * 1024 + 10);
      stream.emit('data', huge);

      expect(out.write).toHaveBeenCalledWith(`[p] ${huge}\n`);
      expect(onError).not.toHaveBeenCalled();
    });

    it('pauses source on write() === false and resumes on drain', () => {
      const stream = new EventEmitter();
      stream.setEncoding = jest.fn();
      stream.pause = jest.fn();
      stream.resume = jest.fn();
      const out = new EventEmitter();
      out.write = jest.fn(() => false);
      const onError = jest.fn();

      pipePrefixed(stream, '[p] ', out, onError);
      stream.emit('data', 'data\n');

      expect(stream.pause).toHaveBeenCalledTimes(1);
      expect(stream.resume).not.toHaveBeenCalled();

      out.emit('drain');
      expect(stream.resume).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    });

    it('routes write throws and stream error events to onError', () => {
      const stream = new EventEmitter();
      stream.setEncoding = jest.fn();
      const writeErr = new Error('write failed');
      const out = {
        write: jest.fn(() => { throw writeErr; })
      };
      const onError = jest.fn();

      pipePrefixed(stream, '[p] ', out, onError);
      stream.emit('data', 'test\n');
      expect(onError).toHaveBeenCalledWith(writeErr);

      const streamErr = new Error('stream error');
      stream.emit('error', streamErr);
      expect(onError).toHaveBeenCalledWith(streamErr);
    });
  });

  describe('spawnCommand (real process)', () => {
    it('preserves the default spawn options shape when no signal is provided', async () => {
      const command = { id: 'cmd-default-options', run: { cmd: 'node', args: [] } };
      const child = syntheticChild();
      const spawnImpl = jest.fn(() => child);
      const pending = spawnCommand(command, { out: { write: jest.fn(() => true) }, spawnImpl });
      expect(spawnImpl).toHaveBeenCalledWith('node', [], {
        cwd: undefined, env: undefined, stdio: ['ignore', 'pipe', 'pipe']
      });
      child.emit('close', 0, null);
      expect(await pending).toMatchObject({ id: command.id, status: 'pass', exitCode: 0, signal: null });
    });

    it('forwards the exact signal and waits for close after an abort error from a started child', async () => {
      const command = { id: 'cmd-aborted-started', run: { cmd: 'node', args: [] } };
      const controller = new AbortController();
      const child = syntheticChild();
      const spawnImpl = jest.fn(() => child);
      let settled = false;
      const pending = spawnCommand(command, { signal: controller.signal, out: { write: jest.fn(() => true) }, spawnImpl })
        .then(result => { settled = true; return result; });
      expect(spawnImpl.mock.calls[0][2].signal).toBe(controller.signal);
      controller.abort();
      const abortError = Object.assign(new Error('aborted child'), { name: 'AbortError', code: 'ABORT_ERR' });
      child.emit('error', abortError);
      await Promise.resolve();
      expect(settled).toBe(false);
      child.emit('close', null, 'SIGTERM');
      const result = await pending;
      expect(result).toMatchObject({ id: command.id, status: 'error', exitCode: null, signal: 'SIGTERM', error: abortError });
      expect(settled).toBe(true);
    });

    it('aborts a tiny real child and resolves only after its close event', async () => {
      const command = { id: 'cmd-real-abort', run: { cmd: process.execPath, args: ['-e', 'process.stdin.resume()'] } };
      const controller = new AbortController();
      let child;
      let closed;
      const spawnImpl = (binary, args, options) => {
        child = realSpawn(binary, args, options);
        child.once('spawn', () => controller.abort());
        child.once('close', (code, signal) => { closed = { code, signal }; });
        return child;
      };
      const result = await spawnCommand(command, { signal: controller.signal,
        out: { write: jest.fn(() => true) }, spawnImpl });
      expect(controller.signal.aborted).toBe(true);
      expect(child.pid).toEqual(expect.any(Number));
      expect(closed).toEqual({ code: null, signal: 'SIGTERM' });
      expect(child.signalCode).toBe('SIGTERM');
      expect(result.status).toBe('error');
      expect(result).toMatchObject({ signal: 'SIGTERM', error: { name: 'AbortError', code: 'ABORT_ERR' } });
    }, 15000);

    it('returns pass with exitCode 0 on exit 0', async () => {
      const command = {
        id: 'cmd-pass',
        run: { cmd: process.execPath, args: ['-e', 'process.exit(0)'] }
      };
      const out = { write: jest.fn(() => true) };
      const result = await spawnCommand(command, { out });

      expect(result).toMatchObject({
        id: 'cmd-pass',
        status: 'pass',
        exitCode: 0,
        signal: null
      });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('turns a pass into an error when flushing an unterminated output tail fails', async () => {
      const command = {
        id: 'cmd-tail',
        run: { cmd: process.execPath, args: ['-e', 'process.stdout.write("no trailing newline")'] }
      };
      const out = { write: jest.fn(() => { throw new Error('sink closed'); }), once: jest.fn() };
      const result = await spawnCommand(command, { out });

      expect(result).toMatchObject({ id: 'cmd-tail', status: 'error', exitCode: 0 });
      expect(result.error.message).toBe('sink closed');
    });

    it('returns fail with exitCode 3 on exit 3', async () => {
      const command = {
        id: 'cmd-fail',
        run: { cmd: process.execPath, args: ['-e', 'process.exit(3)'] }
      };
      const out = { write: jest.fn(() => true) };
      const result = await spawnCommand(command, { out });

      expect(result).toMatchObject({
        id: 'cmd-fail',
        status: 'fail',
        exitCode: 3,
        signal: null
      });
    });

    it('returns fail with signal when killed by SIGTERM', async () => {
      const command = {
        id: 'cmd-sigterm',
        run: { cmd: process.execPath, args: ['-e', 'process.kill(process.pid, "SIGTERM")'] }
      };
      const out = { write: jest.fn(() => true) };
      const result = await spawnCommand(command, { out });

      expect(result).toMatchObject({
        id: 'cmd-sigterm',
        status: 'fail',
        signal: 'SIGTERM'
      });
    });

    it('returns status error on missing executable', async () => {
      const command = {
        id: 'cmd-missing',
        run: { cmd: '__nonexistent_executable_12345__', args: [] }
      };
      const out = { write: jest.fn(() => true) };
      const result = await spawnCommand(command, { out });

      expect(result).toMatchObject({
        id: 'cmd-missing',
        status: 'error',
        signal: null
      });
      expect(result.error).toBeDefined();
      expect(result.error.code).toBe('ENOENT');
    });

    it('prefixes stdout and stderr output with [id] ', async () => {
      const chunks = [];
      const out = { write: chunk => { chunks.push(chunk); return true; } };
      const command = {
        id: 'cmd-prefix',
        run: {
          cmd: process.execPath,
          args: ['-e', 'console.log("standard out"); console.error("standard err");']
        }
      };
      const result = await spawnCommand(command, { out });

      expect(result.status).toBe('pass');
      const combined = chunks.join('');
      expect(combined).toContain('[cmd-prefix] standard out\n');
      expect(combined).toContain('[cmd-prefix] standard err\n');
    });

    it('does not pipe output when inherit is true', async () => {
      const chunks = [];
      const out = { write: chunk => { chunks.push(chunk); return true; } };
      const command = {
        id: 'cmd-inherit',
        run: { cmd: process.execPath, args: ['-e', 'console.log("inherited");'] }
      };
      const result = await spawnCommand(command, { out, inherit: true });

      expect(result.status).toBe('pass');
      expect(chunks).toHaveLength(0);
    });
  });
});

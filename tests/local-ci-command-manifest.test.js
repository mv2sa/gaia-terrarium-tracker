'use strict';

const manifest = require('../scripts/local-ci/command-manifest');

describe('local-ci command-manifest', () => {
  describe('STAGE_ORDER', () => {
    it('lists the seven canonical stages in the designed order', () => {
      expect(manifest.STAGE_ORDER).toEqual(['structure', 'lint', 'node', 'frontend', 'python', 'browser', 'visual']);
    });
  });

  describe('commandsForStage', () => {
    it('returns the commands for every real stage', () => {
      for (const stage of manifest.STAGE_ORDER) {
        const commands = manifest.commandsForStage(stage);
        expect(Array.isArray(commands)).toBe(true);
        expect(commands.length).toBeGreaterThan(0);
        commands.forEach(command => expect(command.stage).toBe(stage));
      }
    });

    it('throws a clear error for an unknown stage', () => {
      expect(() => manifest.commandsForStage('bogus')).toThrow(/Unknown stage: bogus/);
    });
  });

  describe('isBlocking / blockingCommandsForStage', () => {
    it('treats commands as blocking unless explicitly marked blocking: false', () => {
      expect(manifest.isBlocking({ id: 'x' })).toBe(true);
      expect(manifest.isBlocking({ id: 'x', blocking: false })).toBe(false);
      expect(manifest.isBlocking({ id: 'x', blocking: true })).toBe(true);
    });

    it('includes all four visual commands including settings in the blocking stage with isolated outputs', () => {
      const blocking = manifest.blockingCommandsForStage('visual');
      expect(blocking).toEqual(manifest.commandsForStage('visual'));
      expect(blocking).toHaveLength(4);
      expect(blocking.map(command => command.id)).toEqual([
        'test-visual', 'test-arcadia-visual', 'test-evergreen-visual', 'test-settings-visual'
      ]);
      for (const command of blocking) {
        expect(manifest.visualOutput(command.id)).toBe(`test-results/${command.id}`);
        expect(command.run.args).toContain('--workers=1');
        expect(command.run.args).toContain(`--output=test-results/${command.id}`);
      }
      expect(manifest.visualOutput('test-smoke')).toBeNull();
      expect(blocking.find(command => command.id === 'test-settings-visual').run.args).toEqual([
        '--no-install', 'playwright', 'test', '--config=playwright.settings-visual.config.js',
        '--workers=1', '--output=test-results/test-settings-visual'
      ]);
    });

    it('includes every lint command in blockingCommandsForStage("lint")', () => {
      const blocking = manifest.blockingCommandsForStage('lint');
      expect(blocking.length).toBe(manifest.commandsForStage('lint').length);
    });
  });

  describe('ALL_STAGE_COMMANDS', () => {
    it('flattens every stage in canonical order with no gaps', () => {
      const expectedLength = manifest.STAGE_ORDER.reduce((sum, stage) => sum + manifest.commandsForStage(stage).length, 0);
      expect(manifest.ALL_STAGE_COMMANDS.length).toBe(expectedLength);
      // The first command of each stage boundary should match commandsForStage(stage)[0].
      let cursor = 0;
      for (const stage of manifest.STAGE_ORDER) {
        expect(manifest.ALL_STAGE_COMMANDS[cursor]).toBe(manifest.commandsForStage(stage)[0]);
        cursor += manifest.commandsForStage(stage).length;
      }
    });
  });

  describe('command id uniqueness', () => {
    it('never reuses a command id across the whole manifest (stage + preflight + ci-only)', () => {
      const ids = manifest.ALL_MANIFEST_COMMANDS.map(command => command.id);
      expect(new Set(ids).size).toBe(ids.length);
    });
  });

  it('serializes exact executable policy with stable field order and explicit defaults', () => {
    const command = { id: 'fixture', stage: 'node', run: { cmd: 'node', args: ['--version'] } };
    expect(manifest.commandIdentity(command)).toBe('{"id":"fixture","stage":"node","run":{"cmd":"node","args":["--version"]},"blocking":true,"needsPythonPath":false,"needsSensorsEnv":false}');
    expect(JSON.parse(manifest.commandIdentity({ ...command, blocking: false, needsPythonPath: true, needsSensorsEnv: true })))
      .toEqual({ ...command, blocking: false, needsPythonPath: true, needsSensorsEnv: true });
  });

  describe('every stage/preflight command has a run spawn shape or is ci-only', () => {
    it('gives every stage command a {cmd, args} run descriptor', () => {
      for (const command of manifest.ALL_STAGE_COMMANDS) {
        expect(typeof command.run.cmd).toBe('string');
        expect(Array.isArray(command.run.args)).toBe(true);
      }
    });

    it('gives every preflight bootstrap command a {cmd, args} run descriptor', () => {
      for (const command of manifest.PREFLIGHT_BOOTSTRAP_COMMANDS) {
        expect(typeof command.run.cmd).toBe('string');
        expect(Array.isArray(command.run.args)).toBe(true);
      }
    });

    it('never gives a ci-only command a run descriptor (they are never spawned)', () => {
      for (const command of manifest.CI_ONLY_COMMANDS) {
        expect(command.run).toBeUndefined();
      }
    });
  });

  describe('manifestCommandLines', () => {
    it('includes every ciText, every extraCiTexts entry, and every ciLines entry', () => {
      const lines = manifest.manifestCommandLines();
      expect(lines).toContain('npm run check:design');
      expect(lines).toContain('npm run check:schema-versions');
      expect(lines).toContain('npm run check:test-hygiene');
      expect(lines).toContain('npm run test:coverage:python');
      // extraCiTexts entry (node-tests job's narrower vision-only pip install line).
      expect(lines).toContain('pip install -r vision/requirements.txt');
      // ciLines entry (the two-line hadolint bootstrap block has no single ciText).
      expect(lines).toContain('sudo chmod +x /usr/local/bin/hadolint');
    });

    it('never includes a raw shell-scaffolding line', () => {
      const lines = manifest.manifestCommandLines();
      expect(lines.some(line => line.startsWith('set '))).toBe(false);
    });
  });

  describe('browser stage local-only worker divergence', () => {
    it('adds worker flags to the spawned argv but not to the ci.yml parity text', () => {
      const smoke = manifest.commandsForStage('browser').find(command => command.id === 'test-smoke');
      expect(smoke.run.args).toEqual(expect.arrayContaining(['--', '--workers=6']));
      expect(smoke.ciText).toBe('npm run test:smoke');

      const arcadia = manifest.commandsForStage('browser').find(command => command.id === 'test-arcadia-browser');
      expect(arcadia.run.args).toEqual(expect.arrayContaining(['--', '--workers=1']));
      expect(arcadia.ciText).toBe('npm run test:arcadia:browser');
      const journeys = manifest.commandsForStage('browser').slice(1);
      expect(journeys.map(item => item.id)).toEqual([
        'test-arcadia-browser', 'test-evergreen-browser', 'test-evergreen-owner-browser'
      ]);
      for (const item of journeys) {
        expect(item.run.args.slice(2)).toEqual(['--', '--workers=1', `--output=test-results/${item.id}`]);
      }
    });
  });

  describe('visual stage blocking flag', () => {
    it('marks every visual command as blocking', () => {
      manifest.commandsForStage('visual').forEach(command => {
        expect(command.blocking).toBe(true);
      });
    });
  });

  it('runs the full Node corpus once without redundant subset or coverage invocations', () => {
    expect(manifest.commandsForStage('node').map(command => command.id)).toEqual(['test', 'test-reports-liveness']);
    expect(manifest.commandsForStage('structure').some(command => command.id === 'check-server-wiring')).toBe(false);
    expect(manifest.commandsForStage('python').filter(command => command.id === 'test-vision-pytest')).toHaveLength(1);
    const pkg = require('../package.json');
    expect(pkg.scripts.test).toBe('node scripts/local-ci/node-tests.js');
    expect(pkg.scripts['test:coverage:js']).toBe(pkg.scripts.test);
    for (const name of ['check:server-wiring', 'test:backup-restore', 'test:arcadia', 'test:vision']) {
      expect(pkg.scripts[name]).toContain('jest');
    }
    expect(pkg.devDependencies['istanbul-lib-coverage']).toBe('3.2.2');
  });

  it('retains representative focused suites in the full Jest corpus', () => {
    const fs = require('fs');
    const path = require('path');
    const { jest: config, scripts } = require('../package.json');
    const representatives = ['check:server-wiring', 'test:vision', 'test:backup-restore']
      .flatMap(name => scripts[name].match(/tests\/[\w/.-]+\.test\.js/g) || []);
    expect(representatives.length).toBeGreaterThan(20);
    expect(config.testMatch).toBeUndefined();
    expect(config.testRegex).toBeUndefined();
    const arcadia = fs.readdirSync(path.join(__dirname, 'arcadia')).filter(name => name.endsWith('.test.js'));
    expect(arcadia.length).toBeGreaterThan(0);
    representatives.push(...arcadia.map(name => `tests/arcadia/${name}`));
    for (const file of representatives) {
      expect(fs.existsSync(path.join(__dirname, '..', file))).toBe(true);
      expect(config.testPathIgnorePatterns.some(pattern => new RegExp(pattern).test(`/${file}`))).toBe(false);
    }
  });
});

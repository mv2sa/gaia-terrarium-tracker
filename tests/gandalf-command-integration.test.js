'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const manifest = require('../scripts/local-ci/command-manifest');
const pkg = require('../package.json');

describe('Gandalf Command Integration (package.json and command-manifest wiring)', () => {
  const root = path.resolve(__dirname, '..');

  describe('package.json script wiring', () => {
    const requiredScripts = {
      'preview:mirror': 'node scripts/mirror-server.js',
      'test:flake-hunt': 'node scripts/detect-flaky-tests.js',
      'check:test-hygiene': 'node scripts/check-test-hygiene.js',
      'check:schema-versions': 'node scripts/check-schema-versions.js',
      'report:data-versions': 'node scripts/report-data-versions.js',
      'export:portable-receipt': 'node scripts/local-ci/portable-receipt.js --export'
    };

    for (const [name, expectedCommand] of Object.entries(requiredScripts)) {
      it(`wires "${name}" to "${expectedCommand}"`, () => {
        expect(pkg.scripts[name]).toBe(expectedCommand);
      });
    }

    it('preserves existing aliases and test runners', () => {
      expect(pkg.scripts.test).toBe('node scripts/local-ci/node-tests.js');
      expect(pkg.scripts['test:coverage:js']).toBe('node scripts/local-ci/node-tests.js');
      expect(pkg.scripts['ci:all']).toBe('node scripts/local-ci.js all');
      expect(pkg.scripts['ci:structure']).toBe('node scripts/local-ci.js structure');
      expect(pkg.scripts['check:local-ci-parity']).toBe('node scripts/check-local-ci-parity.js');
    });
  });

  describe('command-manifest structure stage guards', () => {
    it('includes check-schema-versions in structure stage', () => {
      const structure = manifest.commandsForStage('structure');
      const cmd = structure.find(c => c.id === 'check-schema-versions');
      expect(cmd).toBeDefined();
      expect(cmd.stage).toBe('structure');
      expect(cmd.run).toEqual({ cmd: 'npm', args: ['run', 'check:schema-versions'] });
      expect(cmd.ciText).toBe('npm run check:schema-versions');
      expect(manifest.isBlocking(cmd)).toBe(true);
    });

    it('includes check-test-hygiene in structure stage', () => {
      const structure = manifest.commandsForStage('structure');
      const cmd = structure.find(c => c.id === 'check-test-hygiene');
      expect(cmd).toBeDefined();
      expect(cmd.stage).toBe('structure');
      expect(cmd.run).toEqual({ cmd: 'npm', args: ['run', 'check:test-hygiene'] });
      expect(cmd.ciText).toBe('npm run check:test-hygiene');
      expect(manifest.isBlocking(cmd)).toBe(true);
    });

    it('retains all blocking properties across structure commands', () => {
      const structure = manifest.commandsForStage('structure');
      for (const cmd of structure) {
        expect(cmd.blocking).not.toBe(false);
      }
    });
  });

  describe('script CLI compliance', () => {
    it('mirror-server prints usage on empty invocation or help', () => {
      const result = spawnSync('node', ['scripts/mirror-server.js'], { cwd: root, encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Commands: start/status/stop/reset');
      expect(result.stdout).toContain('start');
      expect(result.stdout).toContain('status');
      expect(result.stdout).toContain('stop');
      expect(result.stdout).toContain('reset');
    });

    it('detect-flaky-tests handles --help flag', () => {
      const result = spawnSync('node', ['scripts/detect-flaky-tests.js', '--help'], { cwd: root, encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Usage: node scripts/detect-flaky-tests.js');
      expect(result.stdout).toContain('--runs');
      expect(result.stdout).toContain('--seed');
      expect(result.stdout).toContain('--ledger-dir');
    });

    it('check-test-hygiene handles --help flag', () => {
      const result = spawnSync('node', ['scripts/check-test-hygiene.js', '--help'], { cwd: root, encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Usage: node scripts/check-test-hygiene.js');
      expect(result.stdout).toContain('Checks for test hygiene hazards');
    });

    it('check-schema-versions handles --help flag and passes on clean registry', () => {
      const helpResult = spawnSync('node', ['scripts/check-schema-versions.js', '--help'], { cwd: root, encoding: 'utf8' });
      expect(helpResult.status).toBe(0);
      expect(helpResult.stdout).toContain('Usage: node scripts/check-schema-versions.js');

      const runResult = spawnSync('node', ['scripts/check-schema-versions.js'], { cwd: root, encoding: 'utf8' });
      expect(runResult.status).toBe(0);
      expect(runResult.stdout).toContain('Schema version policy clean');
    });

    it('report-data-versions enforces read-only mode against write flags', () => {
      const writeResult = spawnSync('node', ['scripts/report-data-versions.js', '--write'], { cwd: root, encoding: 'utf8' });
      expect(writeResult.status).toBe(1);
      expect(writeResult.stderr).toContain('INSPECTION_FAILED');
    });

    it('portable-receipt CLI reports usage when invoked without valid arguments', () => {
      const result = spawnSync('node', ['scripts/local-ci/portable-receipt.js'], { cwd: root, encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Usage: node scripts/local-ci/portable-receipt.js --export');
    });
  });

  describe('flake ledger integration status', () => {
    it('confirms flake-ledger module exists and is loaded by detect-flaky-tests', () => {
      const ledgerPath = path.join(root, 'scripts/local-ci/flake-ledger.js');
      expect(fs.existsSync(ledgerPath)).toBe(true);

      const detectSource = fs.readFileSync(path.join(root, 'scripts/detect-flaky-tests.js'), 'utf8');
      expect(detectSource).toContain("require('./local-ci/flake-ledger')");
    });
  });
});

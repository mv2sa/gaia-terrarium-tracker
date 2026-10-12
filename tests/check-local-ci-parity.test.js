'use strict';

const { checkParity, main } = require('../scripts/check-local-ci-parity');

describe('check-local-ci-parity', () => {
  describe('checkParity', () => {
    it('is ok when every workflow command line has a matching manifest entry and vice versa', () => {
      const { manifestCommandLines } = require('../scripts/local-ci/command-manifest');
      // Build a synthetic workflow whose only run: lines are exactly the manifest's own lines, so
      // this test never depends on hand-copying real ci.yml text into the test file.
      const lines = manifestCommandLines();
      const workflowText = lines.map(line => `      - run: ${line}`).join('\n');
      const readFileImpl = jest.fn(() => workflowText);
      const result = checkParity({ readFileImpl });
      expect(result).toEqual({ ok: true, missingFromManifest: [], missingFromWorkflow: [], countMismatches: [], policyErrors: [] });
    });

    it('reports a workflow command with no manifest entry as missingFromManifest', () => {
      const readFileImpl = () => '      - run: echo this-command-does-not-exist-in-the-manifest';
      const { ok, missingFromManifest } = checkParity({ readFileImpl });
      expect(ok).toBe(false);
      expect(missingFromManifest).toEqual(['echo this-command-does-not-exist-in-the-manifest']);
    });

    it('reports a manifest command with no workflow line as missingFromWorkflow', () => {
      const readFileImpl = () => ''; // an empty workflow has none of the manifest's commands
      const { ok, missingFromWorkflow } = checkParity({ readFileImpl });
      expect(ok).toBe(false);
      expect(missingFromWorkflow.length).toBeGreaterThan(0);
    });

    it('passes readFileImpl the resolved workflow path', () => {
      const readFileImpl = jest.fn(() => '');
      checkParity({ workflowPath: '/fake/ci.yml', readFileImpl });
      expect(readFileImpl).toHaveBeenCalledWith('/fake/ci.yml');
    });
  });

  describe('main', () => {
    it('logs a success message and exits 0 when parity holds', () => {
      const { manifestCommandLines } = require('../scripts/local-ci/command-manifest');
      const workflowText = manifestCommandLines()
        .map(line => `      - run: ${line}`)
        .join('\n');
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      main({ logger, exit, readFileImpl: () => workflowText });
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('parity guard passed'));
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('logs actionable, itemized errors and exits 1 when parity fails on both sides', () => {
      const logger = { log: jest.fn(), error: jest.fn() };
      const exit = jest.fn();
      main({ logger, exit, readFileImpl: () => '      - run: echo unknown-to-manifest' });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('parity guard FAILED'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('echo unknown-to-manifest'));
      expect(logger.log).not.toHaveBeenCalled();
    });
  });

  describe('against the real .github/workflows/ci.yml on disk', () => {
    it('passes with zero real-file mismatches (the actual guard this repository runs)', () => {
      const result = checkParity();
      expect(result).toEqual({ ok: true, missingFromManifest: [], missingFromWorkflow: [], countMismatches: [], policyErrors: [] });
    });

    it('enforces check:evergreen-rename is present in both command manifest structure stage and ci.yml workflow', () => {
      const { commandsForStage, manifestCommandLines } = require('../scripts/local-ci/command-manifest');
      const { extractMeaningfulCommandLines } = require('../scripts/local-ci/workflow-run-steps');
      const fs = require('fs');
      const path = require('path');

      const structureCommands = commandsForStage('structure');
      const evergreenCmd = structureCommands.find(c => c.id === 'check-evergreen-rename');
      expect(evergreenCmd).toEqual({
        id: 'check-evergreen-rename',
        stage: 'structure',
        run: { cmd: 'npm', args: ['run', 'check:evergreen-rename'] },
        ciText: 'npm run check:evergreen-rename'
      });

      expect(manifestCommandLines()).toContain('npm run check:evergreen-rename');

      const realYaml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
      const ciLines = extractMeaningfulCommandLines(realYaml);
      expect(ciLines).toContain('npm run check:evergreen-rename');
    });
  });

  describe('blocking command multiset regressions', () => {
    const fs = require('fs');
    const path = require('path');
    const workflow = () => fs.readFileSync(path.join(__dirname, '../.github/workflows/ci.yml'), 'utf8');
    it('rejects an extra validation invocation instead of deduplicating it', () => {
      const result = checkParity({ readFileImpl: () => workflow().replace('      - run: npm test', '      - run: npm test\n      - run: npm test') });
      expect(result.ok).toBe(false);
      expect(result.countMismatches).toContain('npm test: expected 1, found 2');
    });
    it('accounts for dependency installs in separate jobs, with exact counts', () => {
      const result = checkParity({ readFileImpl: () => workflow().replace('      - run: npm ci\n', '') });
      expect(result.ok).toBe(false);
      expect(result.countMismatches).toContain('npm ci: expected 3, found 2');
    });
    it.each(['if: false', 'if: always()', 'continue-on-error: true', 'continue-on-error: ${{ true }}'])('rejects step policy %s', policy => {
      const result = checkParity({ readFileImpl: () => workflow().replace('      - run: npm test', `      - run: npm test\n        ${policy}`) });
      expect(result.ok).toBe(false);
      expect(result.policyErrors).toHaveLength(1);
    });
    it.each(['if: false', 'continue-on-error: true'])('rejects job policy %s', policy => {
      const result = checkParity({ readFileImpl: () => workflow().replace('  node-tests:', `  node-tests:\n    ${policy}`) });
      expect(result.ok).toBe(false);
      expect(result.policyErrors.length).toBeGreaterThan(0);
    });
    it.each(['if: false', 'continue-on-error: true'])('rejects trailing job policy %s after steps', policy => {
      const text = workflow().replace('  visual-regression:', `    ${policy}\n\n  visual-regression:`);
      const result = checkParity({ readFileImpl: () => text });
      expect(result.ok).toBe(false);
      expect(result.policyErrors.some(error => error.startsWith('npm test:'))).toBe(true);
    });
    it.each(['if: false', 'continue-on-error: true'])('rejects final job policy %s at EOF', policy => {
      const result = checkParity({ readFileImpl: () => `${workflow()}\n    ${policy}\n` });
      expect(result.ok).toBe(false);
      expect(result.policyErrors.some(error => error.startsWith('npm run lint:docker:'))).toBe(true);
    });
    it.each(['exit 0\n          npm test', 'npm test\n          exit 0', 'set +e\n          npm test', 'if false; then\n          npm test\n          fi'])('rejects shell bypass %s', shell => {
      const result = checkParity({ readFileImpl: () => workflow().replace('      - run: npm test', `      - run: |\n          ${shell}`) });
      expect(result.ok).toBe(false);
    });
    it.each(['visual-tests', 'arcadia-visual-tests', 'evergreen-visual-tests'])('keeps %s blocking and covered by failure artifact upload', id => {
      const text = workflow();
      expect(text).toContain(`steps.${id}.outcome == 'failure'`);
      expect(text).toContain('if: failure() &&');
      const result = checkParity({ readFileImpl: () => text.replace(`      - id: ${id}`, `      - id: ${id}\n        continue-on-error: true`) });
      expect(result.ok).toBe(false);
      expect(result.policyErrors).toHaveLength(1);
    });
  });
});

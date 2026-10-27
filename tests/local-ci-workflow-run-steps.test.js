'use strict';

const { extractRunSteps, extractMeaningfulCommandLines } = require('../scripts/local-ci/workflow-run-steps');

describe('local-ci workflow-run-steps', () => {
  describe('extractRunSteps', () => {
    it('extracts an inline `- run: <command>` list-item step', () => {
      const yaml = ['jobs:', '  x:', '    steps:', '      - run: npm run check:design'].join('\n');
      expect(extractRunSteps(yaml)).toEqual([{ lineNumber: 4, lines: ['npm run check:design'] }]);
    });

    it('extracts a `run:` sibling key after `- id:`/`- if:`, at the same indentation', () => {
      const yaml = ['      - id: my-step', '        if: always()', '        run: npm run check:size'].join('\n');
      expect(extractRunSteps(yaml)).toEqual([{ lineNumber: 3, lines: ['npm run check:size'] }]);
    });

    it('extracts a multi-line block-scalar (`run: |`) step as one entry per non-blank line', () => {
      const yaml = ['      - name: multi', '        run: |', '          echo one', '          echo two', '      - run: echo three'].join('\n');
      const steps = extractRunSteps(yaml);
      expect(steps).toEqual([
        { lineNumber: 2, lines: ['echo one', 'echo two'] },
        { lineNumber: 5, lines: ['echo three'] }
      ]);
    });

    it('stops a block scalar at the next line whose indentation is <= the run: key indentation', () => {
      const yaml = ['      - run: |', '          echo inside', '      - name: next step', '        run: echo after'].join('\n');
      const steps = extractRunSteps(yaml);
      expect(steps).toHaveLength(2);
      expect(steps[0].lines).toEqual(['echo inside']);
      expect(steps[1].lines).toEqual(['echo after']);
    });

    it('unwraps a fully-matched pair of quotes around an inline command', () => {
      const yaml = '      - run: "npm run check:design"';
      expect(extractRunSteps(yaml)).toEqual([{ lineNumber: 1, lines: ['npm run check:design'] }]);
    });

    it('strips a trailing inline comment from an inline command', () => {
      const yaml = '      - run: pip install ruff==0.15.21 # pinned for reproducibility';
      expect(extractRunSteps(yaml)).toEqual([{ lineNumber: 1, lines: ['pip install ruff==0.15.21'] }]);
    });

    it('does not strip a `#` that appears inside quotes (never truncates a legitimate shell command)', () => {
      const yaml = String.raw`      - run: python3 -c "import cv2  # noqa: F401"`;
      const [step] = extractRunSteps(yaml);
      expect(step.lines[0]).toContain('# noqa: F401');
    });

    it('handles Windows-style CRLF line endings the same as LF', () => {
      const yaml = ['      - run: npm test', '      - run: npm run lint:js'].join('\r\n');
      expect(extractRunSteps(yaml)).toHaveLength(2);
    });

    it('returns no steps for a workflow with no run: keys at all', () => {
      const yaml = ['jobs:', '  x:', '    steps:', '      - uses: actions/checkout@v4'].join('\n');
      expect(extractRunSteps(yaml)).toEqual([]);
    });
  });

  describe('extractMeaningfulCommandLines', () => {
    it('drops blank lines, comment-only lines, and known shell-scaffolding lines from a block', () => {
      const yaml = [
        '      - run: |',
        '          set -e',
        '          # a comment',
        '',
        '          npm run check:baseline',
        '          status=$?',
        '          exit $status'
      ].join('\n');
      expect(extractMeaningfulCommandLines(yaml)).toEqual(['npm run check:baseline']);
    });

    it('drops the rm -rf .local-ci-tmp/vision-pytest scaffolding line specifically', () => {
      const yaml = ['      - run: |', '          rm -rf .local-ci-tmp/vision-pytest', '          mkdir -p .local-ci-tmp', '          python3 -m pytest vision/tests'].join('\n');
      expect(extractMeaningfulCommandLines(yaml)).toEqual(['python3 -m pytest vision/tests']);
    });

    it('flattens multiple steps (inline and block) into one ordered array', () => {
      const yaml = ['      - run: npm run check:design', '      - run: |', '          echo one', '          echo two'].join('\n');
      expect(extractMeaningfulCommandLines(yaml)).toEqual(['npm run check:design', 'echo one', 'echo two']);
    });
  });

  describe('parity with the real .github/workflows/ci.yml', () => {
    it('extracts a non-empty, comment-free, scaffold-free set of command lines from the real workflow file', () => {
      const fs = require('fs');
      const path = require('path');
      const realYaml = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'ci.yml'), 'utf8');
      const lines = extractMeaningfulCommandLines(realYaml);
      expect(lines.length).toBeGreaterThanOrEqual(1);
      expect(lines).toContain('node scripts/local-ci/portable-receipt.js --verify');
      lines.forEach(line => {
        expect(line.trim()).not.toBe('');
        expect(line.startsWith('#')).toBe(false);
      });
    });
  });
});

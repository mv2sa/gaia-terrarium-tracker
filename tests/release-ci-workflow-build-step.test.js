'use strict';

const fs = require('fs');
const path = require('path');
const { extractBuildStepWithLines } = require('../scripts/release-ci/workflow-build-step');
const { BUILD_PARAMETERS, workflowLines } = require('../scripts/release-ci/command-manifest');
const { OLD_IMAGE_REPOSITORY, GAIA_IMAGE_REPOSITORY } = require('../lib/image-repository-policy');

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'release-ci');

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

describe('release-ci/workflow-build-step', () => {
  describe('extractBuildStepWithLines — valid fixture', () => {
    it('extracts every manifest workflowLine from the valid fixture', () => {
      const yaml = readFixture('valid-workflow.yml');
      const result = extractBuildStepWithLines(yaml);
      expect(result).not.toBeNull();
      const expected = workflowLines();
      for (const line of expected) {
        expect(result).toContain(line);
      }
    });

    it('extracts exactly the expected number of lines (no extras)', () => {
      const yaml = readFixture('valid-workflow.yml');
      const result = extractBuildStepWithLines(yaml);
      expect(result).toHaveLength(BUILD_PARAMETERS.length);
    });

    it('handles CRLF line endings in the valid fixture', () => {
      const yaml = readFixture('valid-workflow.yml').replace(/\n/g, '\r\n');
      const result = extractBuildStepWithLines(yaml);
      expect(result).not.toBeNull();
      expect(result).toHaveLength(BUILD_PARAMETERS.length);
    });

    it('extracts every manifest workflowLine for gaia selector when tag uses gaia repository', () => {
      const yaml = readFixture('valid-workflow.yml').replace(OLD_IMAGE_REPOSITORY, GAIA_IMAGE_REPOSITORY);
      const result = extractBuildStepWithLines(yaml);
      expect(result).not.toBeNull();
      const expected = workflowLines('gaia');
      for (const line of expected) {
        expect(result).toContain(line);
      }
      expect(result).toHaveLength(expected.length);
    });
  });

  describe('extractBuildStepWithLines — drift fixtures', () => {
    it('detects missing sbom line in the drift-workflow-missing-sbom fixture', () => {
      const yaml = readFixture('drift-workflow-missing-sbom.yml');
      const result = extractBuildStepWithLines(yaml);
      expect(result).not.toBeNull();
      expect(result).not.toContain('sbom: true');
    });

    it('detects extra cache-from line in the drift-workflow-extra-cache fixture', () => {
      const yaml = readFixture('drift-workflow-extra-cache.yml');
      const result = extractBuildStepWithLines(yaml);
      expect(result).not.toBeNull();
      expect(result).toContain('cache-from: type=gha');
      expect(result.length).toBe(BUILD_PARAMETERS.length + 1);
    });
  });

  describe('extractBuildStepWithLines — malformed fixtures', () => {
    it('returns null when no build-push-action step exists', () => {
      const yaml = readFixture('malformed-no-build-step.yml');
      expect(extractBuildStepWithLines(yaml)).toBeNull();
    });

    it('returns null when build-push-action has no with: block', () => {
      const yaml = readFixture('malformed-no-with-block.yml');
      expect(extractBuildStepWithLines(yaml)).toBeNull();
    });
  });

  describe('extractBuildStepWithLines — edge cases', () => {
    it('returns null for non-string input', () => {
      expect(extractBuildStepWithLines(undefined)).toBeNull();
      expect(extractBuildStepWithLines(null)).toBeNull();
      expect(extractBuildStepWithLines(42)).toBeNull();
    });

    it('returns null for an empty string', () => {
      expect(extractBuildStepWithLines('')).toBeNull();
    });

    it('returns null when uses: is at EOF with no following lines', () => {
      const yaml = '      - uses: docker/build-push-action@v7';
      expect(extractBuildStepWithLines(yaml)).toBeNull();
    });

    it('handles a with: block that has only blank lines (returns empty array)', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '        with:',
        '',
        '      - run: echo done'
      ].join('\n');
      const result = extractBuildStepWithLines(yaml);
      expect(result).toEqual([]);
    });

    it('handles sibling-key form (uses: on its own line after - id:)', () => {
      const yaml = [
        '      - id: build',
        '        uses: docker/build-push-action@v7',
        '        with:',
        '          context: .',
        '          push: true'
      ].join('\n');
      const result = extractBuildStepWithLines(yaml);
      expect(result).toEqual(['context: .', 'push: true']);
    });

    it('skips non-blank sibling keys between uses: and with:', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '        id: build',
        '        with:',
        '          context: .'
      ].join('\n');
      const result = extractBuildStepWithLines(yaml);
      expect(result).toEqual(['context: .']);
    });

    it('stops collecting at a new step marker', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '        with:',
        '          context: .',
        '      - run: echo next-step'
      ].join('\n');
      const result = extractBuildStepWithLines(yaml);
      expect(result).toEqual(['context: .']);
    });

    it('skips non-mapping lines inside the with: block', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '        with:',
        '          context: .',
        '          # this is a comment that does not match key: value',
        '          push: true'
      ].join('\n');
      const result = extractBuildStepWithLines(yaml);
      expect(result).toEqual(['context: .', 'push: true']);
    });

    it('returns empty array when with: block ends at indentation boundary', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '        with:',
        '    other-key: outside'
      ].join('\n');
      const result = extractBuildStepWithLines(yaml);
      expect(result).toEqual([]);
    });

    it('returns null when uses: is followed only by blank lines until EOF', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '',
        ''
      ].join('\n');
      expect(extractBuildStepWithLines(yaml)).toBeNull();
    });

    it('returns null when a new step follows uses: before with: appears', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '      - run: echo next step'
      ].join('\n');
      expect(extractBuildStepWithLines(yaml)).toBeNull();
    });

    it('returns null when a same-indent line follows uses: before with: appears', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '      something-else: at same indent'
      ].join('\n');
      expect(extractBuildStepWithLines(yaml)).toBeNull();
    });

    it('collects block-scalar lines that terminate at indentation boundary', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '        with:',
        '          build-args: |',
        '            FOO=bar',
        '            BAZ=qux',
        '          push: true'
      ].join('\n');
      const result = extractBuildStepWithLines(yaml);
      expect(result).toEqual(['FOO=bar', 'BAZ=qux', 'push: true']);
    });

    it('handles block-scalar lines with blank lines interspersed', () => {
      const yaml = [
        '      - uses: docker/build-push-action@v7',
        '        with:',
        '          build-args: |',
        '            FOO=bar',
        '',
        '            BAZ=qux',
        '          push: true'
      ].join('\n');
      const result = extractBuildStepWithLines(yaml);
      expect(result).toEqual(['FOO=bar', 'BAZ=qux', 'push: true']);
    });
  });
});

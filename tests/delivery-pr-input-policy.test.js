'use strict';

const {
  DISPOSITION_CODES,
  normalizePrTitle,
  validatePrIssueDisposition,
  parseReference
} = require('../scripts/delivery/pr-input-policy');

describe('delivery pr-input-policy', () => {
  test.each(['#9007199254740992', 'owner/repo#9007199254740992', 'https://github.com/owner/repo/issues/9007199254740992'])
  ('refuses unsafe issue-number identity %s', reference => {
    expect(parseReference(reference, 'owner/repo')).toBeNull();
  });
  describe('normalizePrTitle', () => {
    test('accepts clean single-line title without newline', () => {
      const title = 'feat: add independent leaf helpers';
      expect(normalizePrTitle(title)).toBe(title);
    });

    test('accepts exactly one terminal LF and strips it', () => {
      const title = 'fix: correct edge case in parsing\n';
      expect(normalizePrTitle(title)).toBe('fix: correct edge case in parsing');
    });

    test('accepts exactly one terminal CRLF and strips it', () => {
      const title = 'chore: update release metadata\r\n';
      expect(normalizePrTitle(title)).toBe('chore: update release metadata');
    });

    test('rejects embedded LF or CRLF inside title', () => {
      expect(() => normalizePrTitle('feat: line 1\nline 2')).toThrow(/embedded/);
      expect(() => normalizePrTitle('feat: line 1\nline 2\n')).toThrow(/embedded/);
      expect(() => normalizePrTitle('feat: line 1\r\nline 2')).toThrow(/embedded/);
      expect(() => normalizePrTitle('feat: line 1\r\nline 2\r\n')).toThrow(/embedded/);
      expect(() => normalizePrTitle('feat: line 1\rline 2')).toThrow(/embedded/);
    });

    test('rejects multiple newlines', () => {
      expect(() => normalizePrTitle('feat: title\n\n')).toThrow(/embedded/);
      expect(() => normalizePrTitle('feat: title\r\n\r\n')).toThrow(/embedded/);
      expect(() => normalizePrTitle('\n\n')).toThrow();
    });

    test('rejects empty and whitespace-only titles', () => {
      expect(() => normalizePrTitle('')).toThrow(/empty/);
      expect(() => normalizePrTitle('   ')).toThrow(/empty/);
      expect(() => normalizePrTitle('\n')).toThrow(/empty/);
      expect(() => normalizePrTitle('\r\n')).toThrow(/empty/);
      expect(() => normalizePrTitle('   \n')).toThrow(/empty/);
    });

    test('rejects control characters', () => {
      expect(() => normalizePrTitle('feat: bad\x00char')).toThrow(/control/);
      expect(() => normalizePrTitle('feat: bad\x07bell')).toThrow(/control/);
      expect(() => normalizePrTitle('feat: bad\x1Besc')).toThrow(/control/);
      expect(() => normalizePrTitle('feat: bad\x7Fdel')).toThrow(/control/);
    });

    test('enforces 256 character maximum limit', () => {
      const exact256 = 'a'.repeat(256);
      expect(normalizePrTitle(exact256)).toBe(exact256);
      expect(normalizePrTitle(exact256 + '\n')).toBe(exact256);

      const tooLong = 'a'.repeat(257);
      expect(() => normalizePrTitle(tooLong)).toThrow(/exceed 256/);
    });

    test('rejects non-string input', () => {
      expect(() => normalizePrTitle(null)).toThrow(TypeError);
      expect(() => normalizePrTitle(12345)).toThrow(TypeError);
      expect(() => normalizePrTitle({})).toThrow(TypeError);
    });

    test('preserves PR body bytes without alteration', () => {
      const rawBody = Buffer.from('Description with \r\n multiple lines and exact bytes #123');
      const cloned = Buffer.from(rawBody);
      const title = normalizePrTitle('valid title\n');
      expect(title).toBe('valid title');
      expect(rawBody.equals(cloned)).toBe(true);
    });
  });

  describe('validatePrIssueDisposition', () => {
    test('accepts body without any closing keywords or issue references', () => {
      const body = 'Refactored internal logic without touching issues.';
      const res = validatePrIssueDisposition({ body });
      expect(res).toEqual({
        ok: true,
        code: DISPOSITION_CODES.VALID,
        closingReferences: [],
        keepOpenReferences: []
      });
    });

    test('allows ordinary references such as Keep #983 open', () => {
      const body = 'This pull request addresses partial fixes. Keep #983 open for future work.';
      const res = validatePrIssueDisposition({ body, disposition: { keepOpen: ['#983'] } });
      expect(res).toEqual({
        ok: true,
        code: DISPOSITION_CODES.VALID,
        closingReferences: [],
        keepOpenReferences: ['#983']
      });
    });

    test('allows references with non-closing verbs such as See #983 or Related to #983', () => {
      const body = 'Related to #983 and see also https://github.com/owner/repo/issues/456';
      const res = validatePrIssueDisposition({ body });
      expect(res).toEqual({
        ok: true,
        code: DISPOSITION_CODES.VALID,
        closingReferences: [],
        keepOpenReferences: []
      });
    });

    test('rejects negated closing keyword Do not close #983 because GitHub parses it as closing', () => {
      const body = 'Important note: Do not close #983 with this commit!';
      const res = validatePrIssueDisposition({ body });
      expect(res.ok).toBe(false);
      expect(res.code).toBe(DISPOSITION_CODES.UNAUTHORIZED_CLOSING_DIRECTIVE);
    });

    test('rejects natural-language negation variants with closing keywords absent explicit permission', () => {
      const variants = [
        'Please do not fix #983 yet',
        'Will not resolve #983 in this PR',
        'Do not closed: #983',
        'Should not closes https://github.com/owner/repo/issues/983'
      ];
      for (const body of variants) {
        const res = validatePrIssueDisposition({ body });
        expect(res.ok).toBe(false);
        expect(res.code).toBe(DISPOSITION_CODES.UNAUTHORIZED_CLOSING_DIRECTIVE);
      }
    });

    test('authorizes closing directives when explicitly authorized in disposition.close', () => {
      const body = 'Implementation complete. Fixes #983 and resolves owner/repo#984.';
      const disposition = {
        close: ['#983', 'owner/repo#984']
      };
      const res = validatePrIssueDisposition({ body, disposition });
      expect(res.ok).toBe(true);
      expect(res.code).toBe(DISPOSITION_CODES.VALID);
      expect(res.closingReferences).toEqual(['#983', 'owner/repo#984']);
    });

    test('refuses cross-repo unqualified authorization (close: [#983] does not authorize other/repo#983)', () => {
      const body = 'Fixes other/repo#983';
      // Without repository binding
      const resWithoutRepo = validatePrIssueDisposition({
        body,
        disposition: { close: ['#983'] }
      });
      expect(resWithoutRepo.ok).toBe(false);
      expect(resWithoutRepo.code).toBe(DISPOSITION_CODES.UNAUTHORIZED_CLOSING_DIRECTIVE);

      // With current repository bound to my/repo
      const resWithRepo = validatePrIssueDisposition({
        body,
        disposition: { close: ['#983'] },
        repository: 'my/repo'
      });
      expect(resWithRepo.ok).toBe(false);
      expect(resWithRepo.code).toBe(DISPOSITION_CODES.UNAUTHORIZED_CLOSING_DIRECTIVE);
    });

    test('rejects leading zero or zero issue references in disposition', () => {
      expect(validatePrIssueDisposition({ body: 'clean', disposition: { close: ['#0123'] } }).code).toBe(
        DISPOSITION_CODES.INVALID_REFERENCE_FORMAT
      );
      expect(validatePrIssueDisposition({ body: 'clean', disposition: { close: ['#0'] } }).code).toBe(
        DISPOSITION_CODES.INVALID_REFERENCE_FORMAT
      );
      expect(validatePrIssueDisposition({ body: 'clean', disposition: { close: ['0'] } }).code).toBe(
        DISPOSITION_CODES.INVALID_REFERENCE_FORMAT
      );
      expect(validatePrIssueDisposition({ body: 'clean', disposition: { close: ['owner/repo#0'] } }).code).toBe(
        DISPOSITION_CODES.INVALID_REFERENCE_FORMAT
      );
    });

    test('handles multiple references following a single keyword (closes #101, #102 and #103)', () => {
      const body = 'Closes #101, #102 and #103';
      const res = validatePrIssueDisposition({
        body,
        disposition: { close: ['#101', '#102', '#103'] }
      });
      expect(res.ok).toBe(true);
      expect(res.code).toBe(DISPOSITION_CODES.VALID);
      expect(res.closingReferences).toEqual(['#101', '#102', '#103']);
    });

    test('rejects when closing keyword targets an issue in keepOpen', () => {
      const body = 'Do not close #983';
      const disposition = {
        keepOpen: ['#983']
      };
      const res = validatePrIssueDisposition({ body, disposition });
      expect(res.ok).toBe(false);
      expect(res.code).toBe(DISPOSITION_CODES.KEEP_OPEN_CLOSING_MATCH);
    });

    test('rejects overlaps between disposition close and keepOpen', () => {
      const disposition = {
        close: ['#983'],
        keepOpen: ['#983']
      };
      const res = validatePrIssueDisposition({ body: 'Some body text', disposition });
      expect(res.ok).toBe(false);
      expect(res.code).toBe(DISPOSITION_CODES.DISPOSITION_OVERLAP);
    });

    test('rejects oversized disposition lists and oversized bodies', () => {
      const oversizedClose = Array.from({ length: 101 }, (_, i) => `#${i + 1}`);
      const resList = validatePrIssueDisposition({
        body: 'clean',
        disposition: { close: oversizedClose }
      });
      expect(resList.ok).toBe(false);
      expect(resList.code).toBe(DISPOSITION_CODES.INVALID_DISPOSITION_SCHEMA);

      const oversizedBody = 'a'.repeat(1024 * 1024 + 1);
      const resBody = validatePrIssueDisposition({ body: oversizedBody });
      expect(resBody.ok).toBe(false);
      expect(resBody.code).toBe(DISPOSITION_CODES.INVALID_BODY);
    });

    test('rejects invalid disposition schema or extra properties', () => {
      expect(validatePrIssueDisposition({ body: 'test', disposition: 'not-an-object' }).code).toBe(
        DISPOSITION_CODES.INVALID_DISPOSITION_SCHEMA
      );
      expect(validatePrIssueDisposition({ body: 'test', disposition: [] }).code).toBe(
        DISPOSITION_CODES.INVALID_DISPOSITION_SCHEMA
      );
      expect(validatePrIssueDisposition({ body: 'test', disposition: { close: [], extra: 123 } }).code).toBe(
        DISPOSITION_CODES.INVALID_DISPOSITION_SCHEMA
      );
    });

    test('rejects non-string body', () => {
      expect(validatePrIssueDisposition({ body: 123 }).code).toBe(DISPOSITION_CODES.INVALID_BODY);
      expect(validatePrIssueDisposition({ body: null }).code).toBe(DISPOSITION_CODES.INVALID_BODY);
    });

    test('pure helper avoids echoing private body text or paths in failure return', () => {
      const privateBody = 'SECRET_TOKEN_DO_NOT_LEAK close #123 in /private/workspace/path';
      const res = validatePrIssueDisposition({ body: privateBody });
      expect(res.ok).toBe(false);
      expect(res.code).toBe(DISPOSITION_CODES.UNAUTHORIZED_CLOSING_DIRECTIVE);
      const json = JSON.stringify(res);
      expect(json).not.toContain('SECRET_TOKEN');
      expect(json).not.toContain('/private/workspace');
    });
  });
});

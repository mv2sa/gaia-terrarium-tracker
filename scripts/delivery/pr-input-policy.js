'use strict';

const { slug } = require('./source-state');

const DISPOSITION_CODES = Object.freeze({
  VALID: 'VALID',
  INVALID_BODY: 'INVALID_BODY',
  INVALID_DISPOSITION_SCHEMA: 'INVALID_DISPOSITION_SCHEMA',
  INVALID_REFERENCE_FORMAT: 'INVALID_REFERENCE_FORMAT',
  DISPOSITION_OVERLAP: 'DISPOSITION_OVERLAP',
  KEEP_OPEN_CLOSING_MATCH: 'KEEP_OPEN_CLOSING_MATCH',
  UNAUTHORIZED_CLOSING_DIRECTIVE: 'UNAUTHORIZED_CLOSING_DIRECTIVE'
});

const CLOSING_KEYWORDS = [
  'close', 'closes', 'closed',
  'fix', 'fixes', 'fixed',
  'resolve', 'resolves', 'resolved'
];

function normalizePrTitle(title) {
  if (typeof title !== 'string') {
    const err = new TypeError('PR title must be a string.');
    err.code = 'INVALID_TITLE_TYPE';
    throw err;
  }

  let normalized = title;
  if (normalized.endsWith('\r\n')) {
    normalized = normalized.slice(0, -2);
  } else if (normalized.endsWith('\n')) {
    normalized = normalized.slice(0, -1);
  }

  // Reject embedded newlines or carriage returns
  if (normalized.includes('\n') || normalized.includes('\r')) {
    const err = new Error('PR title must not contain embedded newlines.');
    err.code = 'EMBEDDED_NEWLINE';
    throw err;
  }

  // Reject empty or whitespace-only
  if (!normalized.trim()) {
    const err = new Error('PR title must not be empty.');
    err.code = 'EMPTY_TITLE';
    throw err;
  }

  // Reject control characters (0x00-0x1F, 0x7F)
  if (/[\x00-\x1F\x7F]/.test(normalized)) {
    const err = new Error('PR title must not contain control characters.');
    err.code = 'CONTROL_CHARACTERS';
    throw err;
  }

  // Reject over 256 characters
  if (normalized.length > 256) {
    const err = new Error('PR title must not exceed 256 characters.');
    err.code = 'TITLE_TOO_LONG';
    throw err;
  }

  return normalized;
}

function parseReference(refStr, currentRepo = null) {
  if (typeof refStr !== 'string' || refStr.length > 256) return null;
  const trimmed = refStr.trim();
  const number = /([0-9]+)$/.exec(trimmed)?.[1];
  if (!number || !Number.isSafeInteger(Number(number))) return null;

  // URL form: https://github.com/owner/repo/issues/123
  const urlMatch = /^https?:\/\/github\.com\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)\/issues\/([1-9]\d*)$/i.exec(trimmed);
  if (urlMatch) {
    const r = urlMatch[1].toLowerCase();
    if (!slug(r)) return null;
    return { repo: r, number: urlMatch[2], canonical: `${r}#${urlMatch[2]}` };
  }

  // Qualified form: owner/repo#123
  const repoMatch = /^([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)#([1-9]\d*)$/.exec(trimmed);
  if (repoMatch) {
    const r = repoMatch[1].toLowerCase();
    if (!slug(r)) return null;
    return { repo: r, number: repoMatch[2], canonical: `${r}#${repoMatch[2]}` };
  }

  // Unqualified hash form: #123 (strict positive integer, no leading zero)
  const hashMatch = /^#([1-9]\d*)$/.exec(trimmed);
  if (hashMatch) {
    const num = hashMatch[1];
    return {
      repo: currentRepo ? currentRepo.toLowerCase() : null,
      number: num,
      canonical: currentRepo ? `${currentRepo.toLowerCase()}#${num}` : `#${num}`
    };
  }

  // Plain integer form: 123 (in disposition only)
  const numMatch = /^([1-9]\d*)$/.exec(trimmed);
  if (numMatch) {
    const num = numMatch[1];
    return {
      repo: currentRepo ? currentRepo.toLowerCase() : null,
      number: num,
      canonical: currentRepo ? `${currentRepo.toLowerCase()}#${num}` : `#${num}`
    };
  }

  return null;
}

function refsMatch(a, b) {
  if (a.number !== b.number) return false;
  // If either has an unknown repository, do NOT wildcard match cross-repo
  if (!a.repo || !b.repo) {
    return a.repo === b.repo;
  }
  return a.repo === b.repo;
}

function extractClosingDirectives(body, currentRepo) {
  const directives = [];
  const keywordPattern = CLOSING_KEYWORDS.join('|');
  const pattern = new RegExp(`\\b(${keywordPattern})\\b(?:\\s*:\\s*|\\s+)`, 'gi');

  while (pattern.exec(body) !== null) {
    let cursor = pattern.lastIndex;
    const remaining = body.slice(cursor);
    const refSegmentRegex = /^(?:https?:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/issues\/\d+|[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+#\d+|#\d+)/i;
    let segMatch = refSegmentRegex.exec(remaining);

    while (segMatch) {
      const parsed = parseReference(segMatch[0], currentRepo);
      if (parsed) {
        directives.push(parsed);
      }
      cursor += segMatch[0].length;
      const nextSlice = body.slice(cursor);
      const sepMatch = /^(?:\s*,\s*|\s+and\s+)/i.exec(nextSlice);
      if (sepMatch) {
        cursor += sepMatch[0].length;
        segMatch = refSegmentRegex.exec(body.slice(cursor));
      } else {
        break;
      }
    }
  }
  return directives;
}

function validateDispositionStructure(disposition, currentRepo) {
  if (disposition === undefined || disposition === null) {
    return { ok: true, close: [], keepOpen: [] };
  }
  if (typeof disposition !== 'object' || Array.isArray(disposition)) {
    return { ok: false, code: DISPOSITION_CODES.INVALID_DISPOSITION_SCHEMA };
  }
  const allowed = ['close', 'keepOpen'];
  if (Object.keys(disposition).some(k => !allowed.includes(k))) {
    return { ok: false, code: DISPOSITION_CODES.INVALID_DISPOSITION_SCHEMA };
  }
  const close = disposition.close ?? [];
  const keepOpen = disposition.keepOpen ?? [];
  if (!Array.isArray(close) || !Array.isArray(keepOpen)) {
    return { ok: false, code: DISPOSITION_CODES.INVALID_DISPOSITION_SCHEMA };
  }
  if (close.length > 100 || keepOpen.length > 100) {
    return { ok: false, code: DISPOSITION_CODES.INVALID_DISPOSITION_SCHEMA };
  }

  const parsedClose = [];
  for (const item of close) {
    const parsed = parseReference(item, currentRepo);
    if (!parsed) return { ok: false, code: DISPOSITION_CODES.INVALID_REFERENCE_FORMAT };
    parsedClose.push(parsed);
  }

  const parsedKeepOpen = [];
  for (const item of keepOpen) {
    const parsed = parseReference(item, currentRepo);
    if (!parsed) return { ok: false, code: DISPOSITION_CODES.INVALID_REFERENCE_FORMAT };
    parsedKeepOpen.push(parsed);
  }

  // Reject overlaps between close and keepOpen
  for (const c of parsedClose) {
    for (const k of parsedKeepOpen) {
      if (refsMatch(c, k)) {
        return { ok: false, code: DISPOSITION_CODES.DISPOSITION_OVERLAP };
      }
    }
  }

  return { ok: true, close: parsedClose, keepOpen: parsedKeepOpen };
}

function validatePrIssueDisposition({ body, disposition, repository } = {}) {
  if (typeof body !== 'string' || Buffer.byteLength(body) > 1048576) {
    return { ok: false, code: DISPOSITION_CODES.INVALID_BODY };
  }

  let boundRepo = null;
  if (repository !== undefined && repository !== null) {
    if (typeof repository !== 'string' || !slug(repository)) {
      return { ok: false, code: DISPOSITION_CODES.INVALID_REFERENCE_FORMAT };
    }
    boundRepo = repository.toLowerCase();
  }

  const dispResult = validateDispositionStructure(disposition, boundRepo);
  if (!dispResult.ok) {
    return { ok: false, code: dispResult.code };
  }

  const { close: allowedClose, keepOpen: requestedKeepOpen } = dispResult;
  const detectedDirectives = extractClosingDirectives(body, boundRepo);

  for (const dir of detectedDirectives) {
    // 1. Any closing match for an issue in keepOpen is rejected
    if (requestedKeepOpen.some(k => refsMatch(dir, k))) {
      return { ok: false, code: DISPOSITION_CODES.KEEP_OPEN_CLOSING_MATCH };
    }

    // 2. Any closing keyword + ref anywhere must be explicitly authorized
    if (!allowedClose.some(c => refsMatch(dir, c))) {
      return { ok: false, code: DISPOSITION_CODES.UNAUTHORIZED_CLOSING_DIRECTIVE };
    }
  }

  return {
    ok: true,
    code: DISPOSITION_CODES.VALID,
    closingReferences: detectedDirectives.map(d => d.canonical),
    keepOpenReferences: requestedKeepOpen.map(k => k.canonical)
  };
}

module.exports = {
  DISPOSITION_CODES,
  normalizePrTitle,
  validatePrIssueDisposition,
  parseReference,
  refsMatch
};

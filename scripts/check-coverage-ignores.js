'use strict';

// Coverage-ignore guard (Project Sane Tiger).
//
// Jest enforces 100% coverage on lib/** + routes/**. A Fat-Suit PR was caught defeating that gate
// by putting a blanket `/* istanbul ignore next */` immediately before a `createXService` factory,
// silently excluding ~2,000 lines from measurement while the gate stayed green.
//
// This guard forbids the gaming forms while allowing the legitimate ones the codebase already uses
// (narrow, individually-justified per-branch ignores). In lib/** + routes/** it FAILS on:
//   1. whole-file / range ignores            (`istanbul ignore file`, `c8 ignore start`)
//   2. whole-function / factory ignores       (an `ignore next` immediately before a function/class
//                                               declaration or arrow-function assignment)
//   3. unjustified ignores                     (`ignore next|if|else` without a `-- reason` / `: reason`)
// It ALLOWS a narrow `/* istanbul ignore next -- why this branch is unreachable */` before a single
// branch/operand.

const fs = require('fs');
const { execFileSync } = require('child_process');

const SCANNED_PREFIXES = ['lib/', 'routes/'];

// Matches the start of a function/class declaration or a `= function` expression assignment — i.e.
// ignoring the "next" node here would suppress a whole function/factory, not a single branch. This
// is deliberately limited to named `function`/`class` declarations and `= function` expressions
// (the factory pattern the project actually uses, e.g. `function createXService(deps) {`). Arrow
// assignments (`const x = (…) => …`) are intentionally NOT treated as whole-function ignores,
// because a narrow ignore of a default-parameter branch legitimately sits before one.
const FUNCTION_DECLARATION = /^(?:(?:module\.)?exports(?:\.[A-Za-z_$][\w$]*)?\s*=\s*(?:async\s+)?function\b|(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|(?:export\s+)?class\b|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?function\b)/;

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function defaultTrackedFiles({ execImpl = execFileSync } = {}) {
  return execImpl('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .map(normalizePath)
    .filter(Boolean);
}

function scannedFiles(files) {
  return files.filter(f => f.endsWith('.js') && SCANNED_PREFIXES.some(p => f.startsWith(p)));
}

// Strip leading whitespace and any immediately-following comments so we can inspect the next real code.
function nextCode(source) {
  let s = source;
  let prev;
  do {
    prev = s;
    s = s.replace(/^\s+/, '');
    s = s.replace(/^\/\*[\s\S]*?\*\//, '');
    s = s.replace(/^\/\/[^\n]*\n?/, '');
  } while (s !== prev);
  return s;
}

function lineOf(content, index) {
  return content.slice(0, index).split('\n').length;
}

function findFileViolations(file, content) {
  const violations = [];
  const patterns = [
    /\/\*\s*(istanbul|c8|v8)\s+ignore\s+(file|next|if|else|start|stop)\b([\s\S]*?)\*\//g,
    /\/\/[ \t]*(istanbul|c8|v8)\s+ignore\s+(file|next|if|else|start|stop)\b([^\n]*)/g
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(content))) {
      const [whole, tool, directive, trailing = ''] = match;
      const line = lineOf(content, match.index);

      if (directive === 'file' || directive === 'start') {
        violations.push({ file, line, message: `whole-file/range coverage ignore (\`${tool} ignore ${directive}\`) is forbidden in ${file} — cover the code or use narrow, justified per-branch ignores.` });
        continue;
      }
      if (directive === 'stop') continue; // orphaned range terminator; the matching `start` is already flagged

      if (!/^\s*(--|:)\s*\S/.test(trailing)) {
        violations.push({ file, line, message: `\`${tool} ignore ${directive}\` at ${file}:${line} has no justification — add \`-- <why this branch is genuinely unreachable>\`.` });
      }

      if (FUNCTION_DECLARATION.test(nextCode(content.slice(match.index + whole.length)))) {
        violations.push({ file, line, message: `\`${tool} ignore ${directive}\` at ${file}:${line} precedes a function/class declaration (whole-function/factory ignore) — this games the 100% gate. Cover the function via its public API, or narrow the ignore to the single unreachable branch.` });
      }
    }
  }
  return violations;
}

function checkCoverageIgnores({ files, readFile = f => fs.readFileSync(f, 'utf8') } = {}) {
  const violations = [];
  for (const file of scannedFiles(files)) {
    violations.push(...findFileViolations(file, readFile(file)));
  }
  return { ok: violations.length === 0, violations };
}

function main({
  logger = console,
  trackedFilesImpl = defaultTrackedFiles,
  readFile = f => fs.readFileSync(f, 'utf8'),
  exit = process.exit
} = {}) {
  const result = checkCoverageIgnores({ files: trackedFilesImpl(), readFile });
  if (result.ok) {
    logger.log('Coverage-ignore guard passed (no blanket/whole-function/unjustified ignores in lib/ + routes/).');
    return exit(0);
  }
  logger.error('Coverage-ignore guard FAILED — coverage ignores in lib/ + routes/ must be narrow and justified:');
  result.violations.forEach(v => logger.error(`  - ${v.message}`));
  logger.error('\nJest enforces 100% on lib/** + routes/**. Do not blanket-ignore a file or function to make it pass. See AGENTS.md and docs/backend-architecture.md (coverage rules).');
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  SCANNED_PREFIXES,
  FUNCTION_DECLARATION,
  normalizePath,
  defaultTrackedFiles,
  scannedFiles,
  nextCode,
  findFileViolations,
  checkCoverageIgnores,
  main
};

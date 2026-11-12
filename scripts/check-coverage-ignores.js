'use strict';

// Coverage-ignore guard (Project Sane Tiger).
//
// Backend core requires 95% coverage on lib/** + routes/**. A Fat-Suit PR was caught defeating coverage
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
const PYTHON_PREFIXES = ['sensors/', 'vision/'];
const MAX_JUSTIFIED_IGNORES = 125;
const MAX_PYTHON_PRAGMAS = 10;

// Matches the start of a function/class declaration, a `= function` expression assignment, or an
// arrow function declaration/assignment — i.e. ignoring the "next" node here suppresses an entire
// function/factory rather than a narrow branch.
const FUNCTION_DECLARATION = /^(?:(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|(?:export\s+)?class\b|(?:(?:module\.)?exports(?:\.[A-Za-z_$][\w$]*)?|(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*)\s*=\s*(?:(?:async\s+)?function\b|(?:async\s*)?(?:\((?:[^()]*|\([^()]*\))*\)|[A-Za-z_$][\w$]*)\s*=>))/;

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

function scannedPythonFiles(files) {
  return files.filter(f => f.endsWith('.py') && PYTHON_PREFIXES.some(p => f.startsWith(p)));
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

function countFileIgnores(content) {
  const patterns = [
    /\/\*\s*(istanbul|c8|v8)\s+ignore\s+(file|next|if|else|start|stop)\b([\s\S]*?)\*\//g,
    /\/\/[ \t]*(istanbul|c8|v8)\s+ignore\s+(file|next|if|else|start|stop)\b([^\n]*)/g
  ];
  let count = 0;
  for (const pattern of patterns) {
    while (pattern.exec(content)) count++;
  }
  return count;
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
      violations.push({ file, line, message: `\`${tool} ignore ${directive}\` at ${file}:${line} precedes a function/class declaration (whole-function/factory ignore) — this games the backend coverage gate (95%). Cover the function via its public API, or narrow the ignore to the single unreachable branch.` });
      }
    }
  }
  return violations;
}

function findPythonFileViolations(file, content) {
  const violations = [];
  const lines = content.split('\n');
  let pragmaCount = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const match = /#\s*pragma:\s*no cover\b(.*)/.exec(line);
    if (!match) continue;
    pragmaCount++;
    const trailing = match[1] || '';
    const isJustified = /^\s*(--|:|-)\s*\S/.test(trailing) || line.includes('except ImportError:');
    if (!isJustified) {
      violations.push({
        file,
        line: index + 1,
        message: `# pragma: no cover at ${file}:${index + 1} has no justification — add \`-- <why this branch is genuinely unreachable>\`.`
      });
    }
    const beforeComment = line.slice(0, match.index).trim();
    if (/^(?:async\s+)?def\b|class\b/.test(beforeComment)) {
      violations.push({
        file,
        line: index + 1,
        message: `# pragma: no cover at ${file}:${index + 1} precedes a function/class declaration (whole-function ignore).`
      });
    }
  }
  return { violations, pragmaCount };
}

function checkCoverageIgnores({ files, readFile = f => fs.readFileSync(f, 'utf8') } = {}) {
  const violations = [];
  let totalJsIgnores = 0;
  let totalPythonPragmas = 0;

  for (const file of scannedFiles(files)) {
    const content = readFile(file);
    violations.push(...findFileViolations(file, content));
    totalJsIgnores += countFileIgnores(content);
  }

  for (const file of scannedPythonFiles(files)) {
    const content = readFile(file);
    const { violations: pyViolations, pragmaCount } = findPythonFileViolations(file, content);
    violations.push(...pyViolations);
    totalPythonPragmas += pragmaCount;
  }

  if (totalJsIgnores > MAX_JUSTIFIED_IGNORES) {
    violations.push({
      file: 'lib/routes',
      line: 0,
      message: `Total coverage ignores in lib/ and routes/ (${totalJsIgnores}) exceeds ratcheted ceiling (${MAX_JUSTIFIED_IGNORES}).`
    });
  }

  if (totalPythonPragmas > MAX_PYTHON_PRAGMAS) {
    violations.push({
      file: 'sensors/vision',
      line: 0,
      message: `Total Python coverage pragmas (${totalPythonPragmas}) exceeds ratcheted ceiling (${MAX_PYTHON_PRAGMAS}).`
    });
  }

  const result = { ok: violations.length === 0, violations };
  Object.defineProperty(result, 'counts', {
    value: { jsIgnores: totalJsIgnores, pythonPragmas: totalPythonPragmas },
    enumerable: false,
    configurable: true
  });
  return result;
}

function main({
  logger = console,
  trackedFilesImpl = defaultTrackedFiles,
  readFile = f => fs.readFileSync(f, 'utf8'),
  exit = process.exit
} = {}) {
  const result = checkCoverageIgnores({ files: trackedFilesImpl(), readFile });
  if (result.ok) {
    logger.log('Coverage-ignore guard passed (no blanket/whole-function/unjustified ignores in lib/ + routes/ or sensors/ + vision/).');
    return exit(0);
  }
  logger.error('Coverage-ignore guard FAILED — coverage ignores in lib/ + routes/ and sensors/ + vision/ must be narrow and justified:');
  result.violations.forEach(v => logger.error(`  - ${v.message}`));
  logger.error('\nBackend core requires 95% on lib/** + routes/**; reviewed glue retains its separate minimums. Do not blanket-ignore a file or function to make it pass. See AGENTS.md and docs/backend-architecture.md (coverage rules).');
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  SCANNED_PREFIXES,
  PYTHON_PREFIXES,
  MAX_JUSTIFIED_IGNORES,
  MAX_PYTHON_PRAGMAS,
  FUNCTION_DECLARATION,
  normalizePath,
  defaultTrackedFiles,
  scannedFiles,
  scannedPythonFiles,
  nextCode,
  countFileIgnores,
  findFileViolations,
  findPythonFileViolations,
  checkCoverageIgnores,
  main
};

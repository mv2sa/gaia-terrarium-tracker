'use strict';

// Observation-log write inventory gate (issue #238 PR4B0).
//
// Every production mutation of a `${date}-observations.jsonl` file must go through the shared,
// lock-guarded store (`lib/observation-log-store.js`) so a
// concurrent live/CV/keeper writer can never lose or duplicate care data. This gate fails CI if any
// non-allowlisted production source file mutates an observation log directly (appendFile/writeFile/
// rename/unlink/createWriteStream in Node, or a raw O_APPEND open in Python), catching a regression
// before it can silently corrupt real animal-care records.

const { execFileSync } = require('child_process');
const fs = require('fs');

// Only the durable-store primitives may touch observation-log bytes directly.
const ALLOWLIST = new Set([
  'lib/observation-log-store.js'
]);

const JS_SCAN_ROOTS = [/^lib\//, /^routes\//, /^scripts\//, /^server\.js$/];
const PY_SCAN_ROOTS = [/^vision\//];

const JS_MUTATORS = /\b(?:appendFileSync|writeFileSync|writeFileAtomic|renameSync|unlinkSync|createWriteStream|appendFile|writeFile|rmSync)\s*\(/;
// A token that identifies an observation-log path in the same statement as the mutation call.
const OBS_PATH_TOKEN = /(?:-observations\.jsonl|\bobsFile\b|\bOBSERVATIONS_DIR\b|\bobservationJsonlPath\s*\()/;

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function defaultTrackedFiles({ execImpl = execFileSync } = {}) {
  return execImpl('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .map(normalizePath)
    .filter(Boolean);
}

function isTestPath(file) {
  return /(?:^|\/)tests?\//.test(file) ||
    /(?:^|\/)__tests__\//.test(file) ||
    /(?:^|\/)fixtures?\//.test(file) ||
    file.endsWith('.test.js') ||
    file.endsWith('.spec.js') ||
    file.endsWith('.vitest.js');
}

function isScannedFile(file) {
  if (ALLOWLIST.has(file) || isTestPath(file)) return false;
  if (file.endsWith('.js')) return JS_SCAN_ROOTS.some(re => re.test(file));
  if (file.endsWith('.py')) return PY_SCAN_ROOTS.some(re => re.test(file));
  return false;
}

// Rough per-line comment trim (line-level only): enough to ignore a mutator mentioned in a comment.
// It can only ever REDUCE matches, never invent one, so it is safe for a gate expected to be empty.
function codeBefore(line, marker) {
  const idx = line.indexOf(marker);
  return idx === -1 ? line : line.slice(0, idx);
}

function lineViolatesJs(line) {
  const code = codeBefore(line, '//');
  return JS_MUTATORS.test(code) && OBS_PATH_TOKEN.test(code);
}

function lineViolatesPy(line) {
  const code = codeBefore(line, '#');
  // A raw append open, or any write to an explicitly-named observation log outside the store.
  if (/os\.open\s*\(/.test(code) && /O_APPEND/.test(code)) return true;
  if (/-observations\.jsonl/.test(code) && /\.(?:write|write_text|write_bytes)\s*\(|os\.open\s*\(/.test(code)) return true;
  return false;
}

function findObservationWriteViolations(files, readFile) {
  const violations = [];
  for (const file of files) {
    if (!isScannedFile(file)) continue;
    let src;
    try {
      src = readFile(file);
    } catch (_) {
      continue;
    }
    const isJs = file.endsWith('.js');
    src.split('\n').forEach((line, index) => {
      const bad = isJs ? lineViolatesJs(line) : lineViolatesPy(line);
      if (bad) violations.push({ file, line: index + 1, text: line.trim() });
    });
  }
  return violations;
}

function run({ files = defaultTrackedFiles(), readFile = f => fs.readFileSync(f, 'utf8'), logger = console } = {}) {
  const violations = findObservationWriteViolations(files, readFile);
  if (violations.length === 0) {
    logger.log('Observation-write inventory gate passed (all observation-log writes go through the shared store).');
    return 0;
  }
  logger.error('Observation-write inventory gate FAILED — direct observation-log mutation outside the shared store:');
  for (const v of violations) {
    logger.error(`  ${v.file}:${v.line}: ${v.text}`);
  }
  logger.error('\nRoute these through lib/observation-log-store.js. The Python quality worker is read-only.');
  return 1;
}

if (require.main === module) {
  process.exit(run());
}

module.exports = {
  ALLOWLIST,
  isScannedFile,
  lineViolatesJs,
  lineViolatesPy,
  findObservationWriteViolations,
  defaultTrackedFiles,
  run
};

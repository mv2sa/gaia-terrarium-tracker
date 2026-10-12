'use strict';

// Static inventory of every production module that mutates a `${date}-observations.jsonl` file.
//
// This test complements scripts/check-observation-writes.js (a fast per-line heuristic) with an
// AST-based scan over the same production roots (`lib/`, `routes/`, `scripts/`, `server.js`). It
// positively detects observation-log byte mutations reachable through a *literal*, *template* or
// *aliased* path, then proves each surviving mutator root is one of the three approved ones and
// still carries its lock/isolation invariant at the source level.
//
// Scope limit (documented, not hidden): this is pattern detection over one file at a time, not a
// whole-program data-flow proof. A trivially-obfuscated reflection append (`fs['appendFileSync']
// (name,...)` with a computed name) can evade it. It will not silently pass a *count-based*
// assumption though: the RED fixtures below assert the scanner positively fires on realistic
// evasions the old per-line heuristic misses (split aliasing, multi-line targets, computed
// templates, generic rename targets).

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const ROOT = path.resolve(__dirname, '..');

// Files that may mutate observation bytes directly. Each must be paired with a structural
// invariant checked below — this is an evidence set, not a blanket allowlist.
const APPROVED_OBSERVATION_MUTATORS = new Set([
  'lib/observation-log-store.js',
  'lib/feedback-transaction-store.js',
  'lib/arcadia/materialize-workspace.js'
]);

const SCAN_ROOTS = [/^lib\//, /^routes\//, /^scripts\//, /^server\.js$/];
const OBS_NAME_RE = /-observations\.jsonl/;

// fs mutation entry points that write bytes. `openSync` is handled separately because only a
// write-mode flag (a/w/O_APPEND/O_WRONLY/O_CREAT/O_TRUNC) makes it a mutation; a read-mode open is
// never one.
const MUTATOR_NAMES = new Set([
  'appendFileSync', 'appendFile', 'writeFileSync', 'writeFile',
  'writeFileAtomic', 'writeFileAtomicDurable', 'createWriteStream',
  'renameSync', 'rename', 'unlinkSync', 'unlink', 'rmSync', 'rm'
]);

// Statically-named observation handles used across the codebase (the same tokens the per-line
// heuristic recognises). These let a split `const obsFile = ...` / `fs.appendFileSync(obsFile, ...)`
// resolve without interprocedural analysis of the path-building helper.
const OBS_IDENTIFIER_TOKENS = new Set([
  'obsFile', 'observationFile', 'observationJsonlPath', 'observationsDir', 'observationDir',
  'OBSERVATIONS_DIR', 'OBSERVATIONS_PATH'
]);

const WRITE_FLAG_RE = /^(?:O_APPEND|O_WRONLY|O_CREAT|O_TRUNC)$/;
const WRITE_MODE_LITERAL_RE = /^[wa]\+?$/;

// Mutators whose FIRST argument is not the written/target path: the observation target is arg 1
// for rename (source, destination); atomic writers take the fs impl first.
const PATH_ARG_INDEX = { renameSync: 1, rename: 1, writeFileAtomicDurable: 1, writeFileAtomic: 1 };

function normalize(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function isTestPath(file) {
  return /(?:^|\/)tests?\//.test(file) ||
    /(?:^|\/)__tests__\//.test(file) ||
    /(?:^|\/)fixtures?\//.test(file) ||
    file.endsWith('.test.js') || file.endsWith('.spec.js') || file.endsWith('.vitest.js');
}

function isScannedFile(file) {
  const normalized = normalize(file);
  if (!normalized.endsWith('.js') || isTestPath(normalized)) return false;
  return SCAN_ROOTS.some(re => re.test(normalized));
}

// --- AST helpers -------------------------------------------------------------

function calleeName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return node.property.name;
  }
  return null;
}

// A string that is, or can become, an observation-log filename: a literal/template containing the
// token. Static name tokens (the shared `observationJsonlPath` helper, `obsFile`, `OBSERVATIONS_DIR`)
// are also retained so an aliased call site is tracked even when the literal lives elsewhere.
function expressionMentionsObservation(node, aliases) {
  if (!node) return false;
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'string' &&
        (OBS_NAME_RE.test(node.value) || aliases.literals.has(node.value));
    case 'Identifier':
      return OBS_IDENTIFIER_TOKENS.has(node.name) || aliases.identifiers.has(node.name);
    case 'TemplateLiteral':
      return node.quasis.some(q => OBS_NAME_RE.test(q.value.raw)) ||
        node.expressions.some(e => expressionMentionsObservation(e, aliases));
    case 'BinaryExpression':
      return expressionMentionsObservation(node.left, aliases) ||
        expressionMentionsObservation(node.right, aliases);
    case 'CallExpression': {
      const callee = calleeName(node.callee) || '';
      // `observationJsonlPath(...)` / `observationFilePath(...)` and any locally named observation
      // path builder resolves to an observation handle.
      if (/observation/i.test(callee) && /path/i.test(callee)) return true;
      return node.arguments.some(a => expressionMentionsObservation(a, aliases));
    }
    case 'MemberExpression':
      return node.property.type === 'Identifier' &&
        (OBS_IDENTIFIER_TOKENS.has(node.property.name) || aliases.identifiers.has(node.property.name));
    default:
      return false;
  }
}

// Resolve the argument that could name the mutated path. Most mutators take the path first; a few
// (rename, atomic fs-first writers) take it elsewhere, so scan every argument for an observation
// mention. Returns true when any argument names an observation log.
function callTargetsObservation(node, aliases) {
  const preferred = PATH_ARG_INDEX[calleeName(node.callee)];
  if (preferred !== undefined && node.arguments[preferred]) {
    if (expressionMentionsObservation(node.arguments[preferred], aliases)) return true;
  }
  return node.arguments.some(arg => expressionMentionsObservation(arg, aliases));
}

// Collect `const x = <obs-mentioning expression>` and `let x = ...` aliases so a split
// `const destination = observationJsonlPath(dir, date); fs.appendFileSync(destination, ...)`
// is caught. Observed through a whole-module fixed point so alias-of-alias resolves.
function collectAliases(ast) {
  const aliases = { identifiers: new Set(), literals: new Set() };
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    walk(ast, node => {
      if (node.type !== 'VariableDeclarator' || !node.init) return;
      const name = node.id.type === 'Identifier' ? node.id.name : null;
      if (name && !aliases.identifiers.has(name) && expressionMentionsObservation(node.init, aliases)) {
        aliases.identifiers.add(name);
        changed = true;
      }
      if (node.init.type === 'Literal' && typeof node.init.value === 'string' && OBS_NAME_RE.test(node.init.value)) {
        if (!aliases.literals.has(node.init.value)) { aliases.literals.add(node.init.value); changed = true; }
      }
    });
    if (!changed) break;
  }
  return aliases;
}

function walk(node, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach(child => walk(child, visit));
    else if (value && typeof value.type === 'string') walk(value, visit);
  }
}

function isWriteModeOpen(node, aliases) {
  // fs.openSync(path, 'a') / openSync(path, flags) where flags include a write constant.
  const modeArg = node.arguments[1];
  if (!modeArg) return false;
  if (modeArg.type === 'Literal') {
    if (typeof modeArg.value === 'string') return WRITE_MODE_LITERAL_RE.test(modeArg.value);
    if (typeof modeArg.value === 'number') return true;
  }
  return walkMentionsWriteFlag(modeArg);
}

function walkMentionsWriteFlag(node) {
  let found = false;
  walk(node, n => {
    if (found) return;
    if (n.type === 'Identifier' && WRITE_FLAG_RE.test(n.name)) found = true;
    if (n.type === 'MemberExpression' && n.property.type === 'Identifier' && WRITE_FLAG_RE.test(n.property.name)) found = true;
  });
  return found;
}

// A scan result: `{ file, line, call }` per mutation that targets an observation path.
function findObservationMutations(file, source, deps = {}) {
  const parse = deps.parse || acorn.parse;
  const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true });
  const aliases = collectAliases(ast);
  const findings = [];
  walk(ast, node => {
    if (node.type !== 'CallExpression') return;
    const name = calleeName(node.callee);
    if (!name) return;
    const isOpenSync = name === 'openSync';
    if (!MUTATOR_NAMES.has(name) && !isOpenSync) return;
    if (isOpenSync) {
      if (!isWriteModeOpen(node, aliases)) return; // read-mode open is never a mutation
      if (!callTargetsObservation(node, aliases)) return;
    } else if (!callTargetsObservation(node, aliases)) {
      return;
    }
    findings.push({ file, line: node.loc ? node.loc.start.line : 0, call: name });
  });
  return findings;
}

function scanFiles(files, readFile) {
  const findings = [];
  for (const file of files) {
    if (!isScannedFile(file)) continue;
    let source;
    try { source = readFile(file); } catch (_) { continue; }
    try {
      findings.push(...findObservationMutations(normalize(file), source));
    } catch (_) {
      // Unparseable production source is a finding in itself for a complete inventory.
      findings.push({ file: normalize(file), line: 0, call: '<parse-error>' });
    }
  }
  return findings;
}

function defaultTrackedFiles() {
  const { execFileSync } = require('child_process');
  return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0').map(normalize).filter(Boolean);
}

// --- RED fixtures: realistically evasive bypasses -------------------------------------------

describe('observation-writer inventory: AST scanner catches evasive bypasses', () => {
  const evasive = {
    'inline literal': "fs.appendFileSync('2026-07-01-observations.jsonl', line);",
    'multi-line aliased target': [
      "const destination = path.join(observationsDir, `${date}-observations.jsonl`);",
      'fs.appendFileSync(',
      '  destination,',
      '  JSON.stringify(entry) + "\\n"',
      ');'
    ].join('\n'),
    'computed template target': 'fs.writeFileSync(`${observationsDir}/${date}-observations.jsonl`, body);',
    'generic rename target': 'fs.renameSync(tmp, observationJsonlPath(dir, date));',
    'write-mode openSync': "const fd = fs.openSync(obsFile, 'a', 0o600);",
    'flag-constant openSync': 'const destination = observationJsonlPath(dir, date);\nconst fd = fs.openSync(destination, O_APPEND | O_CREAT | O_WRONLY, 0o600);'
  };

  for (const [label, snippet] of Object.entries(evasive)) {
    test(`fires on ${label}`, () => {
      const findings = findObservationMutations('lib/synthetic-bypass.js', snippet);
      expect(findings.length).toBeGreaterThan(0);
      expect(findings.some(f => f.line > 0)).toBe(true);
    });
  }
});

// --- Negative fixtures: reads and non-observation writes must NOT fire ------------------------

describe('observation-writer inventory: read-only and unrelated writes do not fire', () => {
  test('read-only observation access is never a mutation', () => {
    expect(findObservationMutations('lib/reader.js', 'const lines = fs.readFileSync(obsFile, "utf8").split("\\n");')).toEqual([]);
    expect(findObservationMutations('lib/reader.js', "const fd = fs.openSync(obsFile, 'r');")).toEqual([]);
    expect(findObservationMutations('lib/reader.js', 'files.filter(f => f.endsWith("-observations.jsonl"));')).toEqual([]);
  });

  test('normal config / cache / photo writes without an observation path do not fire', () => {
    expect(findObservationMutations('lib/config.js', 'fs.writeFileSync(configFile, JSON.stringify(cfg));')).toEqual([]);
    expect(findObservationMutations('lib/cache.js', 'memoryCache.set("observations", rows);')).toEqual([]);
    expect(findObservationMutations('lib/photos.js', 'fs.writeFileSync(path.join(photosDir, name), buffer);')).toEqual([]);
    expect(findObservationMutations('lib/writer.js', 'fs.appendFileSync("2026-07-01-sensors.jsonl", row);')).toEqual([]);
  });
});

// --- Live inventory: approved roots only, each with its structural invariant ------------------

describe('observation-writer inventory: live repository tree', () => {
  const findings = scanFiles(defaultTrackedFiles(), f => fs.readFileSync(path.join(ROOT, f), 'utf8'));
  const mutatingFiles = [...new Set(findings.map(f => f.file))].sort();

  test('locally-evident production observation-log mutators are all approved roots', () => {
    // The static scan is a positive detection, not a repo-wide count: require it to find the
    // primary live mutator, then prove no *unapproved* module surfaces.
    expect(mutatingFiles).toContain('lib/observation-log-store.js');
    const unexpected = mutatingFiles.filter(f => !APPROVED_OBSERVATION_MUTATORS.has(f));
    expect(unexpected).toEqual([]);
  });

  test('read-only observation consumers are not reported as mutators', () => {
    // Reads + other-config writers that mention observations must never appear in the inventory.
    for (const readOnly of [
      'lib/services/observations.js',
      'lib/data-report-period.js',
      'lib/services/registry.js',
      'lib/services/uploads.js',
      'lib/backup-observation-snapshot.js',
      'lib/demo-workspace.js',
      'lib/arcadia/demo-camera-history.js',
      'lib/restore-apply.js',
      'lib/services/caretaker-note.js',
      'lib/services/resident-notes.js',
      'lib/services/timelapse.js'
    ]) {
      expect(mutatingFiles).not.toContain(readOnly);
    }
  });

  test('approved mutator roots carry their lock / isolation invariant at the source level', () => {
    const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

    // 1) Store primitives: all byte mutation runs under withObservationLock. The store binds it as
    //    `withLock` (injectable) and calls it around every critical section; appendLocked /
    //    durableReplace are private helpers of those locked sections, not exported.
    const store = read('lib/observation-log-store.js');
    expect(store).toContain("const { withObservationLock } = require('./observation-lock')");
    expect(store).toMatch(/withObservationLock\s*\|\|\s*withObservationLock/);
    expect(store).toMatch(/return\s+withLock\s*\(/);
    expect(store).toMatch(/function\s+appendLocked\s*\(/);
    expect(store).toMatch(/function\s+durableReplace\s*\(/);
    expect(store).not.toMatch(/appendLocked\s*,\s*\n\s*conditionalAppendObservationEntry/);

    // 2) Feedback transaction: applyMarker writes observation bytes directly under
    //    withObservationFilesLocked (multi-file lexical ordering), guarded by its own
    //    transaction lock — this is why the store is NOT the exclusive writer.
    const feedback = read('lib/feedback-transaction-store.js');
    expect(feedback).toMatch(/observation\.withObservationFilesLocked\s*\(/);
    expect(feedback).toMatch(/lock\(transactionLock\(dir\)/);
    expect(feedback).toMatch(/writeFileAtomicDurable\(fs,\s*file,\s*result\.bytes\)/);

    // 3) Arcadia materializer: demo-only disposable workspace. It resolves no observation path of
    //    its own — the caller passes an isolated `paths` block — and it never imports the
    //    production workspace lifecycle. Its writes are wrapped through a generic
    //    `writeJsonlFile(filePath, ...)` helper, so local static scanning defers to this anchor.
    const arcadia = read('lib/arcadia/materialize-workspace.js');
    expect(arcadia).toMatch(/function\s+materializeArcadiaScenario\s*\(\s*paths\s*,\s*scenario\s*\)/);
    expect(arcadia).toMatch(/paths\.observationsDir/);
    expect(arcadia).not.toMatch(/require\(['"]\.\.\/demo-workspace['"]\)/);
    expect(arcadia).toMatch(/writeJsonlFile/);
  });
});

module.exports = {
  APPROVED_OBSERVATION_MUTATORS,
  isScannedFile,
  expressionMentionsObservation,
  collectAliases,
  findObservationMutations,
  scanFiles,
  defaultTrackedFiles
};

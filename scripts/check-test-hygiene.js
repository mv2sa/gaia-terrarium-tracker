#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const acorn = require('acorn');
const { execFileSync } = require('child_process');
const crypto = require('crypto');

const {
  createJestTimeoutContext,
  getJestHookInfo,
  getTestCallInfo,
  jestTimeoutViolation
} = require('./test-hygiene/jest-timeout-policy');
const ASSERTION_CALL_NAMES = new Set(['expect', 'assert']);
const VALID_EXEMPTION_RULES = new Set(['fixed-sleep', 'browser-install-skip', 'conditional-assertion', 'jest-test-timeout']);
const LEGACY_BASELINE_RULES = new Set(['parse-error', 'fixed-sleep', 'browser-install-skip', 'conditional-assertion']);

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function parseFile(source, filePath) {
  const comments = [];
  const opts = {
    ecmaVersion: 'latest',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    locations: true,
    onComment: comments
  };
  const isModule = filePath.endsWith('.mjs') || /(?:^|\n)\s*(?:import|export)\b/.test(source);
  let ast = null;
  try {
    ast = acorn.parse(source, { ...opts, sourceType: isModule ? 'module' : 'script' });
  } catch (err1) {
    try {
      ast = acorn.parse(source, { ...opts, sourceType: isModule ? 'script' : 'module' });
    } catch (err2) {
      return { ast: null, comments: [], error: err1 || err2 };
    }
  }
  return { ast, comments, error: null };
}

function extractExemptions(comments) {
  const lineExemptions = new Map(); // line -> Set<rule>

  for (const comment of comments) {
    const text = (comment.value || '').trim();
    // Exemption must be rule-specific and provide an explicit non-empty reason
    // Example: // @hygiene-exempt: fixed-sleep (verified retry wait)
    // Example: // @hygiene-exempt: conditional-assertion - branch tested in suite B
    const match = /@?hygiene-exempt:\s*([a-zA-Z0-9_-]+)(?:\s*(?:[-–—:]|\()\s*(.+?)(?:\)|$))/i.exec(text);
    if (match) {
      const rule = match[1].toLowerCase().trim();
      const reason = (match[2] || '').trim();

      // Wildcards ('*' or 'all') or missing/trivial reasons are rejected
      if (VALID_EXEMPTION_RULES.has(rule) && reason.length >= 3) {
        const line = comment.loc.start.line;
        for (let offset = 0; offset <= 1; offset++) {
          const targetLine = line + offset;
          if (!lineExemptions.has(targetLine)) {
            lineExemptions.set(targetLine, new Set());
          }
          lineExemptions.get(targetLine).add(rule);
        }
      }
    }
  }

  return { lineExemptions };
}

function isExempt(line, rule, { lineExemptions }) {
  const lineSet = lineExemptions.get(line);
  return Boolean(lineSet && lineSet.has(rule));
}

function hasAssertionInTree(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'CallExpression') {
    const callee = node.callee;
    if (callee.type === 'Identifier' && ASSERTION_CALL_NAMES.has(callee.name)) return true;
    if (callee.type === 'MemberExpression') {
      if (callee.object && callee.object.type === 'Identifier' && callee.object.name === 'expect' &&
          callee.property && (callee.property.name === 'hasAssertions' || callee.property.name === 'assertions')) {
        return false;
      }
      if (callee.object && callee.object.type === 'Identifier' && ASSERTION_CALL_NAMES.has(callee.object.name)) return true;
      if (callee.property && callee.property.type === 'Identifier' && ASSERTION_CALL_NAMES.has(callee.property.name)) return true;
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'parent' || key === 'loc') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (hasAssertionInTree(item)) return true;
      }
    } else if (val && typeof val === 'object') {
      if (hasAssertionInTree(val)) return true;
    }
  }
  return false;
}

function hasInitialAssertionsCount(callback) {
  if (callback?.body?.type !== 'BlockStatement') return false;
  // Only a direct first substantive statement guarantees execution before any
  // conditional/return. Never infer guarantees from nested control flow/helpers.
  const first = callback.body.body.find(statement => statement.type !== 'EmptyStatement' && !statement.directive);
  const call = first?.type === 'ExpressionStatement' ? first.expression : null;
  if (call?.type !== 'CallExpression' || call.optional || call.arguments.length !== 1) return false;
  const callee = call.callee;
  const arg = call.arguments[0];
  return callee.type === 'MemberExpression' && !callee.computed && !callee.optional &&
    callee.object.type === 'Identifier' && callee.object.name === 'expect' &&
    callee.property.name === 'assertions' && arg.type === 'Literal' && Number.isInteger(arg.value) && arg.value > 0;
}

function tokenIdentity(source) {
  const tokens = acorn.tokenizer(source, { ecmaVersion: 'latest' });
  const parts = [];
  for (const token of tokens) parts.push([token.type.label, source.slice(token.start, token.end)]);
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function checkSource(source, filePath) {
  const { ast, comments, error } = parseFile(source, filePath);
  if (error || !ast) {
    return [{
      file: filePath,
      line: 1,
      column: 0,
      rule: 'parse-error',
      message: `Failed to parse file: ${error ? error.message : 'Unknown AST error'}`,
      snippet: '',
      identity: crypto.createHash('sha256').update(source).digest('hex')
    }];
  }

  const { lineExemptions } = extractExemptions(comments);
  const exemptionsContext = { lineExemptions };
  const violations = [];
  const timeoutContext = createJestTimeoutContext(ast, source, tokenIdentity);

  function addViolation(node, rule, message) {
    const line = node.loc ? node.loc.start.line : 1;
    const column = node.loc ? node.loc.start.column : 0;
    if (isExempt(line, rule, exemptionsContext)) return;

    const sourceLines = source.split('\n');
    const snippet = sourceLines[line - 1] ? sourceLines[line - 1].trim() : '';

    violations.push({
      file: filePath,
      line,
      column,
      rule,
      message,
      snippet,
      identity: tokenIdentity(source.slice(node.start, node.end))
    });
  }

  function checkJestBudget(node, budgetInfo) {
    const message = jestTimeoutViolation(filePath, budgetInfo, timeoutContext);
    if (message) addViolation(node, 'jest-test-timeout', message);
  }

  function walk(node, parent, inTestContext) {
    if (!node || typeof node !== 'object') return;

    let currentTestContext = inTestContext;

    const testInfo = getTestCallInfo(node);
    if (testInfo) {
      const callback = testInfo.callback;
      currentTestContext = {
        inTest: true,
        callback,
        hasExactAssertionsCount: hasInitialAssertionsCount(callback)
      };
      if (testInfo.kind === 'test') checkJestBudget(node, testInfo);
    }
    const hookInfo = getJestHookInfo(node);
    if (hookInfo) {
      checkJestBudget(node, hookInfo);
    }
    if (currentTestContext && /^(?:ArrowFunctionExpression|FunctionExpression|FunctionDeclaration)$/.test(node.type) &&
        node !== currentTestContext.callback) {
      currentTestContext = { ...currentTestContext, hasExactAssertionsCount: false };
    }

    // Rule 1: fixed-sleep
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee.type === 'MemberExpression' && callee.property && callee.property.name === 'waitForTimeout') {
        addViolation(node, 'fixed-sleep', 'Fixed Playwright sleep detected: waitForTimeout introduces flaky timing; use event or locator assertions.');
      } else if (callee.type === 'Identifier' && (callee.name === 'sleep' || callee.name === 'delay')) {
        addViolation(node, 'fixed-sleep', `Fixed sleep call "${callee.name}()" detected in test; use deterministic wait or synchronization.`);
      }
    }
    if (node.type === 'NewExpression' && node.callee && node.callee.name === 'Promise') {
      if (node.arguments && node.arguments.length > 0) {
        const executor = node.arguments[0];
        if (executor && (executor.type === 'ArrowFunctionExpression' || executor.type === 'FunctionExpression')) {
          const bodySource = source.slice(executor.start, executor.end);
          if (/setTimeout\s*\(/.test(bodySource)) {
            addViolation(node, 'fixed-sleep', 'Promise-wrapped setTimeout sleep detected; use deterministic event or condition waits.');
          }
        }
      }
    }

    // Rule 2: browser-install-skip
    if (node.type === 'CallExpression') {
      const callee = node.callee;
      if (callee.type === 'MemberExpression' && callee.object && callee.object.name === 'test' && callee.property && callee.property.name === 'skip') {
        const callSlice = source.slice(node.start, node.end);
        if (/executablePath|not installed|playwright install|chromium\.executablePath/i.test(callSlice)) {
          addViolation(node, 'browser-install-skip', 'Browser-install skip masking detected: skipping tests when browser is uninstalled masks environment failures.');
        }
      }
    }
    if (node.type === 'IfStatement') {
      const testSlice = source.slice(node.test.start, node.test.end);
      if (/executablePath|chromium\.executablePath/i.test(testSlice)) {
        const bodySlice = source.slice(node.consequent.start, node.consequent.end);
        if (/test\.skip/i.test(bodySlice)) {
          addViolation(node, 'browser-install-skip', 'Browser-install skip masking detected in conditional test.skip.');
        }
      }
    }

    // Rule 3: conditional-assertion, including loop bodies.
    if (currentTestContext && currentTestContext.inTest &&
        !currentTestContext.hasExactAssertionsCount) {
      if (node.type === 'IfStatement') {
        const consequentHasAssert = hasAssertionInTree(node.consequent);
        const alternateHasAssert = node.alternate ? hasAssertionInTree(node.alternate) : false;

        if (consequentHasAssert && !alternateHasAssert) {
          addViolation(node, 'conditional-assertion', 'Obvious conditional assertion hazard: assertion executes only in if-branch without else or expect.assertions(N).');
        } else if (!consequentHasAssert && alternateHasAssert) {
          addViolation(node, 'conditional-assertion', 'Obvious conditional assertion hazard: assertion executes only in else-branch without expect.assertions(N).');
        }
      } else if (node.type === 'LogicalExpression' && (node.operator === '&&' || node.operator === '||')) {
        if (hasAssertionInTree(node.right)) {
          addViolation(node, 'conditional-assertion', 'Conditional assertion hazard: short-circuit expression shields assertion execution without expect.assertions(N).');
        }
      }
    }

    for (const key of Object.keys(node)) {
      if (key === 'parent' || key === 'loc') continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          walk(item, node, currentTestContext);
        }
      } else if (child && typeof child === 'object') {
        walk(child, node, currentTestContext);
      }
    }
  }

  walk(ast, null, null);
  return violations;
}

function findTestFiles(dir, rootDir = dir) {
  let results = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const rel = normalizePath(path.relative(rootDir, fullPath));
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'coverage' || entry.name === 'dist') {
        continue;
      }
      results = results.concat(findTestFiles(fullPath, rootDir));
    } else if (entry.isFile()) {
      if (/\.(test|spec|vitest)\.(js|mjs)$/.test(entry.name)) {
        results.push(rel);
      }
    }
  }
  return results;
}

function check(rootOrOptions = {}, filesArg = null) {
  let root = process.cwd();
  let files = null;

  if (typeof rootOrOptions === 'object' && rootOrOptions !== null && !Array.isArray(rootOrOptions)) {
    root = rootOrOptions.root ? path.resolve(rootOrOptions.root) : root;
    files = rootOrOptions.files || null;
  } else if (typeof rootOrOptions === 'string') {
    root = path.resolve(rootOrOptions);
    files = filesArg;
  }

  if (!fs.existsSync(root)) {
    throw new Error(`INVALID_ROOT: directory does not exist: ${root}`);
  }
  const realRoot = fs.realpathSync(root);

  // Check root ancestors for symlinks
  let curr = realRoot;
  while (curr !== path.dirname(curr)) {
    if (fs.existsSync(curr) && fs.lstatSync(curr).isSymbolicLink()) {
      throw new Error(`UNSAFE_ROOT: ancestor is a symbolic link: ${curr}`);
    }
    curr = path.dirname(curr);
  }

  const explicitFilesPassed = Boolean(files && files.length > 0);
  if (!files || files.length === 0) {
    const testsDir = path.join(root, 'tests');
    files = findTestFiles(testsDir, root);
  }

  const allViolations = [];
  const scannedFiles = [];

  for (const file of files) {
    const fullPath = path.isAbsolute(file) ? file : path.join(root, file);

    if (!fs.existsSync(fullPath)) {
      if (explicitFilesPassed) {
        throw new Error(`FILE_NOT_FOUND: explicit test file does not exist: ${file}`);
      }
      continue;
    }

    const realFile = fs.realpathSync(fullPath);
    if (!realFile.startsWith(realRoot + path.sep) && realFile !== realRoot) {
      throw new Error(`UNSAFE_FILE_PATH: ${file} escapes root ${root}`);
    }

    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      continue;
    }

    const relPath = normalizePath(path.relative(root, fullPath));
    scannedFiles.push(relPath);
    const source = fs.readFileSync(fullPath, 'utf8');
    const violations = checkSource(source, relPath);
    allViolations.push(...violations);
  }

  return {
    ok: allViolations.length === 0,
    violations: allViolations,
    scannedFiles
  };
}

function checkIncremental({ root = process.cwd(), env = process.env } = {}) {
  root = path.resolve(root);
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  let entries;
  try {
    // The snapshot pins origin/master to its authoritative comparison base.
    const ref = env.LOCAL_CI_COMPARISON_BASE || 'origin/master';
    const base = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
    entries = git(['ls-tree', '-r', '-z', base]).split('\0').filter(Boolean);
  } catch (_) {
    throw new Error('COMPARISON_BASE_UNAVAILABLE: cannot audit new test hygiene hazards');
  }
  const counts = new Map();
  const key = v => JSON.stringify([v.file, v.rule, v.identity]);
  let baselineCount = 0;
  for (const entry of entries) {
    const match = /^(\d+) blob ([a-f0-9]+)\t([\s\S]+)$/.exec(entry);
    if (!match || !match[3].startsWith('tests/') || !/\.(test|spec|vitest)\.(js|mjs)$/.test(match[3])) continue;
    if (match[1] !== '100644' && match[1] !== '100755') throw new Error('UNSAFE_BASE_TEST_FILE');
    for (const v of checkSource(git(['cat-file', 'blob', match[2]]), match[3])) {
      if (!LEGACY_BASELINE_RULES.has(v.rule)) continue;
      counts.set(key(v), (counts.get(key(v)) || 0) + 1);
      baselineCount++;
    }
  }
  const current = check({ root });
  let legacyCount = 0;
  const violations = current.violations.filter(v => {
    if (!LEGACY_BASELINE_RULES.has(v.rule)) return true;
    const remaining = counts.get(key(v)) || 0;
    if (!remaining) return true;
    counts.set(key(v), remaining - 1);
    legacyCount++;
    return false;
  });
  return { ...current, ok: violations.length === 0, violations, legacyCount, baselineCount };
}

function runCli() {
  const args = process.argv.slice(2);
  let root = process.cwd();
  const files = [];
  let all = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-test-hygiene.js [options] [files...]');
      console.log('\nOptions:');
      console.log('  --root <path>  Target repository root (default: cwd)');
      console.log('  --all          Full audit; explicit files also receive full checks');
      console.log('  Default: block new findings vs LOCAL_CI_COMPARISON_BASE or origin/master; disclose legacy counts.');
      console.log('  --help, -h     Show this help message');
      console.log('\nChecks for test hygiene hazards:');
      console.log('  - Fixed Playwright sleeps (waitForTimeout, sleep, delay)');
      console.log('  - Browser-install skip masking (test.skip on uninstalled browser)');
      console.log('  - Conditional assertion hazards (unasserted branches without assertions count)');
      console.log('  - Missing non-unit Jest budgets on classified integration/cold-server/native fixtures');
      console.log('\nExemptions:');
      console.log('  Inline comments: // @hygiene-exempt: <rule> (<reason>)');
      console.log('  Jest budgets: regular/array-or-tagged each/skip/only; explicit static non-unit timeouts pass.');
      process.exit(0);
    } else if (arg === '--all') {
      all = true;
    } else if (arg.startsWith('--root=')) {
      root = path.resolve(arg.slice('--root='.length));
    } else if (arg === '--root') {
      root = path.resolve(args[++i]);
    } else if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    } else {
      files.push(arg);
    }
  }

  let result;
  try {
    result = all || files.length ? check({ root, files: files.length ? files : null }) : checkIncremental({ root });
  } catch (_) {
    console.error('Test hygiene check failed: comparison base or test sources unavailable/unsafe.');
    process.exitCode = 1;
    return;
  }
  if (result.legacyCount !== undefined) {
    console.log(`Legacy hygiene audit: ${result.legacyCount} unchanged findings retained; ${result.baselineCount} findings in comparison base. No baseline file written.`);
  }

  if (!result.ok) {
    console.error(`\nTest hygiene violations found (${result.violations.length}):\n`);
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line}:${v.column} [${v.rule}]`);
      console.error(`    ${v.message}`);
      if (v.snippet) {
        console.error(`    > ${v.snippet}`);
      }
      console.error('');
    }
    process.exit(1);
  } else {
    console.log(`Test hygiene clean: checked ${result.scannedFiles.length} file(s), 0 violations.`);
    process.exit(0);
  }
}

if (require.main === module) {
  runCli();
}

module.exports = {
  check,
  checkSource,
  parseFile,
  extractExemptions,
  checkIncremental
};

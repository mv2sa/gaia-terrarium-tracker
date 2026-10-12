'use strict';

// Frontend bundle-size budget (Project Sane Tiger).
//
// This guard builds the frontend and checks the served payload (dist/frontend) against byte
// ceilings in `.bundle-budget.json`. Budgets catch accidental bloat (such as heavy dependencies or
// inlined assets). Optimize accidental waste cleanly first. When growth is from legitimate, cleanly
// optimized feature work, measure the final output and update `.bundle-budget.json` with rationale
// and ~10% headroom. Never cut required UX, accessibility, features, safety behavior, or tests
// merely to pass a budget ceiling.

const fs = require('fs');
const path = require('path');

const BUDGET_FILE = '.bundle-budget.json';
const DIST_DIR = path.join('dist', 'frontend');

function loadBudget(readFile = f => fs.readFileSync(f, 'utf8')) {
  return JSON.parse(readFile(BUDGET_FILE));
}

// Match `dir/name-*.ext` style globs (single `*` wildcard in the filename) under a base directory.
function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function defaultSizeOfGlob(glob, { distDir = DIST_DIR, statImpl = fs, existsImpl = fs.existsSync } = {}) {
  const dir = path.join(distDir, path.posix.dirname(glob));
  const filePattern = globToRegExp(path.posix.basename(glob));
  if (!existsImpl(dir)) return { bytes: 0, matched: 0 };
  let bytes = 0;
  let matched = 0;
  for (const name of statImpl.readdirSync(dir)) {
    if (filePattern.test(name)) {
      bytes += statImpl.statSync(path.join(dir, name)).size;
      matched += 1;
    }
  }
  return { bytes, matched };
}

function checkBundleBudgets(budgets, { sizeOfGlob = defaultSizeOfGlob } = {}) {
  const violations = [];
  const measured = [];
  for (const budget of budgets) {
    const { bytes, matched } = sizeOfGlob(budget.glob);
    measured.push({ ...budget, bytes, matched });
    if (matched === 0) {
      violations.push(`${budget.label} (${budget.glob}) — no built file matched; did \`npm run build:frontend\` run?`);
    } else if (bytes > budget.maxBytes) {
      violations.push(`${budget.label} (${budget.glob}) is ${bytes} bytes, over the ${budget.maxBytes}-byte budget by ${bytes - budget.maxBytes}. Investigate accidental bloat (heavy dependencies, inlined assets) before updating the budget.`);
    }
  }
  return { ok: violations.length === 0, violations, measured };
}

function distBuilt(existsImpl = fs.existsSync, distDir = DIST_DIR) {
  return existsImpl(path.join(distDir, 'assets')) || existsImpl(path.join(distDir, 'index.css'));
}

function main({
  env = process.env,
  logger = console,
  readFile = f => fs.readFileSync(f, 'utf8'),
  sizeOfGlob = defaultSizeOfGlob,
  existsImpl = fs.existsSync,
  exit = process.exit
} = {}) {
  if (!distBuilt(existsImpl)) {
    const inCi = env.GITHUB_ACTIONS === 'true' || env.CI === 'true' || env.CI === '1';
    if (inCi) {
      logger.error('Bundle-size budget: dist/frontend is missing in CI — run `npm run build:frontend` before `npm run check:bundle`.');
      return exit(1);
    }
    logger.log('Bundle-size budget: dist/frontend not built — run `npm run build:frontend` first (skipped locally).');
    return exit(0);
  }
  const { budgets } = loadBudget(readFile);
  const result = checkBundleBudgets(budgets, { sizeOfGlob });
  if (result.ok) {
    logger.log('Bundle-size budget passed:');
    result.measured.forEach(m => logger.log(`  - ${m.label}: ${m.bytes} / ${m.maxBytes} bytes`));
    return exit(0);
  }
  logger.error('Bundle-size budget FAILED:');
  result.violations.forEach(v => logger.error(`  - ${v}`));
  logger.error('\nSee .bundle-budget.json. Optimize accidental waste first. If growth is from an intentional, cleanly optimized feature, update .bundle-budget.json with measured rationale and ~10% headroom; never cut required UX, accessibility, features, safety behavior, or tests merely to pass.');
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  BUDGET_FILE,
  DIST_DIR,
  loadBudget,
  globToRegExp,
  defaultSizeOfGlob,
  checkBundleBudgets,
  distBuilt,
  main
};

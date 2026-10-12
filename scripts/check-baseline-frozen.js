'use strict';

// Baseline-freeze guard (Project Sane Tiger).
//
// The file-size and knip baselines are ratchets that exist to grandfather EXISTING debt while
// blocking NEW violations. But an allowlist can be abused: instead of fixing a new over-cap file
// or a new dead-code finding, someone can quietly ADD it to the baseline and keep CI green. That
// is exactly how the monoliths hid for five phases during Project Fat Suit.
//
// This guard compares the committed baselines against the base branch and FAILS if any entry or
// finding was ADDED, or if a recorded file-size number was INCREASED. Removals and decreases are
// always allowed (that is the ratchet shrinking, which is the whole point).

const { execFileSync } = require('child_process');
const fs = require('fs');

const TRACKED_BASELINES = [
  { file: '.filesize-baseline.json', kind: 'filesize' },
  { file: '.knip-baseline.json', kind: 'knip' },
  { file: '.complexity-baseline.json', kind: 'complexity' }
];

function defaultGitRefExists(ref, { execImpl = execFileSync } = {}) {
  try {
    execImpl('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

function defaultGitShow(ref, file, { execImpl = execFileSync } = {}) {
  try {
    return execImpl('git', ['show', `${ref}:${file}`], { encoding: 'utf8' });
  } catch (_) {
    // The file did not exist at the base ref (or the ref is unreachable): nothing to freeze against.
    return null;
  }
}

function defaultReadCurrent(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

// Resolve the ref to compare against: the PR base branch in CI, else origin/master, else master.
function resolveBaseRef({ env = process.env, refExists = defaultGitRefExists } = {}) {
  const candidates = [];
  if (env.GITHUB_BASE_REF) candidates.push(`origin/${env.GITHUB_BASE_REF}`);
  candidates.push('origin/master', 'master');
  for (const ref of candidates) {
    if (refExists(ref)) return ref;
  }
  return null;
}

function filesizeEntries(json) {
  return (json && json.files && typeof json.files === 'object') ? json.files : {};
}

function knipFindings(json) {
  return new Set((json && Array.isArray(json.findings)) ? json.findings : []);
}

function compareFilesize(baseJson, currJson) {
  const violations = [];
  const base = filesizeEntries(baseJson);
  const curr = filesizeEntries(currJson);
  for (const [key, value] of Object.entries(curr)) {
    if (!Object.prototype.hasOwnProperty.call(base, key)) {
      violations.push(`.filesize-baseline.json: added entry "${key}" (${value}) — a new over-cap file must be fixed, not grandfathered into the baseline.`);
    } else if (Number(value) > Number(base[key])) {
      violations.push(`.filesize-baseline.json: "${key}" grew ${base[key]} -> ${value} — the size baseline may only shrink.`);
    }
  }
  return violations;
}

function complexityEntries(json) {
  return (json && json.functions && typeof json.functions === 'object') ? json.functions : {};
}

function compareComplexity(baseJson, currJson) {
  const violations = [];
  const base = complexityEntries(baseJson);
  const curr = complexityEntries(currJson);
  for (const [key, value] of Object.entries(curr)) {
    if (!Object.prototype.hasOwnProperty.call(base, key)) {
      violations.push(`.complexity-baseline.json: added function "${key}" (${value} lines) — split the function instead of grandfathering it.`);
    } else if (Number(value) > Number(base[key])) {
      violations.push(`.complexity-baseline.json: "${key}" grew ${base[key]} -> ${value} lines — a grandfathered long function may only shrink.`);
    }
  }
  return violations;
}

function compareKnip(baseJson, currJson) {
  const violations = [];
  const base = knipFindings(baseJson);
  for (const finding of knipFindings(currJson)) {
    if (!base.has(finding)) {
      violations.push(`.knip-baseline.json: added finding "${finding}" — fix the dead code (or convert the consumer to a named import) instead of baselining it.`);
    }
  }
  return violations;
}

function checkBaselineFrozen({ baseRef, readCurrent = defaultReadCurrent, readBase = defaultGitShow } = {}) {
  if (!baseRef) return { ok: true, skipped: true, violations: [] };
  const violations = [];
  for (const { file, kind } of TRACKED_BASELINES) {
    const currentRaw = readCurrent(file);
    if (currentRaw == null) continue; // baseline removed entirely — allowed
    const baseRaw = readBase(baseRef, file);
    if (baseRaw == null) continue; // baseline did not exist at base — nothing to freeze against yet
    let currJson;
    try {
      currJson = JSON.parse(currentRaw);
    } catch (_) {
      violations.push(`${file}: invalid JSON in the working tree.`);
      continue;
    }
    let baseJson;
    try {
      baseJson = JSON.parse(baseRaw);
    } catch (_) {
      continue; // base copy unparseable — cannot compare, do not false-fail
    }
    if (kind === 'filesize') violations.push(...compareFilesize(baseJson, currJson));
    else if (kind === 'knip') violations.push(...compareKnip(baseJson, currJson));
    else if (kind === 'complexity') violations.push(...compareComplexity(baseJson, currJson));
  }
  return { ok: violations.length === 0, skipped: false, violations };
}

function main({
  env = process.env,
  logger = console,
  resolveBaseRefImpl = resolveBaseRef,
  readCurrent = defaultReadCurrent,
  readBase = defaultGitShow,
  exit = process.exit
} = {}) {
  const baseRef = resolveBaseRefImpl({ env });
  if (!baseRef) {
    // Locally (e.g. a fresh clone without origin/master) skipping is a reasonable safety valve.
    // In CI the base MUST be fetchable (the workflow uses fetch-depth: 0), so a missing base ref
    // means the guard was defeated (e.g. fetch-depth reverted) — fail loudly rather than fail open.
    const inCi = env.GITHUB_ACTIONS === 'true' || env.CI === 'true' || env.CI === '1';
    if (inCi) {
      logger.error('Baseline-freeze guard: no base ref available in CI — cannot compare the baselines. Ensure the checkout uses `fetch-depth: 0` so the base branch (origin/master) is fetched.');
      return exit(1);
    }
    logger.log('Baseline-freeze guard: no base ref available to compare against — skipped (local).');
    return exit(0);
  }
  const result = checkBaselineFrozen({ baseRef, readCurrent, readBase });
  if (result.ok) {
    logger.log(`Baseline-freeze guard passed (base ${baseRef}).`);
    return exit(0);
  }
  logger.error('Baseline-freeze guard FAILED — the size/knip baselines may only shrink:');
  result.violations.forEach(v => logger.error(`  - ${v}`));
  logger.error('\nBaselines are ratchets. Do NOT add an entry or finding to make a gate pass — fix the underlying issue instead. See AGENTS.md and docs/backend-architecture.md.');
  return exit(1);
}

if (require.main === module) {
  main();
}

module.exports = {
  TRACKED_BASELINES,
  defaultGitRefExists,
  defaultGitShow,
  defaultReadCurrent,
  resolveBaseRef,
  filesizeEntries,
  complexityEntries,
  knipFindings,
  compareFilesize,
  compareComplexity,
  compareKnip,
  checkBaselineFrozen,
  main
};

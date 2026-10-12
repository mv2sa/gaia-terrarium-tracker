'use strict';

// Documentation context-budget gate (issue #364).
//
// Two tiers, deliberately different because the failure modes differ:
//
// 1. BUDGET (hard cap) - the always-loaded context set. These files are read on nearly every
//    task, and hold routing plus invariant contracts only. Exceeding a budget means content
//    belongs in a routed reference document; it never means "delete durable history".
//
// 2. RATCHET (shrink-only) - the routed reference documents. Mirrors .filesize-baseline.json
//    semantics: a recorded size may shrink freely, but growth fails so a feature contract
//    cannot silently migrate back into DESIGN.md or an architecture doc.
//
// Project trackers under docs/projects/ are deliberately NOT covered. They are durable archival
// execution records that AGENTS.md requires be retained, so a size gate there would create
// pressure to delete decision and animal-welfare history to make a check pass. Their context
// cost is controlled by routing and by the 160-character index metadata cap enforced in
// scripts/check-project-docs.js. The docs/projects/AGENTS.md *instruction* guide is not a
// tracker and is governed by the scoped tier below instead.

const fs = require('fs');
const path = require('path');

const BASELINE_FILE = '.docs-size-baseline.json';

// Tier 1: always-loaded context set. Budgets include deliberate headroom over current size.
const BUDGETS = {
  'AGENTS.md': 120,
  '.github/copilot-instructions.md': 40,
  'docs/README.md': 60,
  'docs/agent/review-planning-guide.md': 140
};

// Tier 2: routed reference documents held by a shrink-only ratchet.
const RATCHETED = [
  'README.md',
  'DESIGN.md',
  'docs/backend-architecture.md',
  'docs/frontend-architecture.md'
];

// Tier 3: optional path-scoped instruction guides. These sit next to the code they describe and
// are loaded only for that area, so they need routing pointers rather than a ratchet. Each has a
// soft `target` and a hard `budget`; a missing guide is skipped, because not every area has one.
const SCOPED_INSTRUCTIONS = {
  'lib/AGENTS.md': { target: 40, budget: 60 },
  'routes/AGENTS.md': { target: 40, budget: 60 },
  'public/AGENTS.md': { target: 40, budget: 60 },
  'sensors/AGENTS.md': { target: 40, budget: 60 },
  'vision/AGENTS.md': { target: 40, budget: 60 },
  'docs/projects/AGENTS.md': { target: 40, budget: 60 }
};

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function countLines(content) {
  const text = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (text.length === 0) return 0;
  return text.endsWith('\n') ? text.slice(0, -1).split('\n').length : text.split('\n').length;
}

function parseBaseline(content, { baselinePath = BASELINE_FILE } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new Error(`Unable to parse ${baselinePath}: ${err.message}`);
  }
  const rawFiles = parsed && typeof parsed === 'object' && parsed.files ? parsed.files : parsed;
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
    throw new Error(`${baselinePath} must contain a "files" object`);
  }
  const files = {};
  for (const [file, lines] of Object.entries(rawFiles)) {
    if (!Number.isInteger(lines) || lines < 0) {
      throw new Error(`${baselinePath} has an invalid line count for ${file}`);
    }
    files[normalizePath(file)] = lines;
  }
  return { files };
}

function measure({ cwd = process.cwd(), readFileSyncImpl = fs.readFileSync } = {}) {
  const sizes = {};
  for (const file of [...Object.keys(BUDGETS), ...RATCHETED]) {
    sizes[file] = countLines(readFileSyncImpl(path.resolve(cwd, file), 'utf8'));
  }
  return sizes;
}

function measureScoped({
  cwd = process.cwd(),
  readFileSyncImpl = fs.readFileSync,
  existsSyncImpl = fs.existsSync
} = {}) {
  const sizes = {};
  const missing = [];
  for (const file of Object.keys(SCOPED_INSTRUCTIONS)) {
    const absolute = path.resolve(cwd, file);
    if (!existsSyncImpl(absolute)) {
      missing.push(file);
      continue;
    }
    sizes[file] = countLines(readFileSyncImpl(absolute, 'utf8'));
  }
  return { sizes, missing };
}

function evaluateScoped(sizes) {
  const budgetFailures = [];
  const overTarget = [];
  for (const [file, { budget, target }] of Object.entries(SCOPED_INSTRUCTIONS)) {
    const actual = sizes[file];
    if (actual === undefined) continue;
    if (actual > budget) budgetFailures.push({ file, actual, budget });
    else if (actual > target) overTarget.push({ file, actual, target });
  }
  return { budgetFailures, overTarget };
}

function evaluate(sizes, baseline) {
  const budgetFailures = [];
  for (const [file, budget] of Object.entries(BUDGETS)) {
    const actual = sizes[file];
    if (actual > budget) budgetFailures.push({ file, actual, budget });
  }

  const ratchetFailures = [];
  const shrunk = [];
  for (const file of RATCHETED) {
    const actual = sizes[file];
    const recorded = baseline.files[file];
    if (recorded === undefined) {
      ratchetFailures.push({ file, actual, recorded: null, reason: 'missing baseline entry' });
      continue;
    }
    if (actual > recorded) ratchetFailures.push({ file, actual, recorded, reason: 'grew' });
    else if (actual < recorded) shrunk.push({ file, actual, recorded });
  }

  return { budgetFailures, ratchetFailures, shrunk };
}

function run({
  cwd = process.cwd(),
  write = false,
  readFileSyncImpl = fs.readFileSync,
  writeFileSyncImpl = fs.writeFileSync,
  existsSyncImpl = fs.existsSync,
  logger = console
} = {}) {
  const sizes = measure({ cwd, readFileSyncImpl });

  // --write bootstraps or refreshes the baseline, so it must not require an existing one.
  if (write) {
    const next = { files: {} };
    for (const file of RATCHETED) next.files[file] = sizes[file];
    writeFileSyncImpl(
      path.resolve(cwd, BASELINE_FILE),
      `${JSON.stringify(next, null, 2)}\n`
    );
    logger.log(`Updated ${BASELINE_FILE}.`);
    return true;
  }

  const scoped = measureScoped({ cwd, readFileSyncImpl, existsSyncImpl });
  const baseline = parseBaseline(
    readFileSyncImpl(path.resolve(cwd, BASELINE_FILE), 'utf8'),
    { baselinePath: BASELINE_FILE }
  );
  const { budgetFailures, ratchetFailures, shrunk } = evaluate(sizes, baseline);
  const scopedEvaluation = evaluateScoped(scoped.sizes);

  logger.log('\nDocumentation context-budget gate');
  logger.log(
    `Checked ${Object.keys(BUDGETS).length} budgeted, ${RATCHETED.length} ratcheted, and ` +
    `${Object.keys(scoped.sizes).length}/${Object.keys(SCOPED_INSTRUCTIONS).length} scoped ` +
    'instruction document(s).'
  );

  for (const [file, budget] of Object.entries(BUDGETS)) {
    logger.log(`  budget  ${file}: ${sizes[file]}/${budget}`);
  }
  for (const file of RATCHETED) {
    const recorded = baseline.files[file];
    logger.log(`  ratchet ${file}: ${sizes[file]}/${recorded === undefined ? '-' : recorded}`);
  }
  for (const [file, { budget, target }] of Object.entries(SCOPED_INSTRUCTIONS)) {
    const actual = scoped.sizes[file];
    logger.log(`  scoped  ${file}: ${actual === undefined ? 'absent' : `${actual}/${budget}`} (target ${target})`);
  }

  if (write) {
    const next = { files: {} };
    for (const file of RATCHETED) next.files[file] = sizes[file];
    writeFileSyncImpl(
      path.resolve(cwd, BASELINE_FILE),
      `${JSON.stringify(next, null, 2)}\n`
    );
    logger.log(`\nUpdated ${BASELINE_FILE}.`);
    return true;
  }

  if (shrunk.length) {
    logger.log('\nShrunk since baseline (run: npm run update:docs-size-baseline):');
    for (const { file, actual, recorded } of shrunk) {
      logger.log(`- ${file}: ${recorded} -> ${actual}`);
    }
  }

  if (scopedEvaluation.overTarget.length) {
    logger.log('\nScoped instruction guide(s) over target (soft, not failing):');
    for (const { file, actual, target } of scopedEvaluation.overTarget) {
      logger.log(`- ${file}: ${actual} lines over the ${target}-line target (hard budget ${SCOPED_INSTRUCTIONS[file].budget})`);
    }
  }

  if (budgetFailures.length) {
    logger.error('\nFAIL: always-loaded document(s) over budget:');
    for (const { file, actual, budget } of budgetFailures) {
      logger.error(`- ${file}: ${actual} lines exceeds the ${budget}-line budget`);
    }
    logger.error(
      'These files carry routing and invariant contracts only. Move the overflow into the ' +
      'routed reference document or feature contract it belongs to - do not delete durable content.'
    );
  }

  if (ratchetFailures.length) {
    logger.error('\nFAIL: routed reference document(s) grew:');
    for (const { file, actual, recorded, reason } of ratchetFailures) {
      logger.error(`- ${file}: ${reason} (${recorded === null ? 'unrecorded' : recorded} -> ${actual})`);
    }
    logger.error(
      'Feature-specific contracts belong in docs/features/, historical narration belongs in the ' +
      'project tracker, and only reusable system rules belong here. If the growth is genuinely ' +
      'a reusable rule, raise the baseline deliberately in the same PR.'
    );
  }

  if (scopedEvaluation.budgetFailures.length) {
    logger.error('\nFAIL: scoped instruction guide(s) over budget:');
    for (const { file, actual, budget } of scopedEvaluation.budgetFailures) {
      logger.error(`- ${file}: ${actual} lines exceeds the ${budget}-line budget`);
    }
    logger.error(
      'Scoped guides point at contracts, source, and tests for their area. Keep them as routing ' +
      'pointers and move detail into the routed reference document or feature contract.'
    );
  }

  if (budgetFailures.length || ratchetFailures.length || scopedEvaluation.budgetFailures.length) {
    return false;
  }
  logger.log('\nDocumentation context-budget gate passed.');
  return true;
}

if (require.main === module) {
  const write = process.argv.slice(2).includes('--write');
  try {
    if (!run({ write })) process.exitCode = 1;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

module.exports = {
  BUDGETS,
  RATCHETED,
  SCOPED_INSTRUCTIONS,
  BASELINE_FILE,
  countLines,
  evaluate,
  evaluateScoped,
  measure,
  measureScoped,
  parseBaseline,
  run
};

'use strict';

// Byte-identical HTML bundle drift guard (Project Amora 2.0, A2-03 structure stage).
//
// scripts/build-html.js's bundleHtml() already re-validates the partial sequence (numeric
// prefixes present, unique, contiguous) before it writes anything, so a single rebuild here
// reports BOTH problems this gate exists for: a stale committed public/index.html, and a broken
// public/html/ partial sequence. The rebuild always writes to a repo-local scratch path under
// .local-ci-tmp/ (never to the committed file itself) so this check can never mutate
// public/index.html — see scripts/local-ci/scratch-env.js for the shared scratch-root convention
// and its symlink-safety guard, reused here via cleanDir().

const fs = require('fs');
const path = require('path');

const { bundleHtml, DEFAULT_OUTPUT } = require('./build-html');
const { scratchRoot, assertWithinScratchRoot, assertScratchRootSafe, RM_RETRY_OPTIONS } = require('./local-ci/scratch-env');

const DRIFT_SCRATCH_SUBDIR = 'check-html-drift';

function driftScratchDir({ root } = {}) {
  return path.join(scratchRoot({ root }), DRIFT_SCRATCH_SUBDIR);
}

function checkHtmlDrift({
  rootDir = process.cwd(),
  committedFile = DEFAULT_OUTPUT,
  readFileSyncImpl = fs.readFileSync,
  existsSyncImpl = fs.existsSync,
  rmImpl = fs.rmSync,
  mkdirImpl = fs.mkdirSync,
  mkdtempImpl = fs.mkdtempSync
} = {}) {
  const baseScratch = scratchRoot({ root: rootDir });
  mkdirImpl(baseScratch, { recursive: true });
  assertScratchRootSafe(baseScratch, { root: rootDir });

  const scratchPrefix = path.join(baseScratch, `${DRIFT_SCRATCH_SUBDIR}-`);
  const scratchDir = mkdtempImpl(scratchPrefix);
  assertWithinScratchRoot(scratchDir, { root: rootDir });
  assertScratchRootSafe(scratchDir, { root: rootDir });

  try {
    const scratchOutput = path.join(scratchDir, 'index.html');
    let result;
    try {
      result = bundleHtml({ rootDir, outFile: scratchOutput });
    } catch (err) {
      return { ok: false, reason: err.message };
    }

    const committedPath = path.resolve(rootDir, committedFile);
    if (!existsSyncImpl(committedPath)) {
      return { ok: false, reason: `${committedFile} does not exist; run "npm run build:frontend" and commit the result.` };
    }

    const committedBytes = Buffer.from(readFileSyncImpl(committedPath));
    const builtBytes = Buffer.from(readFileSyncImpl(scratchOutput));
    if (!committedBytes.equals(builtBytes)) {
      return {
        ok: false,
        reason: `${committedFile} is stale: rebuilding ${result.partials.length} HTML partials produced ${builtBytes.length} bytes, ` +
          `but the committed file has ${committedBytes.length} bytes. Run "npm run build:frontend" and commit the result.`,
        partials: result.partials
      };
    }

    return { ok: true, partials: result.partials, bytes: builtBytes.length };
  } finally {
    try {
      rmImpl(scratchDir, RM_RETRY_OPTIONS);
    } catch {
      // Best-effort cleanup
    }
  }
}

function main({ rootDir = process.cwd(), logger = console, exit = process.exit } = {}) {
  const result = checkHtmlDrift({ rootDir });
  if (!result.ok) {
    logger.error(`HTML drift check failed: ${result.reason}`);
    exit(1);
    return;
  }
  logger.log(`${DEFAULT_OUTPUT} is byte-identical to a fresh rebuild from ${result.partials.length} HTML partials (${result.bytes} bytes).`);
  exit(0);
}

if (require.main === module) {
  main();
}

module.exports = {
  DRIFT_SCRATCH_SUBDIR,
  driftScratchDir,
  checkHtmlDrift,
  main
};

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BASELINE_FILE = '.filesize-baseline.json';
const SOFT_LINE_CAP = 800;
const HARD_LINE_CAP = 1200;
const CODE_EXTENSIONS = new Set(['.js', '.mjs', '.ts', '.css', '.html', '.py']);
const EXCLUDED_SEGMENTS = new Set(['node_modules', 'dist', 'coverage', 'timelapse', '.git']);
// Byte-verified third-party bundles/sources under public/vendor/** (chart.umd.min.js,
// simplewebauthn-browser/**) are not first-party code subject to the size ratchet. Scoped to the
// exact public/vendor/ prefix (not any path segment named "vendor") so first-party trees can never
// be silently excluded. Their contents are pinned/verified by scripts/verify-vendor-*.js.
const EXCLUDED_PREFIXES = ['public/vendor/'];
// public/index.css and public/index.html are both generated (build-css.js / build-html.js
// concatenate ordered source partials); the enforced surface is the partials, not the bundle.
const EXCLUDED_FILES = new Set(['package-lock.json', 'public/index.css', 'public/index.html']);

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isMinifiedFile(file) {
  return /(^|\/)[^/]*\.min\.[^/]+$/i.test(file);
}

function isCodeFile(file) {
  const normalized = normalizePath(file);
  if (!normalized || EXCLUDED_FILES.has(normalized)) return false;
  if (normalized.startsWith('docs/')) return false;
  if (isMinifiedFile(normalized)) return false;
  if (normalized.split('/').some(segment => EXCLUDED_SEGMENTS.has(segment))) return false;
  if (EXCLUDED_PREFIXES.some(prefix => normalized.startsWith(prefix))) return false;
  return CODE_EXTENSIONS.has(path.posix.extname(normalized).toLowerCase());
}

function countLines(content) {
  const text = String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (text.length === 0) return 0;
  return text.endsWith('\n') ? text.slice(0, -1).split('\n').length : text.split('\n').length;
}

function trackedFiles({ cwd = process.cwd(), execImpl = execFileSync } = {}) {
  return execImpl('git', ['ls-files', '-z'], { cwd, encoding: 'utf8' })
    .split('\0')
    .map(normalizePath)
    .filter(Boolean);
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

function loadBaseline({
  cwd = process.cwd(),
  baselinePath = BASELINE_FILE,
  readFileSyncImpl = fs.readFileSync
} = {}) {
  const fullPath = path.resolve(cwd, baselinePath);
  return parseBaseline(readFileSyncImpl(fullPath, 'utf8'), { baselinePath });
}

function readLineCounts(files, {
  cwd = process.cwd(),
  readFileSyncImpl = fs.readFileSync
} = {}) {
  const lineCounts = {};
  const readErrors = [];
  for (const file of files.map(normalizePath).filter(isCodeFile).sort()) {
    try {
      lineCounts[file] = countLines(readFileSyncImpl(path.resolve(cwd, file), 'utf8'));
    } catch (err) {
      readErrors.push({ file, message: err.message });
    }
  }
  return { lineCounts, readErrors };
}

function checkFileSizes(files, baseline, {
  cwd = process.cwd(),
  softCap = SOFT_LINE_CAP,
  hardCap = HARD_LINE_CAP,
  readFileSyncImpl = fs.readFileSync
} = {}) {
  const baselineFiles = baseline?.files || {};
  const { lineCounts, readErrors } = readLineCounts(files, { cwd, readFileSyncImpl });
  const warnings = [];
  const failures = [];
  const allowlisted = [];
  const baselineNotes = [];

  for (const [file, lines] of Object.entries(lineCounts)) {
    const baselineLines = baselineFiles[file];
    if (lines > softCap) {
      warnings.push({ file, lines });
    }
    if (lines > hardCap) {
      if (baselineLines === undefined) {
        failures.push({ type: 'new-hard-cap', file, lines, hardCap });
      } else if (lines > baselineLines) {
        failures.push({ type: 'baseline-growth', file, lines, baselineLines });
      } else {
        allowlisted.push({ file, lines, baselineLines });
      }
    }
  }

  for (const [file, baselineLines] of Object.entries(baselineFiles).sort()) {
    const lines = lineCounts[file];
    if (lines === undefined) {
      baselineNotes.push({ type: 'missing-or-excluded', file, baselineLines });
    } else if (lines <= hardCap) {
      baselineNotes.push({ type: 'below-hard-cap', file, lines, baselineLines });
    }
  }

  return {
    ok: failures.length === 0 && readErrors.length === 0,
    checkedFiles: Object.keys(lineCounts).sort(),
    lineCounts,
    warnings,
    failures,
    readErrors,
    allowlisted,
    baselineNotes,
    softCap,
    hardCap
  };
}

function baselineForFiles(files, {
  cwd = process.cwd(),
  hardCap = HARD_LINE_CAP,
  readFileSyncImpl = fs.readFileSync
} = {}) {
  const { lineCounts, readErrors } = readLineCounts(files, { cwd, readFileSyncImpl });
  if (readErrors.length > 0) {
    const first = readErrors[0];
    throw new Error(`Unable to read ${first.file}: ${first.message}`);
  }
  return Object.fromEntries(
    Object.entries(lineCounts)
      .filter(([, lines]) => lines > hardCap)
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

function formatFailure(failure) {
  if (failure.type === 'baseline-growth') {
    return `- ${failure.file}: ${failure.lines} lines (baseline ${failure.baselineLines}; shrink or update intentionally)`;
  }
  return `- ${failure.file}: ${failure.lines} lines (hard cap ${failure.hardCap}; add a baseline only for existing debt)`;
}

function printResult(result, { logger = console } = {}) {
  logger.log('\nFile-size ratchet gate');
  logger.log(`Checked ${result.checkedFiles.length} code files (warn >${result.softCap}, fail >${result.hardCap}).`);

  if (result.warnings.length > 0) {
    logger.log(`\nWARN: ${result.warnings.length} file(s) exceed the ${result.softCap}-line soft cap:`);
    result.warnings.forEach(item => logger.log(`- ${item.file}: ${item.lines} lines`));
  }

  if (result.allowlisted.length > 0) {
    logger.log(`\nAllowlisted over-hard-cap files may not grow beyond .filesize-baseline.json:`);
    result.allowlisted.forEach(item => {
      logger.log(`- ${item.file}: ${item.lines}/${item.baselineLines} lines`);
    });
  }

  if (result.baselineNotes.length > 0) {
    logger.log('\nBaseline cleanup opportunities:');
    result.baselineNotes.forEach(item => {
      if (item.type === 'below-hard-cap') {
        logger.log(`- ${item.file}: ${item.lines} lines is now at or below the hard cap; remove it from the baseline.`);
      } else {
        logger.log(`- ${item.file}: no checked code file found; remove stale baseline entry if this is intentional.`);
      }
    });
  }

  if (result.readErrors.length > 0) {
    logger.error('\nUnable to read file(s) for the size gate:');
    result.readErrors.forEach(item => logger.error(`- ${item.file}: ${item.message}`));
  }

  if (result.failures.length > 0) {
    logger.error('\nFile-size ratchet failures:');
    result.failures.forEach(item => logger.error(formatFailure(item)));
  }

  if (result.ok) {
    logger.log('\nFile-size ratchet passed.');
  } else {
    logger.error('\nFile-size ratchet failed.');
  }
}

function main({
  cwd = process.cwd(),
  execImpl = execFileSync,
  readFileSyncImpl = fs.readFileSync,
  logger = console,
  exit = process.exit
} = {}) {
  let result;
  try {
    const files = trackedFiles({ cwd, execImpl });
    const baseline = loadBaseline({ cwd, readFileSyncImpl });
    result = checkFileSizes(files, baseline, { cwd, readFileSyncImpl });
    printResult(result, { logger });
  } catch (err) {
    logger.error(`File-size ratchet failed to run: ${err.message}`);
    exit(1);
    return;
  }
  exit(result.ok ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = {
  BASELINE_FILE,
  SOFT_LINE_CAP,
  HARD_LINE_CAP,
  CODE_EXTENSIONS,
  normalizePath,
  isCodeFile,
  countLines,
  trackedFiles,
  parseBaseline,
  loadBaseline,
  readLineCounts,
  checkFileSizes,
  baselineForFiles,
  formatFailure,
  printResult,
  main
};

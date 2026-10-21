const fs = require('fs');
const path = require('path');
const { execFileSync } = require('node:child_process');

const HTML_DIR = 'public/html';
const DEFAULT_OUTPUT = 'public/index.html';

function resolveRepoPath(rootDir, file) {
  return path.resolve(rootDir, file);
}

function numericPrefix(file) {
  const match = String(file).match(/^(\d+)(?:[-_.]|$)/);
  return match ? Number.parseInt(match[1], 10) : null;
}

function compareHtmlPartialFilenames(a, b) {
  const prefixA = numericPrefix(a);
  const prefixB = numericPrefix(b);
  const orderA = prefixA === null ? Number.POSITIVE_INFINITY : prefixA;
  const orderB = prefixB === null ? Number.POSITIVE_INFINITY : prefixB;
  if (orderA !== orderB) return orderA - orderB;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function htmlPartialFilenames({ rootDir = process.cwd(), htmlDir = HTML_DIR, readdirSyncImpl = fs.readdirSync } = {}) {
  const dir = resolveRepoPath(rootDir, htmlDir);
  return readdirSyncImpl(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && path.extname(entry.name) === '.html')
    .map(entry => entry.name)
    .sort(compareHtmlPartialFilenames);
}

function htmlPartialPaths({ rootDir = process.cwd(), htmlDir = HTML_DIR } = {}) {
  return htmlPartialFilenames({ rootDir, htmlDir })
    .map(file => resolveRepoPath(rootDir, path.join(htmlDir, file)));
}

// Guards the discovered partial set before it is trusted for ordering: every partial must
// declare a numeric prefix, no two partials may share one, and the used prefixes must form one
// contiguous run (a gap usually means a partial was deleted, renamed, or never saved).
function validatePartialSequence(filenames, { htmlDir = HTML_DIR } = {}) {
  const missingPrefix = filenames.filter(file => numericPrefix(file) === null);
  if (missingPrefix.length > 0) {
    throw new Error(`${htmlDir}: every partial needs a numeric prefix (e.g. "01-name.html"); missing on ${missingPrefix.join(', ')}`);
  }

  const filesByPrefix = new Map();
  for (const file of filenames) {
    const prefix = numericPrefix(file);
    const existing = filesByPrefix.get(prefix) || [];
    existing.push(file);
    filesByPrefix.set(prefix, existing);
  }

  const duplicates = [...filesByPrefix.entries()].filter(([, files]) => files.length > 1);
  if (duplicates.length > 0) {
    const detail = duplicates.map(([prefix, files]) => `${prefix} used by ${files.join(', ')}`).join('; ');
    throw new Error(`${htmlDir}: duplicate partial prefixes are ambiguous: ${detail}`);
  }

  const prefixes = [...filesByPrefix.keys()].sort((a, b) => a - b);
  for (let index = 1; index < prefixes.length; index += 1) {
    if (prefixes[index] !== prefixes[index - 1] + 1) {
      throw new Error(`${htmlDir}: non-contiguous partial prefixes between ${prefixes[index - 1]} and ${prefixes[index]}; add the missing partial or renumber.`);
    }
  }
}

function bundleHtml({ rootDir = process.cwd(), outFile = DEFAULT_OUTPUT, htmlDir = HTML_DIR, fsImpl = fs } = {}) {
  const filenames = htmlPartialFilenames({ rootDir, htmlDir, readdirSyncImpl: fsImpl.readdirSync });
  if (filenames.length === 0) throw new Error(`${htmlDir}: no HTML partials found`);
  validatePartialSequence(filenames, { htmlDir });

  const partialPaths = filenames.map(file => resolveRepoPath(rootDir, path.join(htmlDir, file)));
  const chunks = partialPaths.map(file => fsImpl.readFileSync(file));
  const bundle = Buffer.concat(chunks);
  const outputPath = path.resolve(rootDir, outFile);

  try {
    if (fsImpl.existsSync(outputPath)) {
      const existing = fsImpl.readFileSync(outputPath);
      if (existing.equals(bundle)) {
        return { outputPath, bytes: bundle.length, partials: filenames, skipped: true };
      }
    }
  } catch {
    // Proceed with atomic write if existence check or read fails
  }

  const temporaryPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
  fsImpl.mkdirSync(path.dirname(outputPath), { recursive: true });
  try {
    fsImpl.writeFileSync(temporaryPath, bundle);
    fsImpl.renameSync(temporaryPath, outputPath);
  } catch (error) {
    try { fsImpl.rmSync(temporaryPath, { force: true }); } catch { /* preserve original failure */ }
    throw error;
  }
  return { outputPath, bytes: bundle.length, partials: filenames };
}

function parseArgs(argv) {
  const args = { outFile: DEFAULT_OUTPUT };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--out') {
      const value = argv[index + 1];
      if (!value) throw new Error('--out requires a path');
      args.outFile = value;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function main({ argv = process.argv.slice(2), rootDir = process.cwd(), logger = console, exit = process.exit } = {}) {
  try {
    const { outFile } = parseArgs(argv);
    execFileSync(process.execPath, [path.resolve(rootDir, 'scripts/build-keeper-icon.mjs'), '--check'], { cwd: rootDir, stdio: 'inherit' });
    const result = bundleHtml({ rootDir, outFile });
    logger.log(`Built ${path.relative(rootDir, result.outputPath)} from ${result.partials.length} HTML partials (${result.bytes} bytes).`);
    exit(0);
  } catch (err) {
    logger.error(`HTML build failed: ${err.message}`);
    exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  HTML_DIR,
  DEFAULT_OUTPUT,
  numericPrefix,
  htmlPartialFilenames,
  htmlPartialPaths,
  validatePartialSequence,
  bundleHtml,
  parseArgs,
  main
};

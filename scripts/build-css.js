const fs = require('fs');
const path = require('path');
const { transform } = require('lightningcss');

const CSS_DIR = 'public/css';
const DEFAULT_OUTPUT = 'public/index.css';

// Lightning CSS encodes a browser version as (major << 16) | (minor << 8) | patch.
function browserVersion(major, minor = 0) {
  return (major << 16) | (minor << 8);
}

// Supported browser baseline for the served stylesheet.
//
// This is NOT a size knob: minifying without explicit targets makes Lightning CSS assume the
// newest browsers and rewrite every `(max-width: 768px)` media query into range syntax
// (`(width <= 768px)`), which older Safari/Chromium silently ignore — the responsive rules would
// simply not apply and mobile keeper flows would render at desktop widths. Pinning the baseline
// keeps the legacy media-query syntax.
//
// The floor is set by what the source partials already require: `color-mix()` (used ~78 times for
// accent/status surfaces) needs Safari 16.2, Chrome/Edge 111, and Firefox 113. Minification must
// never narrow support below the source, so these are the oldest browsers the CSS itself supports.
// Raise a version only alongside a deliberate decision to drop those browsers.
const BROWSER_TARGETS = {
  safari: browserVersion(16, 2),
  ios_saf: browserVersion(16, 2),
  chrome: browserVersion(111),
  edge: browserVersion(111),
  firefox: browserVersion(113)
};

function resolveRepoPath(rootDir, file) {
  return path.resolve(rootDir, file);
}

function numericPrefix(file) {
  const match = String(file).match(/^(\d+)(?:[-_.]|$)/);
  return match ? Number.parseInt(match[1], 10) : Number.POSITIVE_INFINITY;
}

function compareCssPartialFilenames(a, b) {
  const prefixA = numericPrefix(a);
  const prefixB = numericPrefix(b);
  if (prefixA !== prefixB) return prefixA - prefixB;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function cssPartialFilenames({ rootDir = process.cwd(), cssDir = CSS_DIR, readdirSyncImpl = fs.readdirSync } = {}) {
  const dir = resolveRepoPath(rootDir, cssDir);
  return readdirSyncImpl(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && path.extname(entry.name) === '.css')
    .map(entry => entry.name)
    .sort(compareCssPartialFilenames);
}

function cssPartialPaths({ rootDir = process.cwd(), cssDir = CSS_DIR } = {}) {
  return cssPartialFilenames({ rootDir, cssDir })
    .map(file => resolveRepoPath(rootDir, path.join(cssDir, file)));
}

function bundleCss({
  rootDir = process.cwd(),
  outFile = DEFAULT_OUTPUT,
  cssDir = CSS_DIR,
  transformImpl = transform,
  targets = BROWSER_TARGETS,
  fsImpl = fs
} = {}) {
  const partialPaths = cssPartialPaths({ rootDir, cssDir });
  const chunks = partialPaths.map(file => fsImpl.readFileSync(file));
  const source = Buffer.concat(chunks);
  const bundle = Buffer.from(transformImpl({ filename: 'index.css', code: source, minify: true, targets }).code);
  const outputPath = path.resolve(rootDir, outFile);

  try {
    if (fsImpl.existsSync(outputPath)) {
      const existing = fsImpl.readFileSync(outputPath);
      if (existing.equals(bundle)) {
        return { outputPath, bytes: bundle.length, partials: partialPaths.map(file => path.basename(file)), skipped: true };
      }
    }
  } catch {
    // Proceed with atomic write if check fails
  }

  const temporaryPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
  fsImpl.mkdirSync(path.dirname(outputPath), { recursive: true });
  try {
    fsImpl.writeFileSync(temporaryPath, bundle);
    fsImpl.renameSync(temporaryPath, outputPath);
  } catch (error) {
    try { fsImpl.rmSync(temporaryPath, { force: true }); } catch { /* preserve the original failure */ }
    throw error;
  }
  return { outputPath, bytes: bundle.length, partials: partialPaths.map(file => path.basename(file)) };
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
    const result = bundleCss({ rootDir, outFile });
    logger.log(`Built ${path.relative(rootDir, result.outputPath)} from ${result.partials.length} CSS partials (${result.bytes} bytes).`);
    exit(0);
  } catch (err) {
    logger.error(`CSS build failed: ${err.message}`);
    exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  CSS_DIR,
  DEFAULT_OUTPUT,
  cssPartialFilenames,
  cssPartialPaths,
  bundleCss,
  parseArgs,
  main
};

const { execFileSync } = require('child_process');
const fs = require('fs');

const { HTML_DIR: HTML_PARTIALS_DIR } = require('./build-html');

function stagedFiles({ execImpl = execFileSync, logger = console, exit = process.exit, deletedOnly = false } = {}) {
  try {
    return execImpl('git', ['diff', '--cached', '--name-only', ...(deletedOnly ? ['--diff-filter=D'] : [])], { encoding: 'utf8' })
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean);
  } catch (err) {
    logger.error('Unable to inspect staged files for design drift:', err.message);
    exit(1);
  }
}

function stagedFileReader(execImpl = execFileSync) {
  return (file, encoding = 'utf8') => execImpl('git', ['show', `:${file}`], { encoding });
}

const designSurfacePatterns = [
  /^public\/.*\.(css|html)$/,
  /^public\/(app|components)\.js$/,
  /^public\/app\/.*\.(js|mjs)$/,
  /^lib\/services\/auth\.js$/,
  /^vite\.config\.(js|mjs|cjs)$/,
  /^vitest\.config\.(js|mjs|cjs)$/,
  /^tests\/visual\//,
  /^playwright\.config\.js$/,
  /^DESIGN\.md$/,
  /^AGENTS\.md$/,
  /^\.github\/copilot-instructions\.md$/
];

function designFilesFor(files) {
  return files.filter(file => designSurfacePatterns.some(pattern => pattern.test(file)));
}

const formControlTagPattern = /<(input|select|textarea|label|button)\b[\s\S]*?>/gi;
const styleAttrPattern = /\sstyle\s*=\s*(?:(["'])([\s\S]*?)\1|([^\s>]+))/i;
const serverRenderedShellPath = 'lib/services/auth.js';
const firstPaintShellPattern = /^public\/.*\.html$/;
// public/html/* are numeric-prefixed source partials assembled by build-html.js; individually
// they are HTML fragments, not standalone documents, so the full-document first-paint contract
// (checked below) only applies to the generated public/index.html and other real document shells.
const htmlPartialPattern = new RegExp(`^${HTML_PARTIALS_DIR}/`);
const firstPaintContract = Object.freeze({
  colorScheme: '<meta name="color-scheme" content="dark">',
  themeColor: '<meta name="theme-color" content="#050d05">',
  canvasStyle: '<style>html,body{background:#050d05;color:#f1f8f1}</style>'
});
const appSplashContract = Object.freeze({
  criticalStyle: '<style id="app-loading-splash-critical">',
  markup: '<section id="app-loading-splash" role="status"',
  failSafe: '<script id="app-loading-splash-failsafe">'
});

function firstPaintShellFiles(files) {
  return files.filter(file => (firstPaintShellPattern.test(file) && !htmlPartialPattern.test(file)) || file === serverRenderedShellPath);
}

function firstPaintContractViolations(files, { readFileSyncImpl = fs.readFileSync } = {}) {
  return firstPaintShellFiles(files).flatMap(file => {
    let content;
    try {
      content = String(readFileSyncImpl(file, 'utf8'));
    } catch (_) {
      return [];
    }
    const documentStart = content.toLowerCase().indexOf('<!doctype html');
    const documentContent = documentStart === -1 ? content : content.slice(documentStart);
    const sharedAuthMarker = content.includes('criticalFirstPaintContract') && documentContent.includes('${criticalFirstPaintContract}')
      ? '${criticalFirstPaintContract}'
      : content.includes('function criticalFirstPaint(nonce)') && documentContent.includes('${criticalFirstPaint(nonce)}')
        ? '${criticalFirstPaint(nonce)}'
        : null;
    const usesSharedAuthContract = file === serverRenderedShellPath && Boolean(sharedAuthMarker);
    const contractSource = usesSharedAuthContract ? content : documentContent;
    const headEnd = documentContent.indexOf('</head>');
    const charsetIndex = documentContent.indexOf('<meta charset');
    const viewportIndex = documentContent.indexOf('<meta name="viewport"');
    const markers = Object.entries(firstPaintContract);
    const missing = markers
      .filter(([, marker]) => !contractSource.includes(marker))
      .map(([name]) => `${file}: missing critical ${name} first-paint contract.`);
    if (missing.length > 0) return missing;

    const sharedContractIndex = documentContent.indexOf(sharedAuthMarker || '${criticalFirstPaintContract}');
    const contractStart = usesSharedAuthContract
      ? sharedContractIndex
      : documentContent.indexOf(firstPaintContract.colorScheme);
    const contractEnd = usesSharedAuthContract
      ? sharedContractIndex + sharedAuthMarker.length
      : documentContent.indexOf(firstPaintContract.canvasStyle) + firstPaintContract.canvasStyle.length;
    const firstExternalResource = Math.min(
      ...['<link', '<script'].map(marker => {
        const index = documentContent.indexOf(marker);
        return index === -1 ? Number.MAX_SAFE_INTEGER : index;
      })
    );
    const placementViolation = charsetIndex === -1 || viewportIndex === -1 ||
      contractStart === -1 || charsetIndex > viewportIndex || viewportIndex > contractStart ||
      (!usesSharedAuthContract &&
        (documentContent.indexOf(firstPaintContract.colorScheme) > documentContent.indexOf(firstPaintContract.themeColor) ||
        documentContent.indexOf(firstPaintContract.themeColor) > documentContent.indexOf(firstPaintContract.canvasStyle))) ||
      contractEnd > headEnd || contractEnd > firstExternalResource;
    return placementViolation
      ? [`${file}: critical first-paint contract must follow charset/viewport and precede external resources.`]
      : [];
  });
}

function appSplashContractViolations(files, { readFileSyncImpl = fs.readFileSync } = {}) {
  if (!files.includes('public/index.html')) return [];
  let content;
  try {
    content = String(readFileSyncImpl('public/index.html', 'utf8'));
  } catch (_) {
    return [];
  }
  const missing = Object.entries(appSplashContract)
    .filter(([, marker]) => !content.includes(marker))
    .map(([name]) => `public/index.html: missing app-shell splash ${name} contract.`);
  if (missing.length) return missing;
  const canvasEnd = content.indexOf(firstPaintContract.canvasStyle) + firstPaintContract.canvasStyle.length;
  const styleStart = content.indexOf(appSplashContract.criticalStyle);
  const bodyStart = content.indexOf('<body>');
  const markupStart = content.indexOf(appSplashContract.markup);
  const failSafeStart = content.indexOf(appSplashContract.failSafe);
  const firstShellContent = content.indexOf('<div class="glass-bg">');
  const firstExternalResource = Math.min(
    ...['<link', '<script src=', '<script type='].map(marker => {
      const index = content.indexOf(marker);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    })
  );
  if (
    styleStart < canvasEnd || styleStart > firstExternalResource ||
    markupStart < bodyStart || markupStart > failSafeStart ||
    failSafeStart > firstShellContent
  ) {
    return ['public/index.html: app-shell splash critical style, markup, and fail-safe must precede external resources and dashboard content.'];
  }
  return [];
}

function inlineFormStyleViolations(files, { readFileSyncImpl = fs.readFileSync } = {}) {
  return files
    .filter(file => /^(public\/.*\.(html|js)|server\.js)$/.test(file))
    .flatMap(file => {
      let content;
      try {
        content = readFileSyncImpl(file, 'utf8');
      } catch (_) {
        return [];
      }
      const text = String(content);
      return [...text.matchAll(formControlTagPattern)].flatMap(match => {
        const tagName = String(match[1] || '').toLowerCase();
        const style = match[0].match(styleAttrPattern);
        if (!style) return [];
        const isFormControl = ['input', 'select', 'textarea', 'label'].includes(tagName);
        const styleValue = style[2] || style[3] || '';
        const isButtonBlocker = tagName === 'button' && /\b(background|font-size|padding)\b/i.test(styleValue);
        if (!isFormControl && !isButtonBlocker) return [];
        const line = text.slice(0, match.index).split('\n').length;
        return [{
          file,
          line,
          content: match[0].replace(/\s+/g, ' ').trim()
        }];
      });
    });
}

function checkDesignDrift(files, { env = process.env, logger = console, readFileSyncImpl = fs.readFileSync, deletedFiles = [] } = {}) {
  const designFiles = designFilesFor(files);
  // Deletions still affect design and require review, but have no index content
  // to inspect. Never consult working-tree existence for a staged-file decision.
  const deleted = new Set(deletedFiles);
  const contentFiles = files.filter(file => !deleted.has(file));
  const formStyleViolations = inlineFormStyleViolations(contentFiles, { readFileSyncImpl });
  const firstPaintViolations = firstPaintContractViolations(contentFiles, { readFileSyncImpl });
  const appSplashViolations = appSplashContractViolations(contentFiles, { readFileSyncImpl });

  if (designFiles.length === 0 && formStyleViolations.length === 0 && firstPaintViolations.length === 0 && appSplashViolations.length === 0) {
    return { ok: true, designFiles, formStyleViolations, firstPaintViolations, appSplashViolations };
  }

  const designGuideStaged = contentFiles.includes('DESIGN.md');
  const explicitlyReviewed = env.DESIGN_REVIEWED === '1';

  logger.log('\nPicasso design-system gate');
  if (designFiles.length > 0) {
    logger.log('Design-affecting staged files:');
    designFiles.forEach(file => logger.log(`- ${file}`));
    logger.log('\nBefore committing design-affecting work, verify:');
    logger.log('- DESIGN.md still describes the behavior and rules you changed.');
    logger.log('- /style-guide includes new or changed reusable components/states.');
    logger.log('- tests/visual baselines were updated when the style-guide changed intentionally.');
    logger.log('- Relevant external design assets/screenshots/plans were consulted when available.');
  }

  if (formStyleViolations.length > 0) {
    logger.error('\nInline form/control styles are not allowed after the Picasso Forms sweep:');
    formStyleViolations.forEach(item => logger.error(`- ${item.file}:${item.line}: ${item.content}`));
    logger.error('Move form control, label, or button visual styles into public/index.css classes.');
    return { ok: false, designFiles, formStyleViolations };
  }

  if (firstPaintViolations.length > 0) {
    logger.error('\nCritical first-paint canvas contract violations:');
    firstPaintViolations.forEach(violation => logger.error(`- ${violation}`));
    return { ok: false, designFiles, formStyleViolations, firstPaintViolations };
  }

  if (appSplashViolations.length > 0) {
    logger.error('\nMain app loading-splash contract violations:');
    appSplashViolations.forEach(violation => logger.error(`- ${violation}`));
    return { ok: false, designFiles, formStyleViolations, firstPaintViolations, appSplashViolations };
  }

  if (designGuideStaged) {
    logger.log('\nDESIGN.md is staged, so the design guide moved with this change.');
    return { ok: true, designFiles, formStyleViolations, firstPaintViolations };
  }

  if (explicitlyReviewed) {
    logger.log('\nDESIGN_REVIEWED=1 set; continuing after explicit design-guide review.');
    return { ok: true, designFiles, formStyleViolations, firstPaintViolations };
  }

  logger.error('\nDesign guide not staged.');
  logger.error('Update DESIGN.md if design intent changed, or rerun the commit with DESIGN_REVIEWED=1 only after confirming DESIGN.md and related design assets are still current.');
  return { ok: false, designFiles, formStyleViolations };
}

function main({ execImpl = execFileSync, env = process.env, logger = console, exit = process.exit } = {}) {
  const files = stagedFiles({ execImpl, logger, exit });
  const deletedFiles = stagedFiles({ execImpl, logger, exit, deletedOnly: true });
  const result = checkDesignDrift(files || [], { env, logger, deletedFiles, readFileSyncImpl: stagedFileReader(execImpl) });
  exit(result.ok ? 0 : 1);
}

if (require.main === module) {
  main();
}

module.exports = {
  stagedFiles,
  stagedFileReader,
  designFilesFor,
  inlineFormStyleViolations,
  firstPaintShellFiles,
  firstPaintContractViolations,
  appSplashContractViolations,
  checkDesignDrift,
  main
};

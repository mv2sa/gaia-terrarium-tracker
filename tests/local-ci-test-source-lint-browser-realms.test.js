'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createSourceLintEngine,
  lintSelectedTestSources,
} = require('../scripts/local-ci/test-source-lint');
const {
  createBrowserSourceLintEngine,
  effectiveBrowserConfigIsSafe,
} = require('../scripts/local-ci/test-source-lint-config');

const repositoryRoot = path.resolve(__dirname, '..');
const helperPath = 'tests/smoke/trends-loading-helpers.js';
const entryPath = 'tests/virtual.test.js';
const originalHelper = fs.readFileSync(path.join(repositoryRoot, helperPath), 'utf8');

async function lintHelper(source = originalHelper, entrySource = "require('./smoke/trends-loading-helpers');\ntest('fixture', () => {});\n") {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'source-lint-browser-realms-'));
  try {
    const helperAbsolute = path.join(rootDir, helperPath);
    fs.mkdirSync(path.dirname(helperAbsolute), { recursive: true });
    fs.writeFileSync(helperAbsolute, source);
    const entryAbsolute = path.join(rootDir, entryPath);
    fs.mkdirSync(path.dirname(entryAbsolute), { recursive: true });
    fs.writeFileSync(entryAbsolute, entrySource);
    return await lintSelectedTestSources([entryPath], { rootDir });
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
}

function addToHelper(name, content) {
  const marker = `async function ${name}(`;
  const start = originalHelper.indexOf(marker);
  if (start < 0) throw new Error(`Missing reviewed helper ${name}`);
  const bodyStart = originalHelper.indexOf(') {', start) + 2;
  if (bodyStart < 2) throw new Error(`Missing helper body ${name}`);
  return `${originalHelper.slice(0, bodyStart + 1)}\n${content}\n${originalHelper.slice(bodyStart + 1)}`;
}

describe('selected-source lint browser realms', () => {
  test('uses browser globals only in the four reviewed inline Playwright callbacks', async () => {
    const result = await lintHelper();
    expect(result).toEqual({
      ok: true,
      files: [entryPath, helperPath],
      diagnostics: [],
    });
  });

  test('browser engine admits browser globals and forbids Node and Jest globals', async () => {
    const eslint = createBrowserSourceLintEngine(repositoryRoot);
    const filePath = path.join(repositoryRoot, helperPath);
    const config = await eslint.calculateConfigForFile(filePath);
    expect(effectiveBrowserConfigIsSafe(config)).toBe(true);
    expect(config.rules['no-undef'][0]).toBe(2);
    expect(config.languageOptions.sourceType).toBe('script');
    expect(config.languageOptions.globals.window).toBeDefined();
    expect(config.languageOptions.globals.document).toBeDefined();
    for (const name of ['module', 'exports', 'process', 'require', 'jest', 'Buffer', '__dirname', '__filename', 'global']) {
      expect(Object.hasOwn(config.languageOptions.globals, name)).toBe(false);
    }
    const [result] = await eslint.lintText('(function () { window.location.href; });', { filePath });
    expect(result.messages.filter(message => message.ruleId === 'no-undef')).toEqual([]);
  });

  test.each(['module', 'exports', 'require', 'process', 'jest', 'Buffer', '__dirname', '__filename', 'global'])(
    'browser engine reports %s as undefined in an isolated callback probe', async name => {
      const eslint = createBrowserSourceLintEngine(repositoryRoot);
      const filePath = path.join(repositoryRoot, helperPath);
      const [result] = await eslint.lintText(`(() => { void ${name}; });`, { filePath });
      expect(result.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ ruleId: 'no-undef', messageId: 'undef' }),
      ]));
    },
  );

  test('Node source lint still admits CommonJS, Node, and Jest names outside browser callbacks', async () => {
    const eslint = createSourceLintEngine(repositoryRoot);
    const filePath = path.join(repositoryRoot, 'tests/local-ci-test-source-lint.test.js');
    const config = await eslint.calculateConfigForFile(filePath);
    expect(config.languageOptions.sourceType).toBe('commonjs');
    const [result] = await eslint.lintText(
      'module.exports = exports; void require; void process; jest.fn();',
      { filePath },
    );
    expect(result.messages.filter(message => message.ruleId === 'no-undef')).toEqual([]);
  });

  test.each([
    ['browser typo', source => source.replace(
      'window.__delayAfterRender = initialDelay;',
      'window.__delayAfterRender = initialDelay; browserTypoSentinel();',
    )],
    ['outer Node capture inside callback', source => `const outerCaptureSentinel = 1;\n${source.replace(
      'window.__delayAfterRender = initialDelay;',
      'window.__delayAfterRender = initialDelay; void outerCaptureSentinel;',
    )}`],
    ['inline no-undef disable comment', source => source.replace(
      'window.__delayAfterRender = initialDelay;',
      '/* eslint-disable no-undef */\n    window.__delayAfterRender = initialDelay; browserInlineDisableSentinel();',
    )],
  ])('keeps strict no-undef inside browser callbacks: %s', async (_label, mutate) => {
    const result = await lintHelper(mutate(originalHelper));
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: helperPath, code: 'lint-failed', rule: 'no-undef' }),
    ]));
  });

  test.each(['module', 'exports', 'process', 'jest', 'Buffer', '__dirname', '__filename', 'global'])(
    'actual reviewed helper rejects %s inside the browser callback', async name => {
      const source = originalHelper.replace(
        'window.__delayAfterRender = initialDelay;',
        `window.__delayAfterRender = initialDelay; void ${name};`,
      );
      const result = await lintHelper(source);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ file: helperPath, code: 'lint-failed', rule: 'no-undef' }),
      ]));
    },
  );

  test('actual helper require reference remains rejected by the original static loader guard', async () => {
    const source = originalHelper.replace(
      'window.__delayAfterRender = initialDelay;',
      'window.__delayAfterRender = initialDelay; void require;',
    );
    const result = await lintHelper(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('unsafe-helper-import');
  });

  test.each([
    ['top-level browser global', 'window.outsideBrowserRealmSentinel = true;'],
    ['arbitrary object evaluate', 'function unreviewed(value) { return value.evaluate(() => window.unreviewedRealmSentinel); }'],
  ])('does not grant browser globals outside a reviewed callback: %s', async (_label, source) => {
    const result = await lintHelper(`${originalHelper}\n${source}\n`);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: helperPath, code: 'lint-failed', rule: 'no-undef' }),
    ]));
  });

  test.each([
    ['shadowed page receiver', addToHelper('installChartPaintInstrumentation', '  { const page = {}; page.evaluate(() => window.shadowedPageSentinel); }')],
    ['reassigned page parameter', addToHelper('installChartPaintInstrumentation', '  page = otherPage;')],
    ['reassigned locator binding', originalHelper.replace(
      'const card = page.locator(`.trend-chart-card[data-chart-key="${key}"]`);',
      'const card = page.locator(`.trend-chart-card[data-chart-key="${key}"]`); card = otherLocator;',
    )],
    ['shadowed locator receiver', originalHelper.replace(
      'const card = page.locator(`.trend-chart-card[data-chart-key="${key}"]`);',
      'const card = page.locator(`.trend-chart-card[data-chart-key="${key}"]`); { const card = {}; card.evaluate(() => window.shadowedLocatorSentinel); }',
    )],
  ])('fails closed when reviewed receiver provenance is invalid: %s', async (_label, source) => {
    const result = await lintHelper(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('browser-realm-invalid');
  });

  test.each([
    ['indirect callback', 'page.evaluate(browserCallback);'],
    ['string callback', "page.evaluate('window.location.href');"],
    ['file callback option', "page.addInitScript({ path: '/tmp/browser-init.js' });"],
  ])('refuses unsupported Playwright callback forms: %s', async (_label, call) => {
    const source = originalHelper.replace('  }, delay);\n}', `  }, delay);\n  ${call}\n}`);
    const result = await lintHelper(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].code).toBe('browser-realm-invalid');
  });

  test('maps multiline CRLF and Unicode-before-callback diagnostics to the original source location', async () => {
    let source = originalHelper.replace(/\r?\n/g, '\r\n');
    source = `// realm marker 🐢\r\n${source.replace(
      'window.__delayAfterRender = initialDelay;',
      'window.__delayAfterRender = initialDelay;\r\n    browserOffsetSentinel();',
    )}`;
    source = source.replace('(initialDelay) => {', '(initialDelay = 1) => {');
    const expectedLine = source.slice(0, source.indexOf('browserOffsetSentinel')).split('\r\n').length;
    const result = await lintHelper(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: helperPath, line: expectedLine, rule: 'no-undef' }),
    ]));
  });

  test('maps a same-line Unicode-prefixed callback parameter-default error to exact original line and column', async () => {
    const source = originalHelper.replace(
      'await page.addInitScript((initialDelay) => {',
      'await page.addInitScript(/* 🐢 */ (initialDelay = browserDefaultSentinel) => {',
    );
    const marker = 'browserDefaultSentinel';
    const offset = source.indexOf(marker);
    const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
    const expectedLine = source.slice(0, offset).split('\n').length;
    const expectedColumn = offset - lineStart + 1;
    const result = await lintHelper(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({
        file: helperPath,
        line: expectedLine,
        column: expectedColumn,
        code: 'lint-failed',
        rule: 'no-undef',
      }),
    ]));
  });
});

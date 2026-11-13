'use strict';

const ESLint = require('eslint').ESLint;
const globals = require('globals');

const REQUIRED_GLOBALS = Object.freeze(['process', 'require', 'describe', 'expect', 'jest']);
const REQUIRED_BROWSER_GLOBALS = Object.freeze(['window', 'document', 'getComputedStyle']);
const FORBIDDEN_BROWSER_GLOBALS = Object.freeze([
  'process', 'require', 'module', 'exports', '__dirname', '__filename', 'Buffer', 'global',
  'setImmediate', 'clearImmediate', 'jest', 'describe', 'test', 'it', 'expect',
  'beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'fit', 'fdescribe', 'xit', 'xtest',
]);

function ruleSeverity(rule) {
  const severity = Array.isArray(rule) ? rule[0] : rule;
  return severity === 'error' ? 2 : severity === 'warn' ? 1 : severity;
}

function effectiveConfigIsSafe(config) {
  if (!config || !config.languageOptions || !config.languageOptions.globals) return false;
  if (!config.rules || ruleSeverity(config.rules['no-undef']) !== 2) return false;
  return REQUIRED_GLOBALS.every(name => Object.hasOwn(config.languageOptions.globals, name));
}

function effectiveBrowserConfigIsSafe(config) {
  if (!config || !config.languageOptions || !config.languageOptions.globals) return false;
  if (config.languageOptions.sourceType !== 'script') return false;
  if (!config.rules || ruleSeverity(config.rules['no-undef']) !== 2) return false;
  const configuredGlobals = config.languageOptions.globals;
  return REQUIRED_BROWSER_GLOBALS.every(name => Object.hasOwn(configuredGlobals, name))
    && FORBIDDEN_BROWSER_GLOBALS.every(name => !Object.hasOwn(configuredGlobals, name));
}

/**
 * Creates the isolated flat-config ESLint engine used by the selected-source checker.
 *
 * @param {string} rootDir Absolute repository root.
 * @param {typeof ESLint} [ESLintClass] Optional ESLint constructor for focused tests.
 * @returns {import('eslint').ESLint}
 */
function createSourceLintEngine(rootDir, ESLintClass = ESLint) {
  const nodeAndJestGlobals = { ...globals.node, ...globals.jest };
  return new ESLintClass({
    cwd: rootDir,
    allowInlineConfig: false,
    overrideConfigFile: true,
    overrideConfig: [{
      files: ['**/*.js'],
      languageOptions: {
        ecmaVersion: 'latest',
        sourceType: 'commonjs',
        globals: nodeAndJestGlobals,
      },
      rules: { 'no-undef': 'error' },
    }],
  });
}

/** Creates the isolated browser-realm ESLint engine used only for reviewed Playwright callbacks. */
function createBrowserSourceLintEngine(rootDir, ESLintClass = ESLint) {
  return new ESLintClass({
    cwd: rootDir,
    allowInlineConfig: false,
    overrideConfigFile: true,
    overrideConfig: [{
      files: ['**/*.js'],
      languageOptions: {
        ecmaVersion: 'latest',
        sourceType: 'script',
        globals: { ...globals.browser },
      },
      rules: { 'no-undef': 'error' },
    }],
  });
}

module.exports = {
  createSourceLintEngine,
  effectiveConfigIsSafe,
  createBrowserSourceLintEngine,
  effectiveBrowserConfigIsSafe,
};

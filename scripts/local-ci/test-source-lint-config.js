'use strict';

const ESLint = require('eslint').ESLint;
const globals = require('globals');

const REQUIRED_GLOBALS = Object.freeze(['process', 'require', 'describe', 'expect', 'jest']);

function ruleSeverity(rule) {
  const severity = Array.isArray(rule) ? rule[0] : rule;
  return severity === 'error' ? 2 : severity === 'warn' ? 1 : severity;
}

function effectiveConfigIsSafe(config) {
  if (!config || !config.languageOptions || !config.languageOptions.globals) return false;
  if (!config.rules || ruleSeverity(config.rules['no-undef']) !== 2) return false;
  return REQUIRED_GLOBALS.every(name => Object.hasOwn(config.languageOptions.globals, name));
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

module.exports = { createSourceLintEngine, effectiveConfigIsSafe };

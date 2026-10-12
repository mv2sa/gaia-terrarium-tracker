'use strict';

const path = require('path');
const { createRequire } = require('module');

// --showConfig is Jest's public, normalized configuration interface. The public jest-util
// glob matcher preserves Jest's micromatch semantics (including ordered negative globs).
// Resolve it from Jest's installation, not a private build file or an assumed hoisted package.
function coverageInventory(root, io, normalized, jestBin) {
  if (!normalized || !Array.isArray(normalized.configs) || normalized.configs.length !== 1) {
    throw new Error('UNSUPPORTED_JEST_COVERAGE_CONFIG: exactly one project required');
  }
  const config = normalized.configs[0];
  const global = normalized.globalConfig;
  if (config.rootDir !== root || !global || global.coverageProvider !== 'babel' ||
      global.collectCoverage !== true || !Array.isArray(global.collectCoverageFrom) ||
      global.collectCoverageFrom.length === 0 || !Array.isArray(config.roots) ||
      config.roots.length !== 1 || config.roots[0] !== root) {
    throw new Error('UNSUPPORTED_JEST_COVERAGE_CONFIG: root/collection/provider');
  }
  for (const key of ['testMatch', 'testRegex', 'testPathIgnorePatterns', 'coveragePathIgnorePatterns',
    'setupFiles', 'setupFilesAfterEnv', 'forceCoverageMatch', 'modulePathIgnorePatterns']) {
    if (!Array.isArray(config[key]) || config[key].some(value => typeof value !== 'string')) {
      throw new Error(`UNSUPPORTED_JEST_COVERAGE_CONFIG: ${key}`);
    }
  }
  if (config.forceCoverageMatch.length || config.haste?.enableSymlinks || global.changedSince ||
      global.onlyChanged || global.findRelatedTests || global.collectCoverageOnlyFrom) {
    throw new Error('UNSUPPORTED_JEST_COVERAGE_CONFIG: forced/changed/symlink collection');
  }
  const jestRequire = createRequire(jestBin);
  const { globsToMatcher } = jestRequire('jest-util');
  if (typeof globsToMatcher !== 'function') throw new Error('UNSUPPORTED_JEST_COVERAGE_CONFIG: glob matcher unavailable');
  const tests = globsToMatcher(config.testMatch);
  const collect = globsToMatcher(global.collectCoverageFrom);
  const regexes = key => config[key].map(pattern => new RegExp(pattern));
  const ignoredTests = regexes('testPathIgnorePatterns');
  const testRegex = regexes('testRegex');
  const ignoredCoverage = regexes('coveragePathIgnorePatterns');
  const ignoredModules = regexes('modulePathIgnorePatterns');
  const setup = new Set([...config.setupFiles, ...config.setupFilesAfterEnv, config.globalSetup, config.globalTeardown]);
  const matches = (patterns, file) => patterns.some(pattern => pattern.test(file));
  const eligible = name => {
    const file = path.join(root, name);
    if (!collect(name) || matches(ignoredCoverage, file) || matches(ignoredModules, file) || setup.has(file)) return false;
    if (name.split('/').some(part => part === 'node_modules' || part === '__mocks__')) return false;
    // Jest deliberately instruments test-looking paths when testPathIgnorePatterns excludes them
    // from test discovery. Merely ending in .test.js is not enough to exclude a source.
    if (!matches(ignoredTests, file) && (matches(testRegex, file) || tests(file))) return false;
    return true;
  };
  const files = [];
  function walk(dir) {
    if (io.realpathSync(path.join(root, dir)) !== path.join(root, dir)) throw new Error('SYMLINK_SOURCE_INVENTORY');
    for (const entry of io.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const name = path.posix.join(dir, entry.name);
      if (entry.name === 'node_modules' || entry.name === '__mocks__' || matches(ignoredModules, path.join(root, name))) continue;
      if (entry.isSymbolicLink()) throw new Error('SYMLINK_SOURCE_INVENTORY');
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile() && name.endsWith('.js') && eligible(name)) files.push(name);
    }
  }
  const server = path.join(root, 'server.js');
  if (!io.lstatSync(server).isFile() || io.realpathSync(server) !== server) throw new Error('MISSING_SERVER_SOURCE');
  if (eligible('server.js')) files.push('server.js');
  for (const dir of ['lib', 'routes', 'scripts']) walk(dir);
  return files.sort();
}

module.exports = { coverageInventory };

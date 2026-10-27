'use strict';

const path = require('path');
const { createCoverageMap } = require('istanbul-lib-coverage');

const GLUE_POLICY = Object.freeze({ statements: 98, branches: 95, functions: 98, lines: 98 });
const COVERAGE_POLICY = Object.freeze({
  backend: Object.freeze({ statements: 100, branches: 100, functions: 100, lines: 100 }),
  glue: GLUE_POLICY,
  expanded: Object.freeze({ statements: 90, branches: 85, functions: 90, lines: 90 })
});
const EXPANDED_COVERAGE_GLOBS = Object.freeze(['server.js', 'lib/**/*.js', 'routes/**/*.js', 'scripts/**/*.js']);
// Positive, source-reviewed exceptions only. runtime-context merely freezes and
// forwards injected dependencies; it makes no authorization/response decisions.
// Route mounting, application middleware, recovery and security stay core.
const REVIEWED_GLUE_FILES = new Set(['lib/runtime-context.js']);
const metrics = ['statements', 'branches', 'functions', 'lines'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const eligible = file => file === 'server.js' || /^(?:lib|routes|scripts)\/.+\.js$/.test(file);
const backend = file => /^(?:lib|routes)\/.+\.js$/.test(file);

function isGlue(file) {
  return REVIEWED_GLUE_FILES.has(file);
}

function relativeFile(file, root) {
  if (typeof file !== 'string' || !file || file.includes('\0') || file.includes('\\')) throw new Error('INVALID_COVERAGE_PATH');
  const relative = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) throw new Error('OUTSIDE_COVERAGE_ROOT');
  return relative;
}

function sameKeys(left, right) {
  return Object.keys(left).sort().join('\0') === Object.keys(right).sort().join('\0');
}

function validLocation(location) {
  if (!record(location)) return false;
  const { start, end } = location;
  return [start, end].every(point => record(point) && Number.isSafeInteger(point.line) && point.line > 0 &&
    Number.isSafeInteger(point.column) && point.column >= 0) &&
    (start.line < end.line || (start.line === end.line && start.column <= end.column));
}

function implicitElseLocation(location, branch, index) {
  // istanbul-lib-instrument 6 emits an instrumented implicit else with undefined line/column
  // fields. JSON coverage reports serialize those positions as exactly {start:{},end:{}}.
  // This is still a real branch counter: never discard it or fabricate a source coordinate.
  // coverIfBranches omits the consequent counter for an existing "ignore if" hint,
  // leaving the implicit else as location 0 of 1. The map has no ignore-hint field:
  // admit that exact producer shape, not an inferred source exemption. Its sole
  // counter must still match the map and meet the unchanged coverage thresholds.
  const emptyPoint = point => record(point) && Object.keys(point).every(key =>
    (key === 'line' || key === 'column') && point[key] === undefined);
  const ordinaryElse = index === 1 && branch.locations.length === 2 && validLocation(branch.locations[0]);
  const soleElse = index === 0 && branch.locations.length === 1;
  return branch.type === 'if' && (ordinaryElse || soleElse) &&
    validLocation(branch.loc) && branch.line === branch.loc.start.line &&
    record(location) && Object.keys(location).sort().join(',') === 'end,start' &&
    emptyPoint(location.start) && emptyPoint(location.end);
}

function validateFile(data, file) {
  if (!record(data) || !['s', 'f', 'b', 'statementMap', 'fnMap', 'branchMap'].every(key => record(data[key]))) {
    throw new Error('INVALID_COVERAGE_SHAPE');
  }
  for (const [counter, map] of [['s', 'statementMap'], ['f', 'fnMap'], ['b', 'branchMap']]) {
    if (!sameKeys(data[counter], data[map])) throw new Error('COVERAGE_COUNTER_MAP_MISMATCH');
    for (const [id, value] of Object.entries(data[counter])) {
      const counts = counter === 'b' ? value : [value];
      if (!Array.isArray(counts) || !counts.length || counts.some(n => !Number.isSafeInteger(n) || n < 0)) {
        throw new Error('INVALID_COVERAGE_COUNTER');
      }
      const location = data[map][id];
      if (counter === 's' && !validLocation(location)) throw new Error('INVALID_STATEMENT_LOCATION');
      if (counter === 'f' && (!record(location) || !validLocation(location.loc) || !validLocation(location.decl))) {
        throw new Error('INVALID_FUNCTION_LOCATION');
      }
      if (counter === 'b' && (!record(location) || !Array.isArray(location.locations) ||
          location.locations.length !== counts.length)) {
        throw new Error(`INVALID_BRANCH_LOCATION: ${file} branch=${JSON.stringify(id)} category=shape-or-count`);
      }
      if (counter === 'b') {
        for (const [index, point] of location.locations.entries()) {
          if (!validLocation(point) && !implicitElseLocation(point, location, index)) {
            throw new Error(`INVALID_BRANCH_LOCATION: ${file} branch=${JSON.stringify(id)} location=${index} category=source-position`);
          }
        }
      }
    }
  }
}

/** Sum Istanbul counters independently for overlapping backend and expanded groups.
 * expectedFiles is the complete source inventory, including modules no test executed.
 * policy.rootDir defines the path boundary; it defaults to the caller's checkout.
 * Zero-hit entries count normally. Missing entries are errors, never silently dropped.
 */
function evaluateCoverage({ coverageMap, expectedFiles, policy = COVERAGE_POLICY }) {
  const errors = [];
  const groups = { backend: null, glue: null, expanded: null };
  try {
    if (!record(policy)) throw new Error('INVALID_COVERAGE_POLICY');
    const root = path.resolve(policy.rootDir || process.cwd());
    const effectivePolicy = {
      ...policy,
      backend: policy.backend || COVERAGE_POLICY.backend,
      glue: policy.glue || GLUE_POLICY,
      expanded: policy.expanded || COVERAGE_POLICY.expanded
    };
    const requiredGroups = ['backend', 'expanded'];
    if (policy.glue !== undefined) requiredGroups.push('glue');
    for (const group of requiredGroups) {
      if (!record(policy[group]) || metrics.some(metric => !Number.isFinite(policy[group][metric]) ||
          policy[group][metric] < 0 || policy[group][metric] > 100)) throw new Error('INVALID_COVERAGE_POLICY');
    }
    if (!Array.isArray(expectedFiles) || !expectedFiles.length) throw new Error('EMPTY_SOURCE_INVENTORY');
    const expected = new Set();
    for (const file of expectedFiles) {
      const relative = relativeFile(file, root);
      if (!eligible(relative)) throw new Error('INELIGIBLE_EXPECTED_SOURCE');
      if (expected.has(relative)) throw new Error('DUPLICATE_EXPECTED_SOURCE');
      expected.add(relative);
    }
    // Accept the library CoverageMap as well as Jest's plain coverage-final.json object.
    const raw = typeof coverageMap?.toJSON === 'function' ? coverageMap.toJSON() : coverageMap;
    if (!record(raw)) throw new Error('INVALID_COVERAGE_MAP');
    const maps = { backend: createCoverageMap({}), glue: createCoverageMap({}), expanded: createCoverageMap({}) };
    const seen = new Set();
    for (const [key, entry] of Object.entries(raw)) {
      const file = relativeFile(key, root);
      if (seen.has(file)) throw new Error('DUPLICATE_COVERAGE_PATH');
      seen.add(file);
      const data = typeof entry?.toJSON === 'function' ? entry.toJSON() : entry;
      validateFile(data, file);
      if (relativeFile(data.path, root) !== file) throw new Error('COVERAGE_PATH_MISMATCH');
      if (!eligible(file)) continue;
      if (!expected.has(file)) throw new Error('UNEXPECTED_COVERAGE_SOURCE');
      maps.expanded.addFileCoverage({ ...data, path: file });
      if (backend(file)) {
        if (isGlue(file)) maps.glue.addFileCoverage({ ...data, path: file });
        else maps.backend.addFileCoverage({ ...data, path: file });
      }
    }
    for (const file of expected) if (!seen.has(file)) errors.push(`MISSING_COVERAGE_SOURCE: ${file}`);
    const glueExpected = Array.from(expected).some(isGlue);
    for (const [name, map] of Object.entries(maps)) {
      const summary = map.getCoverageSummary().toJSON();
      const groupPolicy = effectivePolicy[name];
      groups[name] = { files: map.files().length, summary, thresholds: { ...groupPolicy }, pass: true };
      if (!map.files().length) {
        if (name !== 'glue' || glueExpected) {
          errors.push(`EMPTY_OR_INVALID_GROUP: ${name}`);
          groups[name].pass = false;
        }
        continue;
      }
      if (metrics.every(metric => summary[metric].total === 0) ||
          metrics.some(metric => !Number.isSafeInteger(summary[metric].total) || !Number.isSafeInteger(summary[metric].covered))) {
        errors.push(`EMPTY_OR_INVALID_GROUP: ${name}`);
        groups[name].pass = false;
        continue;
      }
      for (const metric of metrics) {
        const value = summary[metric];
        if (value.total === 0) continue; // Istanbul's empty-metric convention; files are still required.
        if (value.pct < groupPolicy[metric]) {
          errors.push(`COVERAGE_THRESHOLD: ${name}.${metric} ${value.pct} < ${groupPolicy[metric]}`);
          groups[name].pass = false;
        }
      }
    }
  } catch (error) {
    errors.push(error.message);
  }
  return { pass: errors.length === 0, groups, errors };
}

module.exports = { COVERAGE_POLICY, GLUE_POLICY, EXPANDED_COVERAGE_GLOBS, evaluateCoverage, isGlue };

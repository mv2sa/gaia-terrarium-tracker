'use strict';
const path = require('path');
const { createCoverageMap } = require('istanbul-lib-coverage');
const { evaluateCoverage, COVERAGE_POLICY } = require('../scripts/local-ci/node-coverage');
const packageJson = require('../package.json');
const root = path.resolve('/synthetic-checkout');
const loc = line => ({ start: { line, column: 0 }, end: { line, column: 10 } });
const METRICS = ['statements', 'branches', 'functions', 'lines'];
function file(name, hits = 1, count = 1) {
  const data = { path: path.join(root, name), s: {}, f: {}, b: {}, statementMap: {}, fnMap: {}, branchMap: {} };
  for (let i = 0; i < count; i++) {
    data.s[i] = hits; data.f[i] = hits; data.b[i] = [hits, hits];
    data.statementMap[i] = loc(i + 1); data.fnMap[i] = { name: `f${i}`, decl: loc(i + 1), loc: loc(i + 1) };
    data.branchMap[i] = { type: 'if', loc: loc(i + 1), locations: [loc(i + 1), loc(i + 1)] };
  }
  return data;
}
function evaluate(entries, expectedFiles = Object.keys(entries), policy = {}) {
  return evaluateCoverage({ coverageMap: entries, expectedFiles, policy: { ...COVERAGE_POLICY, rootDir: root, ...policy } });
}
function boundaryFile(metric, covered) {
  const total = 10000;
  const data = file('lib/a.js', 1, total);
  const misses = total - covered;
  if (metric === 'statements') {
    for (let i = 0; i < total; i++) data.statementMap[i] = loc(1);
    for (let i = 0; i < misses; i++) data.s[i] = 0;
  } else if (metric === 'functions') {
    for (let i = 0; i < misses; i++) data.f[i] = 0;
  } else if (metric === 'branches') {
    const uncoveredBranches = misses * 2;
    for (let i = 0; i < uncoveredBranches / 2; i++) data.b[i] = [0, 0];
  } else if (metric === 'lines') {
    for (let i = 0; i < misses; i++) data.s[i] = 0;
    for (let i = 0; i < total; i++) {
      const id = String(total + i);
      data.s[id] = 1;
      data.statementMap[id] = loc(total);
    }
  }
  return data;
}
test('Jest global coverage compatibility thresholds stay aligned with the backend policy', () => {
  expect(packageJson.jest.coverageThreshold.global).toEqual(COVERAGE_POLICY.backend);
});

test.each(METRICS)('backend %s accepts exactly 95% and independently rejects 94.99%', metric => {
  const glue = file('lib/runtime-context.js');
  const exact = evaluate({ 'lib/a.js': boundaryFile(metric, 9500), 'lib/runtime-context.js': glue });
  expect(exact.groups.backend.summary[metric].pct).toBe(95);
  expect(exact.pass).toBe(true);
  expect(exact.groups.glue.pass).toBe(true);
  expect(exact.groups.expanded.pass).toBe(true);

  const below = evaluate({ 'lib/a.js': boundaryFile(metric, 9499), 'lib/runtime-context.js': glue });
  expect(below.groups.backend.summary[metric].pct).toBe(94.99);
  expect(below.errors).toContain(`COVERAGE_THRESHOLD: backend.${metric} 94.99 < 95`);
  for (const otherMetric of METRICS.filter(name => name !== metric)) {
    expect(below.groups.backend.summary[otherMetric].pct).toBeGreaterThanOrEqual(95);
  }
  expect(below.groups.backend.pass).toBe(false);
  expect(below.groups.glue.pass).toBe(true);
  expect(below.groups.expanded.pass).toBe(true);
});

test('overlapping groups sum raw counters, never per-file percentages or subtracted global coverage', () => {
  const map = { 'lib/a.js': file('lib/a.js', 1, 10), 'routes/a.js': file('routes/a.js'), 'scripts/a.js': file('scripts/a.js', 0, 2), 'server.js': file('server.js') };
  const result = evaluate(map, Object.keys(map), { expanded: { statements: 85, branches: 41, functions: 52, lines: 47 } });
  expect(result.pass).toBe(true);
  const oldBackend = createCoverageMap(Object.fromEntries(Object.entries(map).filter(([name]) => name.startsWith('lib/') || name.startsWith('routes/')))).getCoverageSummary().toJSON();
  const oldExpanded = createCoverageMap(map).getCoverageSummary().toJSON();
  expect(result.groups.backend.summary).toEqual(oldBackend);
  expect(result.groups.expanded.summary).toEqual(oldExpanded);
  expect(result.groups.expanded.summary.statements).toMatchObject({ total: 14, covered: 12, pct: 85.71 });
});
test('backend uncovered branch fails independently of a passing expanded aggregate', () => {
  const data = file('lib/a.js'); data.b[0][1] = 0;
  const result = evaluate({ 'lib/a.js': data, 'server.js': file('server.js', 1, 10) });
  expect(result.pass).toBe(false); expect(result.groups.backend.pass).toBe(false); expect(result.groups.expanded.pass).toBe(true);
});
test('unexecuted expanded files count as zero even when backend is complete', () => {
  const result = evaluate({ 'lib/a.js': file('lib/a.js'), 'scripts/unused.js': file('scripts/unused.js', 0, 10) });
  expect(result.groups.backend.pass).toBe(true); expect(result.groups.expanded.pass).toBe(false);
  expect(result.groups.expanded.summary.functions).toMatchObject({ total: 11, covered: 1 });
});
test('missing eligible files and empty required groups cannot pass', () => {
  expect(evaluate({ 'lib/a.js': file('lib/a.js') }, ['lib/a.js', 'scripts/missing.js']).errors).toContain('MISSING_COVERAGE_SOURCE: scripts/missing.js');
  expect(evaluate({ 'server.js': file('server.js') }).errors).toContain('EMPTY_OR_INVALID_GROUP: backend');
  expect(evaluate({}, []).pass).toBe(false);
  expect(evaluate({}, ['lib/a.js']).pass).toBe(false);
  expect(evaluate({ 'lib/empty.js': file('lib/empty.js', 0, 0) }).pass).toBe(false);
});
test.each([-1, NaN, Infinity, 1.5, '1', null])('rejects invalid counter %s', hits => {
  expect(evaluate({ 'lib/a.js': file('lib/a.js', hits) }).errors).toContain('INVALID_COVERAGE_COUNTER');
});
test.each([
  data => { data.b[0] = [-1, 1]; }, data => { data.b[0] = []; }, data => { data.f[0] = Infinity; },
  data => { delete data.s[0]; }, data => { data.statementMap[0].start.line = 0; },
  data => { data.fnMap[0].decl = null; }, data => { data.branchMap[0].locations = []; },
  data => { data.b = null; }, data => { data.path = path.join(root, 'lib/other.js'); }
])('rejects malformed maps and locations %#', mutate => {
  const data = file('lib/a.js'); mutate(data); expect(evaluate({ 'lib/a.js': data }).pass).toBe(false);
});
test('rejects aliases, out-of-root paths, invalid policy and unexpected sources', () => {
  const data = file('lib/a.js');
  expect(evaluate({ 'lib/a.js': data, './lib/a.js': data }).errors).toContain('DUPLICATE_EXPECTED_SOURCE');
  expect(evaluate({ 'lib/a.js': data, './lib/a.js': data }, ['lib/a.js']).errors).toContain('DUPLICATE_COVERAGE_PATH');
  for (const name of ['../outside.js', '/other/file.js', 'lib\\a.js', '', '\0', '.']) expect(evaluate({ [name]: data }, ['lib/a.js']).pass).toBe(false);
  expect(evaluate({ 'lib/a.js': data }, ['public/a.js']).errors).toContain('INELIGIBLE_EXPECTED_SOURCE');
  expect(evaluate({ 'lib/a.js': data, 'server.js': file('server.js') }, ['lib/a.js']).errors).toContain('UNEXPECTED_COVERAGE_SOURCE');
  expect(evaluate({ 'lib/a.js': data }, ['lib/a.js'], { backend: { lines: 101 } }).errors).toContain('INVALID_COVERAGE_POLICY');
  expect(evaluateCoverage({ coverageMap: {}, expectedFiles: [], policy: null }).pass).toBe(false);
  expect(evaluate(null, ['lib/a.js']).errors).toContain('INVALID_COVERAGE_MAP');
});
test('accepts Istanbul CoverageMap objects and excludes valid incidental non-policy coverage', () => {
  const map = createCoverageMap({ 'lib/a.js': file('lib/a.js'), 'public/extra.js': file('public/extra.js', 0) });
  const result = evaluateCoverage({ coverageMap: map, expectedFiles: ['lib/a.js'], policy: { ...COVERAGE_POLICY, rootDir: root } });
  expect(result.pass).toBe(true); expect(result.groups.expanded.files).toBe(1);
});

function implicitElseFixture() {
  // Characterized Istanbul representation; the wrapper suite separately verifies
  // this shape through the declared Jest dependency's real instrumentation.
  const data = file('lib/implicit.js');
  data.branchMap[0].line = 1;
  data.branchMap[0].locations[1] = {
    start: { line: undefined, column: undefined },
    end: { line: undefined, column: undefined }
  };
  return data;
}

test('characterized Istanbul implicit else positions survive JSON serialization and retain every branch counter', () => {
  const producer = implicitElseFixture();
  expect(JSON.parse(JSON.stringify(producer.branchMap[0].locations[1]))).toEqual({ start: {}, end: {} });
  for (const data of [producer, JSON.parse(JSON.stringify(producer))]) {
    for (const key of Object.keys(data.s)) data.s[key] = 1;
    for (const key of Object.keys(data.f)) data.f[key] = 1;
    data.b[0] = [1, 0];
    const failed = evaluate({ 'lib/implicit.js': data });
    expect(failed.groups.backend.summary.branches).toMatchObject({ total: 2, covered: 1, pct: 50 });
    expect(failed.errors).toContain('COVERAGE_THRESHOLD: backend.branches 50 < 95');
    data.b[0][1] = 1;
    const passed = evaluate({ 'lib/implicit.js': data });
    expect(passed.pass).toBe(true);
    expect(passed.groups.backend.summary).toEqual(createCoverageMap({ 'lib/implicit.js': data }).getCoverageSummary().toJSON());
  }
});

test.each([
  data => { data.branchMap[0].type = 'cond-expr'; },
  data => { data.branchMap[0].locations.reverse(); },
  data => { data.branchMap[0].locations[1] = {}; },
  data => { data.branchMap[0].locations[1] = { start: null, end: {} }; },
  data => { data.branchMap[0].locations[1].start.line = 0; },
  data => { data.branchMap[0].locations[1].start.column = 1; },
  data => { data.branchMap[0].locations[1].end.extra = undefined; },
  data => { data.branchMap[0].loc = null; },
  data => { data.branchMap[0].line = -1; },
  data => { data.branchMap[0].locations.push({ start: {}, end: {} }); data.b[0].push(1); }
])('implicit-else allowance rejects malformed or unrelated missing locations %#', mutate => {
  const data = JSON.parse(JSON.stringify(implicitElseFixture())); mutate(data);
  const result = evaluate({ 'lib/implicit.js': data });
  expect(result.pass).toBe(false);
  expect(result.errors[0]).toMatch(/^INVALID_BRANCH_LOCATION: lib\/implicit\.js branch="0" location=\d category=source-position$/);
  expect(result.errors[0]).not.toContain(root);
});

test('branch count mismatch errors identify logical source and branch without private root', () => {
  const data = implicitElseFixture(); data.b[0].pop();
  expect(evaluate({ 'lib/implicit.js': data }).errors).toEqual([
    'INVALID_BRANCH_LOCATION: lib/implicit.js branch="0" category=shape-or-count'
  ]);
});

function soleElseFixture() {
  const data = implicitElseFixture();
  data.branchMap[0].locations.shift();
  data.b[0] = [0];
  return data;
}

test('sole implicit else retains its counter and strict threshold before and after JSON serialization', () => {
  for (const data of [soleElseFixture(), JSON.parse(JSON.stringify(soleElseFixture()))]) {
    const failed = evaluate({ 'lib/implicit.js': data });
    expect(failed.groups.backend.summary.branches).toMatchObject({ total: 1, covered: 0, pct: 0 });
    expect(failed.errors).toContain('COVERAGE_THRESHOLD: backend.branches 0 < 95');
    data.b[0][0] = 1;
    const passed = evaluate({ 'lib/implicit.js': data });
    expect(passed.pass).toBe(true);
    expect(passed.groups.backend.summary).toEqual(createCoverageMap({ 'lib/implicit.js': data }).getCoverageSummary().toJSON());
  }
});

test.each([
  data => { data.branchMap[0].type = 'default-arg'; },
  data => { data.branchMap[0].type = 'binary-expr'; },
  data => { data.branchMap[0].type = 'cond-expr'; },
  data => { data.branchMap[0].loc.start.line = 0; },
  data => { delete data.branchMap[0].line; },
  data => { data.branchMap[0].locations[0].start.column = 0; },
  data => { data.branchMap[0].locations[0].end.line = 1; },
  data => { data.branchMap[0].locations[0].extra = {}; },
  data => { data.branchMap[0].locations[0] = {}; },
  data => { data.branchMap[0].locations.push(loc(1)); data.b[0].push(1); }
])('sole-else shape does not admit unrelated or malformed position metadata %#', mutate => {
  const data = soleElseFixture(); mutate(data);
  expect(evaluate({ 'lib/implicit.js': data }).errors).toEqual([
    'INVALID_BRANCH_LOCATION: lib/implicit.js branch="0" location=0 category=source-position'
  ]);
});

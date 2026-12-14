'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { FILES, REPORT, declarations, nativeCases, nativeArguments, validateBrowserReport,
  runBrowserCohort } = require('../scripts/local-ci/browser-cohort');
const { parseScriptDependencies } = require('../scripts/delivery/project-closeout-dependencies');

let root, source;
const tree = 'a'.repeat(40);
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-cohort-fixture-'));
  fs.mkdirSync(path.join(root, 'tests/smoke'), { recursive: true });
  fs.mkdirSync(path.join(root, '.local-ci-tmp'), { mode: 0o700 });
  for (const file of FILES) fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, file));
  fs.writeFileSync(path.join(root, 'playwright.smoke.config.js'), 'module.exports = {};');
  fs.writeFileSync(path.join(root, '.local-ci-tmp/delivery-ready-binding.json'),
    JSON.stringify({ version: 1, root, origin: '/fixture-origin', cohort: 'browser', candidateTree: tree,
      comparisonBase: 'b'.repeat(40) }), { mode: 0o600 });
  source = declarations(root);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function nativeReport(executed = false) {
  const specs = [...source.expected].map(key => {
    const [file, line, column, title] = JSON.parse(key);
    return { file: path.relative(path.join(root, 'tests/smoke'), path.join(root, file)), line, column, title,
      id: crypto.createHash('sha256').update(key).digest('hex'), tests: [{ projectId: '', projectName: '',
        timeout: 45000, expectedStatus: 'passed',
        results: executed ? [{ status: 'passed', duration: 12, retry: 0 }] : [] }] };
  });
  return { config: { rootDir: path.join(root, 'tests/smoke'), workers: 6, metadata: { actualWorkers: executed ? 2 : 0 },
    projects: [{ id: '', name: '', testDir: path.join(root, 'tests/smoke'), timeout: 45000, retries: 0, repeatEach: 1 }] },
  suites: [{ title: 'cohort', specs }], errors: [], stats: { expected: executed ? 6 : 0, skipped: executed ? 0 : 6, unexpected: 0, flaky: 0 } };
}

function runner(mutate = report => report) {
  return jest.fn(async (_command, options) => {
    const list = _command.run.args.includes('--list');
    const report = mutate(nativeReport(!list), list, options);
    fs.writeFileSync(options.env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify(report));
    return { id: 'delivery-ready-browser', status: 'pass', exitCode: 0, signal: null, durationMs: 1 };
  });
}

test('public native JSON schema has spec titles, not invented test.title fields', () => {
  const parsed = nativeCases(nativeReport(true), { root, expected: source.expected, executed: true });
  expect(parsed.cases).toHaveLength(6);
  expect(new Set(parsed.cases.map(item => item.testId)).size).toBe(6);
  expect(parsed.policy).toMatchObject({ workers: 6, actualWorkers: 2, retries: 0, repeatEach: 1, timeoutMs: 45000 });
  expect(parsed.cases.every(item => item.durationMs === 12)).toBe(true);
});

test('the browser configuration import remains statically closed for native fixture copying', () => {
  const file = 'scripts/local-ci/browser-cohort.js';
  const dependencies = parseScriptDependencies(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), file);
  expect(dependencies.some(item => item.specifier === '../../playwright.smoke.config.js')).toBe(true);
});

test('an original custom reporter refuses JSON replacement before starting a child', async () => {
  const run = runner();
  await expect(runBrowserCohort({ cwd: root, env: {}, run, configuration: { reporter: [['list']] } }))
    .rejects.toThrow('BROWSER_COHORT_EVIDENCE_INVALID');
  expect(run).not.toHaveBeenCalled();
});

test('discovery and execution retain complete source-bound cases without raw titles or payloads', async () => {
  const run = runner(report => {
    report.untrustedPayload = 'PRIVATE_CARE_SENTINEL';
    return report;
  });
  const result = await runBrowserCohort({ cwd: root, env: {}, run });
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[0][0].run.args).toEqual(nativeArguments({ list: true }));
  expect(run.mock.calls[1][0].run.args).toEqual(nativeArguments());
  expect(result).toMatchObject({ exitCode: 0, report: { outcome: 'passed', completeInventory: true,
    authority: false, fullRun: false, receiptPublished: false, source: { identity: source.sourceIdentity, stable: true } } });
  expect(validateBrowserReport(result.report, tree)).toEqual(result.report);
  expect(result.report.reportRefs.map(ref => ref.name)).toEqual(['list.json', 'run.json']);
  expect(result.report.reportRefs.every(ref => ref.role === 'playwright-json' && ref.retained === false)).toBe(true);
  const text = fs.readFileSync(path.join(root, REPORT), 'utf8');
  expect(text).not.toContain('PRIVATE_CARE_SENTINEL');
  expect(text).not.toContain(root);
  for (const key of source.expected) expect(text).not.toContain(JSON.parse(key)[3]);
  expect(fs.readdirSync(path.join(root, '.local-ci-tmp')).sort()).toEqual(['browser-cohort-report.json', 'delivery-ready-binding.json']);
  expect(fs.statSync(path.join(root, REPORT)).mode & 0o777).toBe(0o600);
});

test('forwards the same abort signal to both fixed invocations without changing argv', async () => {
  const controller = new AbortController();
  const run = runner();
  const result = await runBrowserCohort({ cwd: root, env: {}, signal: controller.signal, run });
  expect(result.exitCode).toBe(0);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[0][1].signal).toBe(controller.signal);
  expect(run.mock.calls[1][1].signal).toBe(controller.signal);
  expect(run.mock.calls[0][0].run.args).toEqual(nativeArguments({ list: true }));
  expect(run.mock.calls[1][0].run.args).toEqual(nativeArguments());
});

test('pre-aborted signal starts no browser invocation', async () => {
  const controller = new AbortController();
  controller.abort();
  const run = runner();
  const result = await runBrowserCohort({ cwd: root, env: {}, signal: controller.signal, run });
  expect(run).not.toHaveBeenCalled();
  expect(result.exitCode).toBe(1);
  expect(result.report.outcome).toBe('infrastructure-unknown');
  expect(result.report.reportRefs).toEqual([]);
});

test('abort after discovery stops before the fixed execution invocation', async () => {
  const controller = new AbortController();
  const run = runner((report, list) => {
    if (list) controller.abort();
    return report;
  });
  const result = await runBrowserCohort({ cwd: root, env: {}, signal: controller.signal, run });
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][1].signal).toBe(controller.signal);
  expect(run.mock.calls[0][0].run.args).toEqual(nativeArguments({ list: true }));
  expect(result.exitCode).toBe(1);
  expect(result.report.outcome).toBe('infrastructure-unknown');
  expect(result.report.reportRefs.map(ref => ref.name)).toEqual(['list.json']);
  expect(fs.readdirSync(path.join(root, '.local-ci-tmp')).sort()).toEqual(['browser-cohort-report.json', 'delivery-ready-binding.json']);
});

test.each([
  ['missing case', report => { report.suites[0].specs.pop(); }],
  ['extra case', report => { report.suites[0].specs.push({ ...report.suites[0].specs[0], id: 'extra', line: 9999 }); }],
  ['duplicate case', report => { report.suites[0].specs.push(report.suites[0].specs[0]); }],
  ['skipped case', report => { report.suites[0].specs[0].tests[0].results[0].status = 'skipped'; }],
  ['unknown status', report => { report.suites[0].specs[0].tests[0].results[0].status = 'mystery'; }],
  ['retry', report => { report.suites[0].specs[0].tests[0].results[0].retry = 1; }],
  ['changed source identity', report => { report.suites[0].specs[0].id = 'different'; }],
  ['changed workers', report => { report.config.workers = 1; }],
  ['weaker deadline', report => { report.config.projects[0].timeout = 90000; }],
  ['contradictory counts', report => { report.stats.expected = 5; }],
  ['global error', report => { report.errors = [{ message: 'PRIVATE_ERROR_SENTINEL' }]; }]
])('%s cannot make native cohort success', async (_label, mutate) => {
  const run = runner((report, list) => { if (!list) mutate(report); return report; });
  const result = await runBrowserCohort({ cwd: root, env: {}, run });
  expect(result.exitCode).toBe(1);
  expect(result.report.outcome).toBe('infrastructure-unknown');
  expect(result.report.completeInventory).toBe(false);
  expect(JSON.stringify(result.report)).not.toContain('PRIVATE_ERROR_SENTINEL');
  expect(fs.readdirSync(path.join(root, '.local-ci-tmp')).some(name => name.startsWith('browser-native-'))).toBe(false);
});

test('source mutation during execution remains non-authorizing and cleans owned raw reports', async () => {
  const run = runner((report, list) => {
    if (!list) fs.appendFileSync(path.join(root, FILES[0]), '\n// changed source\n');
    return report;
  });
  const result = await runBrowserCohort({ cwd: root, env: {}, run });
  expect(result.exitCode).toBe(1);
  expect(result.report).toMatchObject({ outcome: 'infrastructure-unknown', source: { stable: false } });
  expect(result.report.authority).toBe(false);
});

test('negative test outcome remains failed even when process incorrectly exits zero', async () => {
  const run = runner((report, list) => {
    if (!list) {
      report.suites[0].specs[0].tests[0].results[0].status = 'failed';
      report.stats.expected--; report.stats.unexpected++;
    }
    return report;
  });
  const result = await runBrowserCohort({ cwd: root, env: {}, run });
  expect(result.exitCode).toBe(1);
  expect(result.report.outcome).toBe('failed');
  expect(result.report.cases.filter(item => item.status === 'failed')).toHaveLength(1);
});

test('report-role, missing inventory, and unproven policy cannot be projected as a pass', async () => {
  const { report } = await runBrowserCohort({ cwd: root, env: {}, run: runner() });
  expect(validateBrowserReport({ ...report, candidateTree: 'b'.repeat(40) }, tree)).toBeNull();
  expect(validateBrowserReport({ ...report, cases: report.cases.slice(1) }, tree)).toBeNull();
  expect(validateBrowserReport({ ...report, reportRefs: report.reportRefs.map(ref => ({ ...ref, role: 'visual-full' })) }, tree)).toBeNull();
  expect(validateBrowserReport({ ...report, policy: null }, tree)).toBeNull();
  expect(validateBrowserReport({ ...report, policy: { ...report.policy, workers: 4 } }, tree)).toBeNull();
  expect(validateBrowserReport({ ...report, policy: { ...report.policy, actualWorkers: 7 } }, tree)).toBeNull();
});

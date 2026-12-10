'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnCommand } = require('./lane-runner');
const { ALL_STAGE_COMMANDS } = require('./command-manifest');
const { readPrivateRegularFile, assertExclusiveTarget, writeExclusivePrivateFile } = require('../delivery/admin-store-private');

// Source-reviewed failure-boundary cohort, not a substitute for the smoke corpus.
const FILE_CASES = Object.freeze({ 'tests/smoke/first-paint.spec.js': 4, 'tests/smoke/ui-idle-return.spec.js': 2 });
const FILES = Object.freeze(Object.keys(FILE_CASES));
const REPORT = '.local-ci-tmp/browser-cohort-report.json';
const CONFIG = 'playwright.smoke.config.js';
const MAX_BYTES = 16 * 1024 ** 2;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const command = Object.freeze({ id: 'delivery-ready-browser', stage: 'browser',
  run: Object.freeze({ cmd: 'node', args: Object.freeze(['scripts/local-ci/browser-cohort.js']) }) });
const refuse = () => { throw new Error('BROWSER_COHORT_EVIDENCE_INVALID'); };

function loadAcorn() {
  try { return require('acorn'); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !error.message.startsWith("Cannot find module 'acorn'")) throw error;
    throw Object.assign(new Error('Required parser dependency "acorn" is unavailable; run from a checkout with installed dependencies or inside the prepared private toolset.'),
      { code: 'PREREQUISITE_ACORN_UNAVAILABLE' });
  }
}

function declarations(root) {
  const acorn = loadAcorn();
  const expected = new Set(), sources = [];
  for (const file of [...FILES, CONFIG]) {
    const absolute = path.join(root, file), stat = fs.lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(absolute) !== absolute || stat.size > MAX_BYTES) refuse();
    const source = fs.readFileSync(absolute, 'utf8');
    sources.push([file, stat.mode & 0o7777, digest(source)]);
    if (file === CONFIG) continue;
    let count = 0;
    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'test') {
        if (typeof node.arguments[0]?.value !== 'string' ||
            !['FunctionExpression', 'ArrowFunctionExpression'].includes(node.arguments[1]?.type)) refuse();
        const key = JSON.stringify([file, node.loc.start.line, node.loc.start.column + 1, node.arguments[0].value]);
        if (expected.has(key)) refuse();
        expected.add(key); count++;
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === 'loc') continue;
        if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') walk(value);
      }
    }
    walk(acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true }));
    if (count !== FILE_CASES[file]) refuse();
  }
  return { expected, sourceIdentity: digest(JSON.stringify(sources)) };
}

function nativePolicy(report, root) {
  const config = report?.config;
  const smoke = ALL_STAGE_COMMANDS.find(item => item.id === 'test-smoke');
  const requested = smoke.run.args.find(arg => /^--workers=\d+$/.test(arg));
  const workers = Number(requested?.slice('--workers='.length));
  if (!config || config.workers !== workers || !Array.isArray(config.projects) || config.projects.length !== 1 ||
      !Array.isArray(report.errors) || report.errors.length || typeof config.rootDir !== 'string' ||
      path.resolve(config.rootDir) !== path.join(root, 'tests/smoke')) refuse();
  const project = config.projects[0];
  if (typeof project.id !== 'string' || project.id.length > 128 || project.retries !== 0 || project.repeatEach !== 1 ||
      project.timeout !== 45000 || path.resolve(project.testDir) !== path.join(root, 'tests/smoke')) refuse();
  return { workers, retries: project.retries, repeatEach: project.repeatEach, timeoutMs: project.timeout,
    projectId: project.id, actualWorkers: Number.isSafeInteger(config.metadata?.actualWorkers) ? config.metadata.actualWorkers : null };
}

function nativeCases(report, { root, expected, executed }) {
  const policy = nativePolicy(report, root), cases = [], seen = new Set(), declarationsSeen = new Set();
  function walk(suites) {
    if (!Array.isArray(suites)) refuse();
    for (const suite of suites) {
      if (!suite || typeof suite !== 'object' || suite.specs !== undefined && !Array.isArray(suite.specs)) refuse();
      for (const spec of suite.specs || []) {
        const file = path.relative(root, path.resolve(report.config.rootDir, spec.file || '')).split(path.sep).join('/');
        const declaration = JSON.stringify([file, spec.line, spec.column, spec.title]);
        if (!expected.has(declaration) || declarationsSeen.has(declaration) || typeof spec.id !== 'string' ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(spec.id) || !Array.isArray(spec.tests) || spec.tests.length !== 1) refuse();
        declarationsSeen.add(declaration);
        const test = spec.tests[0];
        if (test.projectId !== policy.projectId || test.expectedStatus !== 'passed' || !Array.isArray(test.results)) refuse();
        const identity = digest(JSON.stringify([file, spec.line, spec.column, spec.id, test.projectId]));
        if (seen.has(identity)) refuse();
        seen.add(identity);
        let durationMs = null, status = 'declared';
        if (executed) {
          const result = test.results[0];
          if (test.timeout !== policy.timeoutMs || test.results.length !== 1 || !result || result.retry !== 0 ||
              !['passed', 'failed', 'timedOut', 'interrupted'].includes(result.status) ||
              !Number.isFinite(result.duration) || result.duration < 0 || result.duration > 86400000) refuse();
          status = result.status; durationMs = result.duration;
        } else if (test.results.length !== 0) refuse();
        cases.push({ testId: `playwright:${identity}`, file, line: spec.line, column: spec.column, status, durationMs });
      }
      if (suite.suites !== undefined) walk(suite.suites);
    }
  }
  walk(report.suites);
  if (declarationsSeen.size !== expected.size) refuse();
  if (executed && (!report.stats || report.stats.skipped !== 0 || report.stats.flaky !== 0 ||
      report.stats.expected !== cases.filter(item => item.status === 'passed').length ||
      report.stats.unexpected !== cases.filter(item => item.status !== 'passed').length)) refuse();
  return { policy, cases: cases.sort((a, b) => a.testId.localeCompare(b.testId)) };
}

function nativeArguments({ list = false } = {}) {
  const smoke = ALL_STAGE_COMMANDS.find(item => item.id === 'test-smoke');
  return [...smoke.run.args, ...FILES, '--reporter=json', ...(list ? ['--list'] : [])];
}

function readNative(file) {
  const { text } = readPrivateRegularFile(file, { maxBytes: MAX_BYTES });
  return { data: JSON.parse(text), sha256: digest(text) };
}

function validateBrowserReport(report, candidateTree) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidateTree || '') || !report || Object.keys(report).sort().join(',') !==
      'authority,candidateTree,cases,cohort,completeInventory,fullRun,outcome,policy,receiptPublished,reportRefs,source,version' ||
      report.version !== 1 || report.cohort !== 'browser' || report.candidateTree !== candidateTree ||
      report.authority !== false || report.fullRun !== false || report.receiptPublished !== false ||
      !['passed', 'failed', 'infrastructure-unknown'].includes(report.outcome) ||
      typeof report.completeInventory !== 'boolean' || !Array.isArray(report.cases) || report.cases.length > Object.values(FILE_CASES).reduce((a, b) => a + b, 0) ||
      !report.source || !/^[a-f0-9]{64}$/.test(report.source.identity || '') || typeof report.source.stable !== 'boolean' ||
      !Array.isArray(report.reportRefs) || report.reportRefs.length > 2) return null;
  const ids = new Set(), counts = new Map(FILES.map(file => [file, 0]));
  for (const item of report.cases) {
    if (!item || Object.keys(item).sort().join(',') !== 'column,durationMs,file,line,status,testId' ||
        !/^playwright:[a-f0-9]{64}$/.test(item.testId || '') || ids.has(item.testId) || !counts.has(item.file) ||
        !Number.isSafeInteger(item.line) || item.line < 1 || !Number.isSafeInteger(item.column) || item.column < 1 ||
        !['passed', 'failed', 'timedOut', 'interrupted'].includes(item.status) || !Number.isFinite(item.durationMs) ||
        item.durationMs < 0 || item.durationMs > 86400000) return null;
    ids.add(item.testId); counts.set(item.file, counts.get(item.file) + 1);
  }
  const complete = [...counts].every(([file, count]) => FILE_CASES[file] === count);
  const policy = report.policy;
  if (policy !== null && (!policy || Object.keys(policy).sort().join(',') !== 'actualWorkers,projectId,repeatEach,retries,timeoutMs,workers' ||
      policy.workers !== 4 || policy.retries !== 0 || policy.repeatEach !== 1 || policy.timeoutMs !== 45000 ||
      typeof policy.projectId !== 'string' || policy.projectId.length > 128 ||
      policy.actualWorkers !== null && (!Number.isSafeInteger(policy.actualWorkers) || policy.actualWorkers < 1 || policy.actualWorkers > policy.workers))) return null;
  const referenceNames = new Set();
  for (const ref of report.reportRefs) {
    if (!ref || Object.keys(ref).sort().join(',') !== 'name,retained,role,sha256' || ref.role !== 'playwright-json' ||
        !['list.json', 'run.json'].includes(ref.name) || referenceNames.has(ref.name) || ref.retained !== false ||
        !/^[a-f0-9]{64}$/.test(ref.sha256 || '')) return null;
    referenceNames.add(ref.name);
  }
  if (report.completeInventory !== complete || report.outcome === 'passed' && (!complete || !report.source.stable ||
      !policy || report.reportRefs.length !== 2 || report.cases.some(item => item.status !== 'passed'))) return null;
  return report;
}

async function runBrowserCohort({ cwd = process.cwd(), env = process.env, signal, run = spawnCommand,
  configuration = require('../../playwright.smoke.config.js') } = {}) {
  const root = fs.realpathSync(cwd);
  const binding = JSON.parse(readPrivateRegularFile(path.join(root, '.local-ci-tmp/delivery-ready-binding.json'), { maxBytes: 8192 }).text);
  if (Object.keys(binding).sort().join(',') !== 'candidateTree,cohort,comparisonBase,origin,root,version' || binding.version !== 1 ||
      binding.root !== root || binding.cohort !== 'browser' || !path.isAbsolute(binding.origin || '') || binding.origin === root ||
      !/^[a-f0-9]{40,64}$/.test(binding.candidateTree || '') || !/^[a-f0-9]{40,64}$/.test(binding.comparisonBase || '')) refuse();
  const reportFile = assertExclusiveTarget(path.join(root, REPORT));
  // This cohort uses smoke's default reporters only. Never override a newly added
  // custom reporter: canonical visual commands retain their native reporter roles.
  if (configuration.reporter !== undefined) refuse();
  const before = declarations(root);
  const directory = fs.mkdtempSync(path.join(root, '.local-ci-tmp/browser-native-'));
  fs.chmodSync(directory, 0o700);
  const identity = fs.lstatSync(directory);
  const report = { version: 1, cohort: 'browser', candidateTree: binding.candidateTree, authority: false,
    fullRun: false, receiptPublished: false, outcome: 'infrastructure-unknown', completeInventory: false,
    source: { identity: before.sourceIdentity, stable: false }, policy: null, cases: [], reportRefs: [] };
  try {
    let discovery;
    for (const [name, list] of [['list.json', true], ['run.json', false]]) {
      if (signal?.aborted) refuse();
      const file = path.join(directory, name);
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      const result = await run({ id: command.id, stage: 'browser', run: { cmd: 'npm', args: nativeArguments({ list }) } },
        { cwd: root, env: { ...env, PLAYWRIGHT_JSON_OUTPUT_NAME: file }, out: { write: () => true }, inherit: false,
          ...(signal !== undefined ? { signal } : {}) });
      const native = readNative(file);
      report.reportRefs.push({ role: 'playwright-json', name, sha256: native.sha256, retained: false });
      const parsed = nativeCases(native.data, { root, expected: before.expected, executed: !list });
      if (list) discovery = parsed;
      else {
        if (JSON.stringify(parsed.cases.map(item => item.testId)) !== JSON.stringify(discovery.cases.map(item => item.testId))) refuse();
        report.cases = parsed.cases; report.policy = parsed.policy; report.completeInventory = true;
        report.outcome = result.status === 'pass' && result.exitCode === 0 && !result.signal &&
          parsed.cases.every(item => item.status === 'passed') ? 'passed' : 'failed';
      }
      if (list && (result.status !== 'pass' || result.exitCode !== 0 || result.signal)) refuse();
    }
    report.source.stable = declarations(root).sourceIdentity === before.sourceIdentity;
    if (!report.source.stable || signal?.aborted) report.outcome = 'infrastructure-unknown';
  } catch (_) { report.outcome = 'infrastructure-unknown'; }
  finally {
    const current = fs.lstatSync(directory);
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino) refuse();
    fs.rmSync(directory, { recursive: true });
  }
  if (!validateBrowserReport(report, binding.candidateTree)) refuse();
  writeExclusivePrivateFile(reportFile, JSON.stringify(report), { maxBytes: 128 * 1024 });
  return { exitCode: report.outcome === 'passed' ? 0 : 1, report };
}

if (require.main === module) runBrowserCohort().then(result => { process.exitCode = result.exitCode; }, () => { process.exitCode = 1; });
module.exports = { FILES, FILE_CASES, REPORT, command, declarations, nativeCases, nativeArguments, validateBrowserReport, runBrowserCohort };

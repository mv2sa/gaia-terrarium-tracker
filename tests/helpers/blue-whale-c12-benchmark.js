'use strict';

const fs = require('node:fs');
const path = require('node:path');
const jsoncParser = require('jsonc-parser');
const { canonicalParent } = require('./blue-whale-c12-benchmark-io');
const { safeCode, fail, reconstruct } = require('./blue-whale-c12-benchmark-errors');

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const REPRESENTATIVE = Object.freeze({ initialDays: 365, framesPerDay: 46, appendDays: 1,
  initialFiles: 16790, appendFiles: 46, combinedFiles: 16836, maxEntries: 17000,
  maxFileBytes: 2 * MiB, maxPayloadBytes: 20 * GiB, commandMs: 300000, overallMs: 7200000,
  ssdBytes: 23 * GiB, archiveBytes: 64 * GiB, traceBytes: 512 * MiB });
const CALIBRATION = Object.freeze({ initialDays: 2, framesPerDay: 1, appendDays: 1,
  initialFiles: 2, appendFiles: 1, combinedFiles: 3, maxEntries: 3, maxFileBytes: 65536,
  maxPayloadBytes: 65536, commandMs: 60000, overallMs: 300000,
  ssdBytes: 128 * MiB, archiveBytes: 128 * MiB, traceBytes: 4 * MiB });
const PLAN_FIELDS = ['version', 'binaryPath', 'archiveParent', 'ssdParent', 'runId'];
function dataObject(value, required, optional = []) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some(key => typeof key !== 'string' || ![...required, ...optional].includes(key)) ||
        required.some(key => !descriptors[key]) || keys.some(key =>
      !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], 'value'))) return null;
    return Object.fromEntries(keys.map(key => [key, descriptors[key].value]));
  } catch (_) { return null; }
}
function parseJsonStrict(text) {
  try {
    const value = JSON.parse(text), tree = jsoncParser.parseTree(text);
    if (!tree || tree.type !== 'object') throw 0;
    const keys = tree.children.map(property => property.children[0].value);
    if (new Set(keys).size !== keys.length) throw 0;
    return value;
  } catch (_) { throw fail('C12_PLAN_INVALID'); }
}
function validatePlan(input) {
  const plan = dataObject(input, PLAN_FIELDS);
  if (!plan || plan.version !== 1 || typeof plan.runId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(plan.runId)) {
    throw fail('C12_PLAN_INVALID');
  }
  for (const key of ['binaryPath', 'archiveParent', 'ssdParent']) {
    if (typeof plan[key] !== 'string' || !/^\/[A-Za-z0-9._/-]+$/.test(plan[key]) ||
        path.resolve(plan[key]) !== plan[key]) throw fail('C12_PLAN_INVALID');
  }
  if (plan.archiveParent === plan.ssdParent) throw fail('C12_PLAN_INVALID');
  return Object.freeze(plan);
}
function readPrivatePlan(filename, filesystem = fs) {
  let fd;
  try {
    const before = filesystem.lstatSync(filename);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
        before.uid !== process.getuid() || (before.mode & 0o7777) !== 0o600) throw fail('C12_PLAN_PRIVATE_FILE_REQUIRED');
    if (before.size > 16384) throw fail('C12_PLAN_INVALID');
    fd = filesystem.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const actual = filesystem.fstatSync(fd);
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino || actual.uid !== before.uid ||
        actual.nlink !== 1 || actual.size !== before.size || (actual.mode & 0o7777) !== 0o600) {
      throw fail('C12_PLAN_PRIVATE_FILE_REQUIRED');
    }
    const bytes = Buffer.alloc(16385); let count = 0;
    while (count < actual.size) {
      const read = filesystem.readSync(fd, bytes, count, actual.size - count, count);
      if (!Number.isInteger(read) || read <= 0 || count + read > actual.size) throw fail('C12_PLAN_UNREADABLE');
      count += read;
    }
    const after = filesystem.fstatSync(fd);
    if (after.size !== actual.size || after.mtimeMs !== actual.mtimeMs || after.ctimeMs !== actual.ctimeMs) {
      throw fail('C12_PLAN_UNREADABLE');
    }
    return validatePlan(parseJsonStrict(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count))));
  } catch (error) { throw fail(safeCode(error, 'C12_PLAN_UNREADABLE')); }
  finally { if (fd !== undefined) filesystem.closeSync(fd); }
}
function parseArgs(args) {
  if (!Array.isArray(args)) throw fail('C12_FLAGS_INVALID');
  const result = { planPath: null, execute: false, calibration: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--execute' && !result.execute) result.execute = true;
    else if (args[i] === '--calibrate' && !result.calibration) result.calibration = true;
    else if (args[i] === '--plan' && !result.planPath && typeof args[i + 1] === 'string' && !args[i + 1].startsWith('--')) result.planPath = args[++i];
    else throw fail('C12_FLAGS_INVALID');
  }
  if (!result.planPath) throw fail('C12_FLAGS_INVALID');
  return result;
}
function assertFreshRun(plan, filesystem = fs) {
  const archive = canonicalParent(plan.archiveParent, filesystem), ssd = canonicalParent(plan.ssdParent, filesystem);
  const runName = `bw-c12-${plan.runId}`;
  for (const parent of [archive, ssd]) {
    let present = true;
    try { filesystem.lstatSync(path.join(parent, runName)); }
    catch (error) {
      const descriptor = Object.getOwnPropertyDescriptor(Object(error), 'code');
      if (descriptor?.value !== 'ENOENT') throw fail('C12_PARENT_UNTRUSTED');
      present = false;
    }
    if (present) throw fail('C12_RUN_ROOT_EXISTS');
  }
  return { archive, ssd, runName };
}
async function runBenchmark(input, dependencies = {}) {
  const options = dataObject(input, ['plan'], ['execute', 'calibration']);
  if (!options || (options.execute !== undefined && typeof options.execute !== 'boolean') ||
      (options.calibration !== undefined && typeof options.calibration !== 'boolean')) throw fail('C12_OPTIONS_INVALID');
  const plan = validatePlan(options.plan);
  assertFreshRun(plan, dependencies.fs || fs);
  const calibration = options.calibration === true;
  const limits = calibration ? CALIBRATION : REPRESENTATIVE;
  if (!options.execute) return Object.freeze({ version: 1, runId: plan.runId, authority: false,
    status: 'PREPARATION_ONLY', decision: 'INCOMPLETE', qualification: 'NOT_RUN',
    routineCaptureQualified: false, profile: calibration ? 'calibration' : 'representative', bounds: limits });
  const { executeC12Profile } = require('./blue-whale-c12-benchmark-run');
  const report = await executeC12Profile({ plan, limits, calibration }, dependencies);
  if (!report || report.runId !== plan.runId || report.profile !== (calibration ? 'calibration' : 'representative') ||
      !['INCOMPLETE_CALIBRATION', 'RESTIC_REPOSITORY_VIABLE', 'RESTIC_REPOSITORY_NEGATIVE'].includes(report.decision)) {
    throw fail('C12_EXECUTION_INCOMPLETE');
  }
  return Object.freeze({ version: 1, runId: plan.runId, authority: false,
    status: calibration ? 'CALIBRATION_ONLY' : report.decision, decision: report.decision,
    qualification: calibration ? 'DOES_NOT_QUALIFY_C12' : 'COMPLETED', routineCaptureQualified: false,
    sourceBindingSha256: report.sourceBindingSha256, evidence: 'report.json',
    summary: { initialPayloadBytes: report.performanceTrial.initialPayloadBytes,
      appendPayloadBytes: report.performanceTrial.appendPayloadBytes, nativeCommands: report.commands.length,
      elapsedMs: report.elapsedMs, nodeHwmBytes: report.nodeProcessLifetimeHwmBytes } });
}
async function runC12Benchmark(input, dependencies = {}) {
  try { return await runBenchmark(input, dependencies); }
  catch (error) { throw reconstruct(error); }
}
async function runProfileCli(args, dependencies = {}) {
  try {
    const options = parseArgs(args);
    const plan = readPrivatePlan(options.planPath, dependencies.fs || fs);
    return await runC12Benchmark({ plan, execute: options.execute, calibration: options.calibration }, dependencies);
  } catch (error) {
    const fixed = reconstruct(error);
    return Object.freeze({ version: 1, status: 'INCOMPLETE', decision: 'INCOMPLETE', authority: false,
      routineCaptureQualified: false, failureCode: fixed.code,
      cleanupState: fixed.cleanupUncertain ? 'uncertain' : 'not-attempted' });
  }
}

module.exports = { REPRESENTATIVE, CALIBRATION, parseJsonStrict, validatePlan, readPrivatePlan,
  parseArgs, assertFreshRun, runC12Benchmark, runProfileCli };

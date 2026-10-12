#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { writeFileAtomicDurable } = require('../lib/atomic-write');

function fail(message, code = 'SUPERVISED_MIGRATION_FAILED') { throw Object.assign(new Error(message), { code }); }
function parseArgs(argv) {
  const result = { apply: false };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--apply') { result.apply = true; continue; }
    const value = argv[++index]; if (!value) fail(`Missing value for ${key}.`, 'SUPERVISED_MIGRATION_USAGE');
    if (key === '--instant') result.instant = value;
    else if (key === '--expected-plan') result.expectedPlan = value;
    else if (key === '--checkpoint') result.checkpoint = path.resolve(value);
    else if (key === '--notes') result.notesDir = path.resolve(value);
    else if (key === '--operation') result.operationId = value;
    else fail(`Unknown argument: ${key}.`, 'SUPERVISED_MIGRATION_USAGE');
  }
  if (!result.instant || !result.expectedPlan || !result.checkpoint || !result.notesDir || !/^[a-f0-9-]{36}$/.test(result.operationId||'')) fail('Usage: --instant <ISO> --expected-plan <sha256> --checkpoint <file> --notes <dir> --operation <id> [--apply].', 'SUPERVISED_MIGRATION_USAGE');
  if (new Date(result.instant).toISOString() !== result.instant || !/^[a-f0-9]{64}$/.test(result.expectedPlan)) fail('Migration instant or expected plan is invalid.', 'SUPERVISED_MIGRATION_USAGE');
  return result;
}
function readCheckpoint(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
function publicPlan(plan) { return { ...plan, entries: plan.entries.map(({ output, output_bytes, ...entry }) => entry) }; }
function hashPlan(plan) {
  const crypto = require('crypto'); const document = { ...plan };
  delete document.migration_plan_sha256; delete document.migration_required;
  return crypto.createHash('sha256').update(Buffer.from(JSON.stringify(document, null, 2))).digest('hex');
}
function validateCheckpoint(checkpoint) {
  if (!checkpoint || checkpoint.schema_version !== 1 || !['planned','in_progress','verified'].includes(checkpoint.state) ||
      !checkpoint.plan || checkpoint.plan.migration_plan_sha256 !== hashPlan(checkpoint.plan)) {
    fail('Migration checkpoint plan hash is invalid.');
  }
  return checkpoint;
}
function validateResume(plan, checkpoint, { verified = false } = {}) {
  const expected = new Map(checkpoint.plan.entries.map(entry => [entry.terrarium_id, entry]));
  for (const entry of plan.entries) {
    const prior = expected.get(entry.terrarium_id);
    if (!prior || (verified ? entry.source_sha256 !== prior.output_sha256 : ![prior.source_sha256, prior.output_sha256].includes(entry.source_sha256))) fail(`Migration state drifted for ${entry.terrarium_id}.`);
  }
  if (verified && plan.migration_required) fail('Verified migration still requires migration.');
}
function verifyFiles(plan, roots, fsImpl = fs) {
  for (const expected of plan.files || []) {
    const file = expected.path === 'terrariums.json'
      ? path.join(roots.notesDir, expected.path)
      : path.join(roots.notesDir, expected.path);
    let bytes; try { bytes = fsImpl.readFileSync(file); } catch (error) { if (error.code === 'ENOENT') bytes = null; else throw error; }
    const actual = bytes === null ? null : require('crypto').createHash('sha256').update(bytes).digest('hex');
    if (actual !== expected.output_sha256) fail(`Migration output file differs: ${expected.path}.`);
  }
}
function validateFileResume(plan, roots, fsImpl = fs) {
  for (const expected of plan.files || []) {
    const file = path.join(roots.notesDir, expected.path);
    let bytes; try { bytes = fsImpl.readFileSync(file); } catch (error) { if (error.code === 'ENOENT') bytes = null; else throw error; }
    const actual = bytes === null ? null : require('crypto').createHash('sha256').update(bytes).digest('hex');
    const source = expected.source_exists ? expected.source_sha256 : null;
    if (actual !== source && actual !== expected.output_sha256) fail(`Migration file state drifted: ${expected.path}.`);
  }
}
async function run(options, dependencies = {}) {
  if (!options.notesDir) fail('Migration notes directory is required.', 'SUPERVISED_MIGRATION_USAGE');
  process.env.TERRARIUM_HELPERS_ONLY = '1';
  process.env.NOTES_DIR = options.notesDir;
  const service = dependencies.service || require('../server').__baselineActivation;
  const write = dependencies.write || ((file, value) => { writeFileAtomicDurable(fs, file, `${JSON.stringify(value)}\n`, { mode: 0o600 }); fs.chmodSync(file, 0o600); });
  const verify = dependencies.verifyFiles || verifyFiles;
  let checkpoint = readCheckpoint(options.checkpoint);
  const current = service.migrationPlan(options.instant);
  if (!checkpoint) {
    if (current.migration_plan_sha256 !== options.expectedPlan) fail('Migration plan hash differs from the approved plan.');
    checkpoint = { schema_version: 1, operation_id: options.operationId, state: 'planned', plan: publicPlan(current) };
    if (options.apply) write(options.checkpoint, checkpoint);
  } else {
    validateCheckpoint(checkpoint);
    if (checkpoint.operation_id !== options.operationId || checkpoint.plan.migration_plan_sha256 !== options.expectedPlan || checkpoint.plan.migration_instant !== options.instant) fail('Migration checkpoint identity differs.');
    validateResume(current, checkpoint, { verified: checkpoint.state === 'verified' });
    if (checkpoint.state === 'in_progress') validateFileResume(checkpoint.plan, { notesDir: options.notesDir });
  }
  if (!options.apply) return { applied: false, operation_id: options.operationId, plan: checkpoint.plan };
  if (checkpoint.state === 'verified') { verify(checkpoint.plan, { notesDir: options.notesDir }); return { applied: true, resumed: true, operation_id: options.operationId, state:'verified', migration_plan_sha256:checkpoint.plan.migration_plan_sha256, migration_instant:checkpoint.plan.migration_instant, notes_dir:options.notesDir, plan: checkpoint.plan }; }
  validateFileResume(checkpoint.plan, { notesDir: options.notesDir });
  write(options.checkpoint, { ...checkpoint, state: 'in_progress' });
  await service.activate({ migrationInstant: options.instant });
  const after = service.migrationPlan(options.instant); validateResume(after, checkpoint, { verified: true });
  if (after.migration_required || after.entries.some(entry => entry.source_kind !== 'schema_v2')) fail('Migration output verification failed.');
  verify(checkpoint.plan, { notesDir: options.notesDir });
  write(options.checkpoint, { ...checkpoint, state: 'verified' });
  return { applied: true, migrated: checkpoint.plan.entries.filter(entry => entry.migration_required).length, operation_id: options.operationId, state:'verified', migration_plan_sha256:checkpoint.plan.migration_plan_sha256, migration_instant:checkpoint.plan.migration_instant, notes_dir:options.notesDir, plan: checkpoint.plan };
}
async function main(argv = process.argv.slice(2), io = process) { try { const result = await run(parseArgs(argv)); io.stdout.write(`${JSON.stringify(result)}\n`); return 0; } catch (error) { io.stderr.write(`Evergreen baseline migration failed: ${error.message}\n`); return error.code === 'SUPERVISED_MIGRATION_USAGE' ? 2 : 1; } }
if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { parseArgs, publicPlan, hashPlan, validateCheckpoint, validateResume, validateFileResume, verifyFiles, run, main };

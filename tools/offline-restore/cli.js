'use strict';

const { createRedactor } = require('../shared/cli-redaction');
const { custody } = require('./custody');
const { check, validHash } = require('./files');
const { inspect, retire } = require('./retire');

function parseArgs(args) {
  if (args.length === 0) return null;
  check(args.length === 5 && args[0] === '--apply' && args[1] === '--operation' &&
    validHash(args[2]) && args[3] === '--plan' && validHash(args[4]));
  return { operation: args[2], plan: args[4] };
}

function report(candidate, apply) {
  const { plan, hash } = candidate;
  const first = [], second = [];
  const rows = plan.reviewRows.map(({ registered, repair, camera, count, registration, baseline, files }, index) => {
    check(typeof registered === 'boolean' && typeof repair === 'boolean' && Number.isSafeInteger(count) &&
      ['held', 'vacant', 'reviewed', 'unchanged'].includes(camera) && validHash(registration) &&
      (baseline === null || validHash(baseline)) && validHash(files));
    if (repair) (registered ? second : first).push(index + 1);
    return { number: index + 1, registered, repair, camera, count, registration, baseline, files };
  });
  const result = {
    operation: plan.operation, plan: hash, kind: plan.kind,
    state: apply ? 'retired' : candidate.terminal ? 'verify-retirement' : candidate.prepared ? 'pending' : 'preview',
    retireRepairs: [...first, ...second],
    thenRetire: plan.kind === 'staged' ? ['job', 'upload', 'lock'] : [], enclosures: rows
  };
  // Only enumerations, booleans, counts and hashes. No IDs, filenames,
  // error text, lock tokens, configuration or free-form values reach output.
  createRedactor().assertNoSensitiveValueLeaks(result);
  return JSON.stringify(result);
}

async function main(args, system, output = process) {
  let reason = 'Use no arguments for inspection or --apply --operation HASH --plan HASH.';
  try {
    const apply = parseArgs(args);
    reason = 'Verify exclusive Linux rescue boot, original mounted volume, private roots and installation record.';
    const boundary = custody(system);
    reason = 'Verify the complete ordinary repair, job, camera and evidence inventory. Keep restart excluded.';
    const candidate = await inspect(boundary);
    const line = report(candidate, apply);
    if (apply) {
      reason = 'Verify operation, plan and independent Owner review. Keep restart excluded; reconcile the same case.';
      check(apply.operation === candidate.plan.operation && apply.plan === candidate.hash);
      retire(boundary, candidate);
    }
    output.stdout.write(line + '\n');
    return 0;
  } catch {
    output.stderr.write(`Offline retirement refused. ${reason}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}

module.exports = { main };

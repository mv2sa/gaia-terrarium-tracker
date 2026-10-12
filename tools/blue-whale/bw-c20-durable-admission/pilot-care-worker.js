'use strict';

// Helpers for the EXISTING component worker's Phase 2B care-fault and inspection
// phases. This is neither a standalone executable nor a new harness. Faults exit
// only inside the real worker child at the actual native or publication boundary.

const fs = require('fs');
const path = require('path');

function crashAtCarePoint(point, info = {}) {
  const proc = require('./pilot-component-authority-process').currentProcessIdentity();
  process.stdout.write(JSON.stringify({ status: 'CRASHED', exitCode: 42, pid: proc.pid, isDead: true, point, ...info }) + '\n');
  process.exit(42);
}

function armCareProcessFault(point) {
  require('./pilot-file-care').setCareTestFault(actual => {
    if (actual === point) crashAtCarePoint(actual);
  });
  require('./pilot-care-native-io').setNativeIoTestFault({ point, onCrash: crashAtCarePoint });
  require('./pilot-care-authority-protocol').setCareProtocolTestFault(actual => {
    if (actual === point) crashAtCarePoint(actual);
  });
}

async function runCareFault(config) {
  const bootstrap = await require('./pilot-component-authority').bootstrapCareComponent({
    authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
  });
  armCareProcessFault(config.careFaultPoint);
  const epoch = JSON.parse(fs.readFileSync(
    path.join(bootstrap.state.roots.N, config.terrariumId, 'enclosure_baseline.json'), 'utf8'
  )).context_epoch;
  await bootstrap.source.fileCohort.appendCare({
    workflow: 'weight_record', terrariumId: config.terrariumId, residentId: config.residentId,
    recordId: null, body: { ...config.body, context_epoch: epoch }
  });
  process.exit(0);
}

async function runCareInspect(config) {
  let bootstrap;
  try {
    bootstrap = await require('./pilot-component-authority').bootstrapCareComponent({
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
    });
  } catch (error) {
    process.stdout.write(JSON.stringify({
      blocked: `${error.code || error.name}:${error.message}`,
      blockedCode: error.code || error.name,
      blockedReason: error.reason || null
    }) + '\n');
    process.exit(0);
  }
  const cohort = bootstrap.source.fileCohort;
  const custody = require('./pilot-component-authority').readCareCustody(cohort);
  const sourcePath = path.join(bootstrap.state.roots.N, config.terrariumId, 'care', 'resident-weights.jsonl');
  const sourceLength = fs.statSync(sourcePath).size;
  let settled = true;
  try { require('./pilot-component-authority').assertCareSettled(cohort); }
  catch (error) { settled = `${error.code}:${error.reason || ''}`; }
  bootstrap.close();
  process.stdout.write(JSON.stringify({ custody, sourceLength, settled }) + '\n');
  process.exit(0);
}

module.exports = { crashAtCarePoint, armCareProcessFault, runCareFault, runCareInspect };

'use strict';

// Genuine tools v8 mixed-care fixture. Both ledgers are generated through their
// production native services before a genuine seed capture and signed enrollment.

const fs = require('fs');
const path = require('path');
const { provisionFixtureAuthority } = require('./pilot-component-authority');
const { createPilotDbFixture } = require('./pilot-db-fixtures');
const { createPilotFileFixture } = require('./pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('./pilot-context');
const { generateInitialCareLedger } = require('./pilot-component-bootstrap-care');
const { generateInitialLengthLedger } = require('./pilot-length-native');

async function createEnrolledLengthFixture({
  scratchRoot, terrariumId = 'forest-1', weightEvents = null, lengthEvents = null,
  historyRows = 3, scale = 4, beforeEnroll = null
} = {}) {
  if (typeof scratchRoot !== 'string' || !path.isAbsolute(scratchRoot)) {
    throw new TypeError('createEnrolledLengthFixture requires an absolute scratchRoot');
  }
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  const authorityRoot = path.join(scratchRoot, 'authority');
  const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });
  const dbFixture = createPilotDbFixture({ scratchRoot: path.join(scratchRoot, 'db'), scale, terrariumId });
  const fileFixture = createPilotFileFixture({
    root: path.join(scratchRoot, 'files'), terrariumId, historyRows,
    careEnabled: true, lengthEnabled: true
  });
  const source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };
  const dbContext = mintPilotDbContext({
    ledger: source.dbLedger, dbPath: dbFixture.dbPath, epoch: dbFixture.epoch, registry: dbFixture.registry
  });
  const fileContext = mintPilotFileContext({
    cohort: source.fileCohort, roots: fileFixture.roots, journalRoot: fileFixture.journalRoot,
    incarnations: fileFixture.incarnations, registry: fileFixture.registry
  });
  const contextEpoch = fileFixture.registry.contexts[terrariumId];
  await generateInitialCareLedger({
    roots: fileFixture.roots, terrariumId, residentId: fileFixture.residentActive,
    events: weightEvents || [{
      operation_id: '00000000-0000-4000-8000-00000000c801', context_epoch: contextEpoch,
      source_value: '512', source_unit: 'g', measured_date: '2026-10-01', note: 'Generated initial weight'
    }]
  });
  await generateInitialLengthLedger({
    roots: fileFixture.roots, terrariumId, residentId: fileFixture.residentActive,
    events: lengthEvents || [{
      operation_id: '00000000-0000-4000-8000-00000000c802', context_epoch: contextEpoch,
      measurement_type: 'svl', measurement_label: null, source_value: '120.50', source_unit: 'mm',
      measured_date: '2026-10-01', note: 'Generated initial length'
    }]
  });
  const seedRoot = path.join(scratchRoot, 'seed');
  fs.mkdirSync(seedRoot, { mode: 0o700 });
  const seedArgs = { db: dbFixture.db, dbContext, fileContext, source, stagingRoot: seedRoot };
  const { seedRef } = await fileFixture.cohort.captureCareSeed(seedArgs);
  const weightPath = path.join(fileFixture.roots.N, terrariumId, 'care', 'resident-weights.jsonl');
  const lengthPath = path.join(fileFixture.roots.N, terrariumId, 'care', 'resident-lengths.jsonl');
  if (typeof beforeEnroll === 'function') await beforeEnroll({ source, weightPath, lengthPath, seedRef });
  const enrollment = await fileFixture.cohort.enrollCareSources({ authority, dbContext, fileContext, seedRef, source });
  return {
    authorityRoot, authority, trustedPin, enrollment, source, dbFixture, fileFixture,
    dbContext, fileContext, seedRef, terrariumId,
    residentActive: fileFixture.residentActive, residentArchived: fileFixture.residentArchived,
    weightPath, lengthPath,
    cleanup() {
      try { fileFixture.cohort.close(); } catch (_) {}
      try { dbFixture.close(); } catch (_) {}
      try { authority.close(); } catch (_) {}
      try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch (_) {}
    }
  };
}

module.exports = { createEnrolledLengthFixture };

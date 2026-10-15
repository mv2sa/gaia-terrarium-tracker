'use strict';

// Genuine care-enrollment fixture orchestration for the Phase 2A observable
// path. It provisions a real authority, a real DB fixture, a care-enabled file
// fixture (whose native ledger is generated BEFORE enrollment), captures a
// genuine trusted seed, and enrolls the sources through the named cadence wrappers
// around the real public synchronous cores. No owner,
// witness or authority receipt is fabricated and no native writer is copied.

const fs = require('fs');
const path = require('path');
const { provisionFixtureAuthority } = require('./pilot-component-authority');
const { createPilotDbFixture } = require('./pilot-db-fixtures');
const { createPilotFileFixture } = require('./pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('./pilot-context');

async function createEnrolledCareFixture({
  scratchRoot,
  terrariumId = 'forest-1',
  careEvents = null,
  historyRows = 3,
  scale = 4,
  lengthEnabled = false,
  lengthPreferenceEnabled = false,
  weightPreferenceEnabled = false,
  mutateWeightPreference = null,
  beforeEnroll = null
} = {}) {
  if (typeof scratchRoot !== 'string' || !path.isAbsolute(scratchRoot)) {
    throw new TypeError('createEnrolledCareFixture requires an absolute scratchRoot');
  }
  if (lengthPreferenceEnabled && !lengthEnabled) throw new TypeError('Preference fixture requires lengthEnabled');
  if (weightPreferenceEnabled && lengthEnabled) throw new TypeError('Weight preference fixture cannot combine with lengthEnabled');
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  const authorityRoot = path.join(scratchRoot, 'authority');
  const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });

  const dbFixture = createPilotDbFixture({ scratchRoot: path.join(scratchRoot, 'db'), scale, terrariumId });
  const fileFixture = createPilotFileFixture({
    root: path.join(scratchRoot, 'files'), terrariumId, historyRows, careEnabled: true,
    lengthEnabled, lengthPreferenceEnabled, weightPreferenceEnabled
  });
  const source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };

  const dbContext = mintPilotDbContext({
    ledger: source.dbLedger, dbPath: dbFixture.dbPath, epoch: dbFixture.epoch, registry: dbFixture.registry
  });
  const fileContext = mintPilotFileContext({
    cohort: source.fileCohort, roots: fileFixture.roots, journalRoot: fileFixture.journalRoot,
    incarnations: fileFixture.incarnations, registry: fileFixture.registry
  });

  // Generate the genuine native care ledger BEFORE enrollment (real native
  // writer, real filesystem). The bytes are then enrolled exactly as produced.
  const { generateInitialCareLedger } = require('./pilot-component-bootstrap-care');
  const contextEpoch = fileFixture.registry.contexts[terrariumId];
  const events = careEvents || [{
    operation_id: '00000000-0000-4000-8000-00000000c001',
    context_epoch: contextEpoch,
    source_value: '512',
    source_unit: 'g',
    measured_date: '2026-10-01',
    note: 'Native initial care weight'
  }];
  await generateInitialCareLedger({ roots: fileFixture.roots, terrariumId, residentId: fileFixture.residentActive, events });

  if (lengthEnabled) {
    const { generateInitialLengthLedger } = require('./pilot-length-native');
    await generateInitialLengthLedger({
      roots: fileFixture.roots, terrariumId, residentId: fileFixture.residentActive,
      events: [{
        operation_id: '00000000-0000-4000-8000-00000000c002', context_epoch: contextEpoch,
        measurement_type: 'svl', measurement_label: null, source_value: '120', source_unit: 'mm',
        measured_date: '2026-10-01'
      }]
    });
  }
  if (lengthPreferenceEnabled) {
    await require('./pilot-file-length-preference').generateInitialNativePreference({
      roots: fileFixture.roots, terrariumId, residentId: fileFixture.residentActive, unit: 'mm'
    });
  }
  if (weightPreferenceEnabled) {
    await require('./pilot-file-weight-preference').generateInitialNativeWeightPreference({
      roots: fileFixture.roots, terrariumId, residentId: fileFixture.residentActive, unit: 'g'
    });
    if (mutateWeightPreference) {
      const preferencePath = path.join(fileFixture.roots.N, terrariumId, 'care', 'resident-weight-preferences.json');
      const document = JSON.parse(fs.readFileSync(preferencePath, 'utf8'));
      mutateWeightPreference(document, fileFixture.residentActive, fileFixture.residentArchived);
      fs.writeFileSync(preferencePath, `${JSON.stringify(document)}\n`, { mode: 0o600 });
    }
  }

  const seedRoot = path.join(scratchRoot, 'seed');
  fs.mkdirSync(seedRoot, { mode: 0o700 });
  const seedArgs = { db: dbFixture.db, dbContext, fileContext, source, stagingRoot: seedRoot };
  const { seedRef } = await fileFixture.cohort.captureCareSeed(seedArgs);

  // Test-only seam for the F3 source-ahead-of-seed refusal. The production path
  // never mutates the source between seed capture and enrollment.
  if (typeof beforeEnroll === 'function') await beforeEnroll({ source, ledgerPath: path.join(fileFixture.roots.N, terrariumId, 'care', 'resident-weights.jsonl'), seedRef });

  const enrollment = await fileFixture.cohort.enrollCareSources({ authority, dbContext, fileContext, seedRef, source });

  return {
    authorityRoot, authority, trustedPin, enrollment, source, dbFixture, fileFixture,
    dbContext, fileContext, seedRef,
    terrariumId, residentActive: fileFixture.residentActive, residentArchived: fileFixture.residentArchived,
    ledgerPath: path.join(fileFixture.roots.N, terrariumId, 'care', 'resident-weights.jsonl'),
    lengthLedgerPath: path.join(fileFixture.roots.N, terrariumId, 'care', 'resident-lengths.jsonl'),
    preferencePath: path.join(fileFixture.roots.N, terrariumId, 'care', 'resident-length-preferences.json'),
    weightPreferencePath: path.join(fileFixture.roots.N, terrariumId, 'care', 'resident-weight-preferences.json'),
    cleanup() {
      try { fileFixture.cohort.close(); } catch (_) {}
      try { dbFixture.close(); } catch (_) {}
      try { authority.close(); } catch (_) {}
      try { fs.rmSync(scratchRoot, { recursive: true, force: true }); } catch (_) {}
    }
  };
}

module.exports = { createEnrolledCareFixture };

'use strict';

const fs = require('fs');
const path = require('path');
const { createEnrolledCareFixture } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-care-fixtures');
const { openAuthorityDatabase } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-store');

function operationId(value) {
  return `123e4567-e89b-42d3-a456-${String(value).padStart(12, '0')}`;
}

async function createV9PreferenceFixture({ scratchRoot, terrariumId = 'pref-v9-terrarium', historyRows = 0 } = {}) {
  if (typeof scratchRoot !== 'string' || !path.isAbsolute(scratchRoot)) {
    throw new TypeError('Private preference scratchRoot is required');
  }
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(scratchRoot, 0o700);
  return createEnrolledCareFixture({
    scratchRoot, terrariumId, historyRows, lengthEnabled: true, lengthPreferenceEnabled: true
  });
}

function preferenceRequest(fixture, id = 1, unit = 'cm') {
  return Object.freeze({
    workflow: 'length_preference', operationId: operationId(id), terrariumId: fixture.terrariumId,
    residentId: fixture.residentActive,
    body: Object.freeze({ context_epoch: fixture.fileContext.registry.contexts[fixture.terrariumId], unit })
  });
}

async function sealV9Fixture(fixture, stagingRoot) {
  fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  const { fileCohort } = fixture.source;
  const candidate = await fileCohort.stageCareDelta({
    dbContext: fixture.dbContext, fileContext: fixture.fileContext, source: fixture.source,
    parentVerifiedCut: null, ownedStagingRoot: stagingRoot, verifiedSeed: fixture.seedRef,
    authority: fixture.authority
  });
  const verifiedCut = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
    .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot });
  return fileCohort.commitCareHandoff({
    authority: fixture.authority, enrollment: fixture.enrollment, source: fixture.source,
    verifiedCut, stagingRoot, expectedHead: null
  });
}

function withAuthorityDb(fixture, work) {
  const { db } = openAuthorityDatabase(fixture.authorityRoot);
  try { return work(db); } finally { db.close(); }
}

module.exports = { createV9PreferenceFixture, preferenceRequest, sealV9Fixture, withAuthorityDb };

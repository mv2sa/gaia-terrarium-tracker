'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createResidentWeightsService } = require('../../../lib/services/resident-weights');
const { createResidentLengthsService } = require('../../../lib/services/resident-lengths');
const { createResidentProfileAuthorityService } = require('../../../lib/services/resident-profile-authority');
const { createKeeperContinuityService } = require('../../../lib/services/keeper-continuity');
const { createRegistryService } = require('../../../lib/services/registry');
const { createAtomicBaselinePersistence } = require('../../../lib/occupancy-persistence');
const { createObservationLogStore } = require('../../../lib/observation-log-store');

function sha256Hex(bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function exerciseResidentWeights({ roots, terrariumId, residentIdActive, residentIdArchived }) {
  const tDir = path.join(roots.N, terrariumId);
  const baselinePath = path.join(tDir, 'enclosure_baseline.json');
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));

  const weightsService = createResidentWeightsService({
    fs,
    path,
    crypto,
    now: () => new Date('2026-10-01T12:00:00.000Z'),
    installationTimezone: 'UTC',
    loadAuthority: () => JSON.parse(fs.readFileSync(baselinePath, 'utf8')),
    resolveScope: (_req, tid) => ({
      terrariumId: tid,
      notesDir: path.join(roots.N, tid),
      baselineJsonFile: path.join(roots.N, tid, 'enclosure_baseline.json'),
      demo: false,
      workspaceRoot: null,
      workspaceGeneration: null
    }),
    authorize: () => ({ kind: 'keeper', label: 'Keeper Qualification' }),
    restoreBlocked: () => false,
    assertRepairClearLocked: async () => {},
    withDemoFence: (_p, fn) => fn()
  });

  const queryActive = { terrarium: terrariumId, resident_id: residentIdActive };
  const queryArchived = { terrarium: terrariumId, resident_id: residentIdArchived };

  // 1. Record valid weight measurement
  const opId1 = '00000000-0000-4000-8000-000000000011';
  const record1 = await weightsService.record({
    query: queryActive,
    request: {},
    body: {
      operation_id: opId1,
      context_epoch: baseline.context_epoch,
      source_value: '52.5',
      source_unit: 'g',
      measured_date: '2026-09-15',
      note: 'Initial qualification weight'
    }
  });
  if (record1.replayed !== false || !record1.record) {
    throw new Error('Weights record failed to persist initial measurement');
  }

  // 2. Exact idempotent replay
  const replay1 = await weightsService.record({
    query: queryActive,
    request: {},
    body: {
      operation_id: opId1,
      context_epoch: baseline.context_epoch,
      source_value: '52.5',
      source_unit: 'g',
      measured_date: '2026-09-15',
      note: 'Initial qualification weight'
    }
  });
  if (replay1.replayed !== true) {
    throw new Error('Weights idempotent replay failed');
  }

  // 3. Conflicting replay rejection
  let conflictRejected = false;
  try {
    await weightsService.record({
      query: queryActive,
      request: {},
      body: {
        operation_id: opId1,
        context_epoch: baseline.context_epoch,
        source_value: '59.0',
        source_unit: 'g',
        measured_date: '2026-09-15'
      }
    });
  } catch (err) {
    if (err.code === 'WEIGHT_OPERATION_CONFLICT') conflictRejected = true;
  }
  if (!conflictRejected) throw new Error('Weights conflicting replay was not rejected');

  // 4. Correction record
  const opIdCorr = '00000000-0000-4000-8000-000000000012';
  const corr = await weightsService.record({
    query: queryActive,
    recordId: opId1,
    request: {},
    body: {
      operation_id: opIdCorr,
      context_epoch: baseline.context_epoch,
      source_value: '53.0',
      source_unit: 'g',
      measured_date: '2026-09-15',
      note: 'Corrected scale tare'
    }
  });
  if (corr.record?.corrects !== opId1) {
    throw new Error('Weights correction did not record prior reference');
  }

  // 5. Preferences update
  const pref = await weightsService.preference({
    query: queryActive,
    request: {},
    body: {
      context_epoch: baseline.context_epoch,
      unit: 'oz'
    }
  });
  if (pref.preferred_unit !== 'oz') throw new Error('Weights preference update failed');

  // Stale epoch rejection on preference
  let prefEpochRejected = false;
  try {
    await weightsService.preference({
      query: queryActive,
      request: {},
      body: {
        context_epoch: '0'.repeat(64),
        unit: 'g'
      }
    });
  } catch (err) {
    if (err.code === 'WEIGHT_EPOCH_CONFLICT') prefEpochRejected = true;
  }
  if (!prefEpochRejected) throw new Error('Weights preference stale epoch was not rejected');

  // 6. Target update and clearing
  const targetSet = await weightsService.target({
    query: queryActive,
    request: {},
    body: {
      context_epoch: baseline.context_epoch,
      target: { lower: '48', upper: '60', unit: 'g' }
    }
  });
  if (!targetSet.target || targetSet.target.lower !== '48') throw new Error('Weights target set failed');

  // Target on archived resident must fail with WEIGHT_TARGET_ARCHIVED
  let targetArchivedRejected = false;
  try {
    await weightsService.target({
      query: queryArchived,
      request: {},
      body: {
        context_epoch: baseline.context_epoch,
        target: { lower: '40', upper: '50', unit: 'g' }
      }
    });
  } catch (err) {
    if (err.code === 'WEIGHT_TARGET_ARCHIVED') targetArchivedRejected = true;
  }
  if (!targetArchivedRejected) throw new Error('Weights target on archived resident was not rejected');

  // Target clear
  const targetCleared = await weightsService.target({
    query: queryActive,
    request: {},
    body: {
      context_epoch: baseline.context_epoch,
      target: null
    }
  });
  if (targetCleared.target !== null) throw new Error('Weights target clear failed');

  return {
    workflow: 'resident-weights',
    executed: ['record', 'replay', 'conflict', 'correction', 'preference', 'target-set', 'target-archived-reject', 'target-clear'],
    functionalExercise: 'PASSED',
    admissionDisposition: 'BLOCKED',
    admissionBlockedReason: 'CARE_PARTIAL_APPEND_UNCERTAINTY'
  };
}

async function exerciseResidentLengths({ roots, terrariumId, residentIdActive }) {
  const tDir = path.join(roots.N, terrariumId);
  const baselinePath = path.join(tDir, 'enclosure_baseline.json');
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));

  const lengthsService = createResidentLengthsService({
    fs,
    path,
    crypto,
    now: () => new Date('2026-10-01T12:00:00.000Z'),
    installationTimezone: 'UTC',
    loadAuthority: () => JSON.parse(fs.readFileSync(baselinePath, 'utf8')),
    resolveScope: (_req, tid) => ({
      terrariumId: tid,
      notesDir: path.join(roots.N, tid),
      baselineJsonFile: path.join(roots.N, tid, 'enclosure_baseline.json'),
      demo: false,
      workspaceRoot: null,
      workspaceGeneration: null
    }),
    authorize: () => ({ kind: 'keeper', label: 'Keeper Qualification' }),
    restoreBlocked: () => false,
    assertRepairClearLocked: async () => {},
    withDemoFence: (_p, fn) => fn()
  });

  const queryActive = { terrarium: terrariumId, resident_id: residentIdActive };

  // 1. Record valid length measurement
  const opId1 = '00000000-0000-4000-8000-000000000021';
  const record1 = await lengthsService.record({
    query: queryActive,
    request: {},
    body: {
      operation_id: opId1,
      context_epoch: baseline.context_epoch,
      measurement_type: 'svl',
      measurement_label: null,
      source_value: '84.0',
      source_unit: 'mm',
      measured_date: '2026-09-16',
      note: 'Initial SVL qualification'
    }
  });
  if (record1.replayed !== false || !record1.record) {
    throw new Error('Lengths record failed to persist initial measurement');
  }

  // 2. Exact idempotent replay
  const replay1 = await lengthsService.record({
    query: queryActive,
    request: {},
    body: {
      operation_id: opId1,
      context_epoch: baseline.context_epoch,
      measurement_type: 'svl',
      measurement_label: null,
      source_value: '84.0',
      source_unit: 'mm',
      measured_date: '2026-09-16',
      note: 'Initial SVL qualification'
    }
  });
  if (replay1.replayed !== true) {
    throw new Error('Lengths idempotent replay failed');
  }

  // 3. Preference update and stale epoch rejection
  const pref = await lengthsService.preference({
    query: queryActive,
    request: {},
    body: {
      context_epoch: baseline.context_epoch,
      unit: 'cm'
    }
  });
  if (pref.preferred_unit !== 'cm') throw new Error('Lengths preference update failed');

  let prefEpochRejected = false;
  try {
    await lengthsService.preference({
      query: queryActive,
      request: {},
      body: {
        context_epoch: '0'.repeat(64),
        unit: 'mm'
      }
    });
  } catch (err) {
    if (err.code === 'LENGTH_EPOCH_CONFLICT') prefEpochRejected = true;
  }
  if (!prefEpochRejected) throw new Error('Lengths preference stale epoch was not rejected');

  // 4. Target verification: Lengths service does not expose a target API
  const lengthTargetSupported = typeof lengthsService.target === 'function';

  return {
    workflow: 'resident-lengths',
    executed: ['record', 'replay', 'preference', 'preference-epoch-reject'],
    functionalExercise: 'PASSED',
    targetSupported: lengthTargetSupported,
    targetDisposition: 'BLOCKED',
    targetBlockedReason: 'LENGTH_TARGET_WORKFLOW_UNAVAILABLE',
    admissionDisposition: 'BLOCKED',
    admissionBlockedReason: 'LENGTH_PARTIAL_APPEND_UNCERTAINTY'
  };
}

async function exerciseResidentProfile({ roots, terrariumId, residentIdArchived }) {
  const profileService = createResidentProfileAuthorityService({
    fs,
    profileRoot: roots.R,
    notesDir: roots.N,
    loadAuthority: (tid) => {
      const bFile = path.join(roots.N, tid, 'enclosure_baseline.json');
      return JSON.parse(fs.readFileSync(bFile, 'utf8'));
    },
    tPathsFor: (tid) => ({
      baselineJsonFile: path.join(roots.N, tid, 'enclosure_baseline.json')
    }),
    terrariumIdPattern: /^[a-zA-Z0-9_-]+$/,
    residentIdPattern: /^[a-z0-9][a-z0-9-]{0,39}$/
  });

  const bFile = path.join(roots.N, terrariumId, 'enclosure_baseline.json');
  const baseline = JSON.parse(fs.readFileSync(bFile, 'utf8'));

  // 1. Initial snapshot read
  const initial = await profileService.get({ terrariumId, residentId: residentIdArchived });
  const initialRevision = initial ? initial.revision : null;

  // 2. Put with stale epoch rejection
  let epochRejected = false;
  try {
    await profileService.put({
      terrariumId,
      residentId: residentIdArchived,
      context_epoch: '0'.repeat(64),
      expected_revision: initialRevision,
      story: 'Stale epoch attempt',
      highlights: []
    });
  } catch (err) {
    if (err.code === 'PROFILE_EPOCH_CONFLICT') epochRejected = true;
  }
  if (!epochRejected) throw new Error('Profile put with stale epoch was not rejected');

  // 3. Put with stale revision rejection
  let revRejected = false;
  try {
    await profileService.put({
      terrariumId,
      residentId: residentIdArchived,
      context_epoch: baseline.context_epoch,
      expected_revision: 'stale-bogus-revision-hash',
      story: 'Stale revision attempt',
      highlights: []
    });
  } catch (err) {
    if (err.code === 'PROFILE_REVISION_CONFLICT') revRejected = true;
  }
  if (!revRejected) throw new Error('Profile put with stale revision was not rejected');

  // 4. Valid put
  const updated = await profileService.put({
    terrariumId,
    residentId: residentIdArchived,
    context_epoch: baseline.context_epoch,
    expected_revision: initialRevision,
    story: 'Qualified archived profile narrative',
    highlights: [{ id: '00000000-0000-4000-8000-000000000091', date: '2026-10-01', text: 'Qualified milestone' }]
  });
  if (!updated || updated.story !== 'Qualified archived profile narrative') {
    throw new Error('Valid profile put failed');
  }

  // 5. Delete with stale epoch rejection
  let deleteEpochRejected = false;
  try {
    await profileService.delete({
      terrariumId,
      residentId: residentIdArchived,
      context_epoch: '0'.repeat(64),
      expected_revision: updated.revision
    });
  } catch (err) {
    if (err.code === 'PROFILE_EPOCH_CONFLICT') deleteEpochRejected = true;
  }
  if (!deleteEpochRejected) throw new Error('Profile delete with stale epoch was not rejected');

  // 6. Delete with stale revision rejection
  let deleteRevRejected = false;
  try {
    await profileService.delete({
      terrariumId,
      residentId: residentIdArchived,
      context_epoch: baseline.context_epoch,
      expected_revision: 'wrong-revision'
    });
  } catch (err) {
    if (err.code === 'PROFILE_REVISION_CONFLICT') deleteRevRejected = true;
  }
  if (!deleteRevRejected) throw new Error('Profile delete with stale revision was not rejected');

  // 7. Valid delete
  const delRes = await profileService.delete({
    terrariumId,
    residentId: residentIdArchived,
    context_epoch: baseline.context_epoch,
    expected_revision: updated.revision
  });
  if (!delRes || delRes.deleted !== true) throw new Error('Valid profile delete failed');

  // Restore profile for subsequent reads
  await profileService.put({
    terrariumId,
    residentId: residentIdArchived,
    context_epoch: baseline.context_epoch,
    expected_revision: null,
    story: 'Restored archived profile narrative',
    highlights: []
  });

  return {
    workflow: 'resident-profile',
    executed: ['get', 'put-epoch-reject', 'put-rev-reject', 'put-valid', 'del-epoch-reject', 'del-rev-reject', 'del-valid'],
    functionalExercise: 'PASSED',
    admissionDisposition: 'BLOCKED',
    admissionBlockedReason: 'PROFILE_NATIVE_CURSOR_MISSING'
  };
}

async function exerciseKeeperContinuity({ roots }) {
  const continuityService = createKeeperContinuityService({
    notesDir: roots.N,
    fsImpl: fs
  });

  const event1 = {
    event_id: '00000000-0000-4000-8000-000000000071',
    timestamp: '2026-10-01T14:00:00.000Z',
    transition: 'owner_promoted',
    actor_label: 'keeper_native_qual',
    subject_label: 'keeper_qualification_user'
  };

  // 1. Reserve event
  const reserved = await continuityService.reserveEvent(event1);
  if (!reserved || reserved.event_id !== event1.event_id) {
    throw new Error('Continuity reserveEvent failed');
  }

  // 2. Conflicting reservation rejection
  let conflictRejected = false;
  try {
    await continuityService.reserveEvent({
      ...event1,
      transition: 'owner_demoted'
    });
  } catch (err) {
    if (err.code === 'KEEPER_CONTINUITY_CONFLICT') conflictRejected = true;
  }
  if (!conflictRejected) throw new Error('Continuity conflicting reservation was not rejected');

  // 3. Publish reserved event
  const published = await continuityService.publishReservedEvent(event1);
  if (!published || published.event_id !== event1.event_id) {
    throw new Error('Continuity publishReservedEvent failed');
  }

  // 4. Reserve and cancel a second event
  const event2 = {
    event_id: '00000000-0000-4000-8000-000000000072',
    timestamp: '2026-10-01T14:30:00.000Z',
    transition: 'owner_demoted',
    actor_label: 'keeper_native_qual',
    subject_label: 'keeper_qualification_user'
  };
  await continuityService.reserveEvent(event2);
  await continuityService.cancelReservation(event2);

  // Verification: reservations file should not contain event2
  const resFile = path.join(roots.N, 'keeper-continuity', 'reservations.json');
  const resDoc = JSON.parse(fs.readFileSync(resFile, 'utf8'));
  if (resDoc.reservations.some(r => r.event_id === event2.event_id)) {
    throw new Error('Continuity cancelReservation did not remove event');
  }

  return {
    workflow: 'keeper-continuity',
    executed: ['reserve', 'conflict-reject', 'publish', 'cancel'],
    functionalExercise: 'PASSED',
    admissionDisposition: 'BLOCKED',
    admissionBlockedReason: 'CONTINUITY_PENDING_RESERVATIONS_UNCOMMITTED'
  };
}

async function exerciseRegistryAndBaseline({ roots, terrariumId }) {
  const registryFile = path.join(roots.N, 'terrariums.json');
  const regService = createRegistryService({
    notesDir: roots.N,
    registryFile,
    fs,
    path
  });

  // 1. Save registry with valid expectedBytes
  const initialBytes = fs.readFileSync(registryFile, 'utf8');
  const initialDoc = JSON.parse(initialBytes);
  const updatedDoc = {
    ...initialDoc,
    last_qualified_utc: '2026-10-01T12:00:00.000Z'
  };
  regService.saveRegistry(updatedDoc, { expectedBytes: initialBytes });

  // 2. Save registry with stale expectedBytes (CAS mismatch)
  let casRejected = false;
  try {
    regService.saveRegistry(updatedDoc, { expectedBytes: 'stale-mismatched-bytes' });
  } catch (err) {
    if (err.code === 'REGISTRY_CAS_MISMATCH') casRejected = true;
  }
  if (!casRejected) throw new Error('Registry save with mismatched expectedBytes was not rejected');

  // 3. Baseline atomic persistence
  const baselinePersistence = createAtomicBaselinePersistence({ fs });
  const bJsonFile = path.join(roots.N, terrariumId, 'enclosure_baseline.json');
  const bTxtFile = path.join(roots.N, terrariumId, 'enclosure_baseline.txt');
  const bDoc = JSON.parse(fs.readFileSync(bJsonFile, 'utf8'));
  const currentJsonBytes = fs.readFileSync(bJsonFile, 'utf8');

  // Valid persistence
  baselinePersistence({
    jsonFile: bJsonFile,
    markdownFile: bTxtFile,
    baseline: bDoc,
    markdown: `Baseline qualification markdown for ${terrariumId}\n`,
    lockHeld: false,
    expectedJson: currentJsonBytes
  });

  // CAS mismatch persistence
  let baselineCasRejected = false;
  try {
    baselinePersistence({
      jsonFile: bJsonFile,
      markdownFile: bTxtFile,
      baseline: bDoc,
      markdown: 'Fail markdown\n',
      lockHeld: false,
      expectedJson: '{"mismatched": true}'
    });
  } catch (err) {
    if (err.code === 'BASELINE_EPOCH_CONFLICT' || err.code === 'BASELINE_CAS_MISMATCH' || err.message?.includes('Baseline changed') || err.message?.includes('CAS')) {
      baselineCasRejected = true;
    }
  }
  if (!baselineCasRejected) throw new Error('Baseline persistence with mismatched expectedJson was not rejected');

  return {
    workflow: 'registry-and-baseline',
    executed: ['registry-save', 'registry-cas-reject', 'baseline-persist', 'baseline-cas-reject'],
    functionalExercise: 'PASSED',
    admissionDisposition: 'BLOCKED',
    admissionBlockedReason: 'BASELINE_REGENERATION_PENDING'
  };
}

async function exerciseObservationPreservation({ roots, terrariumId }) {
  const obsStore = createObservationLogStore({ fs });
  const obsDir = path.join(roots.N, terrariumId, 'observations');
  const fileName = '2026-10-02-observations.jsonl';
  const filePath = path.join(obsDir, fileName);

  fs.mkdirSync(obsDir, { recursive: true, mode: 0o700 });

  // Construct raw input with:
  // 1. Valid JSON line
  // 2. Malformed JSON line
  // 3. Blank line (\n)
  // 4. Invalid UTF-8 bytes followed by newline
  // 5. Unrelated valid JSON line
  // 6. Line with missing trailing newline at EOF
  const line1 = '{"timestamp":"2026-10-01T10:00:00.000Z","resident_sighted":true,"notes":"valid-entry-1"}\n';
  const line2Malformed = '{"corrupted_raw_bytes": missing_quotes_and_brace\n';
  const line3Blank = '\n';
  const line4InvalidUtf8 = Buffer.from([0x80, 0xff, 0xfe, 0x0a]); // invalid UTF-8 bytes with newline
  const line5Unrelated = '{"timestamp":"2026-10-01T10:01:00.000Z","resident_sighted":true,"notes":"unrelated-entry-2"}\n';
  const line6NoNewline = '{"timestamp":"2026-10-01T10:02:00.000Z","resident_sighted":true,"notes":"no-trailing-newline"}';

  const initialContent = Buffer.concat([
    Buffer.from(line1 + line2Malformed + line3Blank, 'utf8'),
    line4InvalidUtf8,
    Buffer.from(line5Unrelated + line6NoNewline, 'utf8')
  ]);
  fs.writeFileSync(filePath, initialContent, { mode: 0o600 });

  // 1. Append observation entry: must repair missing newline and preserve lines 1-6 verbatim
  const appendEntry = {
    timestamp: '2026-10-01T10:03:00.000Z',
    resident_sighted: true,
    notes: 'appended-entry-3'
  };
  await obsStore.appendObservationEntry(obsDir, fileName, appendEntry);

  const afterAppend = fs.readFileSync(filePath);
  const expectedPreAppendPrefix = Buffer.concat([
    Buffer.from(line1 + line2Malformed + line3Blank, 'utf8'),
    line4InvalidUtf8,
    Buffer.from(line5Unrelated + line6NoNewline + '\n', 'utf8')
  ]);
  const appendPrefixMatches = afterAppend.subarray(0, expectedPreAppendPrefix.length).equals(expectedPreAppendPrefix);
  if (!appendPrefixMatches) {
    throw new Error('Observation append failed exact byte preservation of preceding content or EOF newline repair');
  }

  // 2. Controlled replacement with byte preservation
  const replacement = {
    timestamp: '2026-10-01T10:00:00.000Z',
    resident_sighted: true,
    notes: 'exact-replaced-entry-1'
  };

  await obsStore.rewriteObservationEntries(obsDir, fileName, {
    map: (entry) => {
      if (entry.notes === 'valid-entry-1') {
        return replacement;
      }
      return null; // keep verbatim
    }
  });

  const afterRewrite = fs.readFileSync(filePath);
  const expectedReplacedLine1 = Buffer.from(JSON.stringify(replacement) + '\n', 'utf8');
  const expectedAfterRewrite = Buffer.concat([
    expectedReplacedLine1,
    Buffer.from(line2Malformed + line3Blank, 'utf8'),
    line4InvalidUtf8,
    Buffer.from(line5Unrelated + line6NoNewline + '\n' + JSON.stringify(appendEntry) + '\n', 'utf8')
  ]);

  const exactRewriteMatch = afterRewrite.equals(expectedAfterRewrite);
  if (!exactRewriteMatch) {
    throw new Error('Observation rewrite failed exact byte preservation of preceding/unrelated/blank/malformed/invalidUTF8 original bytes');
  }

  // Clean up test file
  fs.unlinkSync(filePath);

  return {
    workflow: 'observation-byte-preservation',
    executed: ['append-eof-repair', 'preceding-bytes-preserved', 'malformed-preserved', 'blank-preserved', 'invalid-utf8-preserved', 'exact-replacement-verified'],
    verifiedAssertions: {
      appendPrefixExactMatch: appendPrefixMatches,
      rewriteExactByteMatch: exactRewriteMatch
    },
    functionalExercise: 'PASSED',
    admissionDisposition: 'BLOCKED',
    admissionBlockedReason: 'OBSERVATION_NATIVE_CURSOR_MISSING'
  };
}

async function runAllFileCohorts({ roots, terrariumId = 'terra' }) {
  const residentIdActive = `resident-${terrariumId}-1`;
  const residentIdArchived = `resident-${terrariumId}-archived`;

  const results = {
    weights: await exerciseResidentWeights({ roots, terrariumId, residentIdActive, residentIdArchived }),
    lengths: await exerciseResidentLengths({ roots, terrariumId, residentIdActive }),
    profile: await exerciseResidentProfile({ roots, terrariumId, residentIdArchived }),
    continuity: await exerciseKeeperContinuity({ roots }),
    registryAndBaseline: await exerciseRegistryAndBaseline({ roots, terrariumId }),
    observation: await exerciseObservationPreservation({ roots, terrariumId })
  };

  const missingContractsBlocked = [
    {
      workflow: 'lengths-target',
      status: 'BLOCKED',
      reason: 'LENGTH_TARGET_WORKFLOW_UNAVAILABLE'
    },
    {
      workflow: 'care-partial-append-uncertainty',
      status: 'BLOCKED',
      reason: 'CARE_PARTIAL_APPEND_UNCERTAINTY'
    },
    {
      workflow: 'pending-continuity-reservations',
      status: 'BLOCKED',
      reason: 'CONTINUITY_PENDING_RESERVATIONS_UNCOMMITTED'
    },
    {
      workflow: 'baseline-regeneration-marker',
      status: 'BLOCKED',
      reason: 'BASELINE_REGENERATION_PENDING'
    },
    {
      workflow: 'unsupported-categories-nonfsync',
      status: 'BLOCKED',
      reason: 'UNSUPPORTED_FILE_CATEGORY_NONFSYNC'
    }
  ];

  return {
    functionalSuccess: true,
    cohorts: results,
    admissionDispositions: {
      N: 'BLOCKED',
      T: 'BLOCKED',
      R: 'BLOCKED'
    },
    missingContractsBlocked
  };
}

module.exports = {
  exerciseResidentWeights,
  exerciseResidentLengths,
  exerciseResidentProfile,
  exerciseKeeperContinuity,
  exerciseRegistryAndBaseline,
  exerciseObservationPreservation,
  runAllFileCohorts,
  sha256Hex
};

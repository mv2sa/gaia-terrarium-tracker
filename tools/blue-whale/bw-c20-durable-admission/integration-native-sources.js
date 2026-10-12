'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createObservationLogStore } = require('../../../lib/observation-log-store');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const { createResidentCareStorage } = require('../../../lib/resident-care-storage');
const { createDurableAtomicWriter } = require('../../../lib/occupancy-persistence');
const { createResidentProfileAuthorityService } = require('../../../lib/services/resident-profile-authority');
const { createKeeperContinuityService } = require('../../../lib/services/keeper-continuity');
const { createRegistryPublication } = require('../../../lib/registry-publication');
const { makeProfile } = require('../../../lib/resident-profile-schema');
const { canonicalWeightGrams, stableWeightPayload } = require('../../../lib/resident-weight-values');
const { createValidMinimalJpeg } = require('./file-fixtures');
const { sha256Hex, IntegrationContractError } = require('./contracts');

const observationStore = createObservationLogStore({ fs });

async function appendNativeObservation({
  filePublisher,
  roots,
  registry,
  terrariumId,
  cutOrdinal,
  count = 1,
  lease = null
}) {
  const obsDir = path.join(roots.N, terrariumId, 'observations');
  const fileName = '2026-10-01-observations.jsonl';
  const relPath = `${terrariumId}/observations/${fileName}`;
  const fullPath = path.join(obsDir, fileName);

  const entries = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      timestamp: `2026-10-01T${String(10 + cutOrdinal).padStart(2, '0')}:${String(i).padStart(2, '0')}:00.000Z`,
      resident_sighted: true,
      resident_confirmed: true,
      resident_notes: `Confirmed sighting at cut ${cutOrdinal} item ${i}`,
      cut: cutOrdinal,
      item: i
    });
  }

  // Check if file needs newline separator (observationLogStore adds \n if missing on tail)
  let prefix = Buffer.alloc(0);
  if (fs.existsSync(fullPath)) {
    const size = fs.statSync(fullPath).size;
    if (size > 0) {
      const fd = fs.openSync(fullPath, 'r');
      try {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) {
          prefix = Buffer.from('\n');
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  }

  const entriesBytes = Buffer.from(entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const newBytes = Buffer.concat([prefix, entriesBytes]);
  const opId = `op-obs-cut-${cutOrdinal}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  filePublisher.prepare({
    operationId: opId,
    writerId: 'native-obs',
    root: 'N',
    path: relPath,
    category: 'obs',
    operation: 'append',
    beforeVersion: String(cutOrdinal),
    afterVersion: String(cutOrdinal + 1),
    expectedBytes: newBytes,
    basis: {
      scope: 'terrarium',
      terrariumId,
      registryVersion: registry.version,
      contextEpoch: registry.contexts[terrariumId]
    },
    lease
  });

  await filePublisher.commit(opId, async () => {
    for (const ent of entries) {
      await observationStore.appendObservationEntry(obsDir, fileName, ent);
    }
  }, { lease });

  return { opId, entriesCount: entries.length };
}

async function appendNativeCareWeight({
  filePublisher,
  roots,
  registry,
  terrariumId,
  residentId,
  cutOrdinal,
  count = 1,
  accounting = null,
  lease = null
}) {
  const careStorage = createResidentCareStorage({
    fs,
    path,
    ledgerFilename: 'resident-weights.jsonl',
    preferenceFilename: 'resident-weight-preferences.json',
    prefix: 'WEIGHT',
    writePreference: createDurableAtomicWriter({ fs })
  });

  const p = { notesDir: path.join(roots.N, terrariumId), terrariumId };
  const baselineLock = path.join(roots.N, terrariumId, 'enclosure_baseline.json.mutation-lock');

  const newRows = [];
  for (let i = 0; i < count; i++) {
    const body = { operation_id: `00000000-0000-4000-8000-${String(cutOrdinal * 100 + i + 1).padStart(12, '0')}`,
      context_epoch: registry.contexts[terrariumId], source_value: String(45 + cutOrdinal * 2 + i), source_unit: 'g',
      measured_date: new Date(Date.UTC(2026, 8, 1 + (cutOrdinal - 1) * count + i)).toISOString().slice(0, 10),
      note: `Generated measurement ${cutOrdinal}:${i}` };
    newRows.push({
      version: 2,
      type: 'resident_weight',
      record_id: `00000000-0000-4000-8000-${String(cutOrdinal * 100 + i + 1).padStart(12, '0')}`,
      corrects: null,
      terrarium_id: terrariumId,
      resident_id: residentId,
      context_epoch: registry.contexts[terrariumId],
      source_value: body.source_value,
      source_unit: 'g',
      grams: canonicalWeightGrams(body.source_value, body.source_unit),
      measured_date: body.measured_date,
      entered_at: `2026-10-01T${String(10 + cutOrdinal).padStart(2, '0')}:00:00.000Z`,
      note: body.note,
      actor: { kind: 'keeper', label: 'Generated keeper' },
      request_hash: sha256Hex(stableWeightPayload({ body, corrects: null, resident_id: residentId, terrarium_id: terrariumId }))
    });
  }

  // Pre-read under baseline mutation lock to get accurate byte boundaries
  let currentBytes = Buffer.alloc(0);
  await withFileMutationLock(baselineLock, async () => {
    currentBytes = careStorage.read(p, 'resident-weights.jsonl');
  });

  if (accounting) {
    accounting.recordWriterWork(currentBytes.length, 'care-ledger-full-read-overhead');
  }

  const chunks = [];
  let trackingBytes = currentBytes;
  for (const row of newRows) {
    const separator = trackingBytes.length && trackingBytes[trackingBytes.length - 1] !== 10 ? '\n' : '';
    const line = `${separator}${JSON.stringify(row)}\n`;
    const buf = Buffer.from(line, 'utf8');
    chunks.push(buf);
    trackingBytes = Buffer.concat([trackingBytes, buf]);
  }
  const newBytes = Buffer.concat(chunks);
  const opId = `op-care-cut-${cutOrdinal}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  filePublisher.prepare({
    operationId: opId,
    writerId: 'native-care',
    root: 'N',
    path: `${terrariumId}/care/resident-weights.jsonl`,
    category: 'care',
    operation: 'append',
    beforeVersion: String(cutOrdinal),
    afterVersion: String(cutOrdinal + 1),
    expectedBytes: newBytes,
    basis: {
      scope: 'terrarium',
      terrariumId,
      registryVersion: registry.version,
      contextEpoch: registry.contexts[terrariumId],
      residentId
    },
    lease
  });

  await filePublisher.commit(opId, async () => {
    await withFileMutationLock(baselineLock, async () => {
      let readState = careStorage.read(p, 'resident-weights.jsonl');
      if (accounting) accounting.recordWriterWork(readState.length, 'care-ledger-second-locked-read');
      for (const row of newRows) {
        careStorage.append(p, readState, row);
        const separator = readState.length && readState[readState.length - 1] !== 10 ? '\n' : '';
        readState = Buffer.concat([readState, Buffer.from(`${separator}${JSON.stringify(row)}\n`, 'utf8')]);
      }
    });
  }, { lease });

  return { opId, rowsCount: newRows.length };
}

async function appendNativeContinuityEvent({
  filePublisher,
  roots,
  registry,
  cutOrdinal,
  lease = null
}) {
  const relPath = 'keeper-continuity/events.json';
  const fullPath = path.join(roots.N, relPath);

  const continuityService = createKeeperContinuityService({
    notesDir: roots.N,
    fsImpl: fs
  });

  const newEvent = {
    event_id: `00000000-0000-4000-8000-${String(cutOrdinal + 50).padStart(12, '0')}`,
    timestamp: `2026-10-01T${String(10 + cutOrdinal).padStart(2, '0')}:00:00.000Z`,
    transition: 'owner_promoted',
    actor_label: 'system_bootstrap',
    subject_label: `keeper_cut_${cutOrdinal}`
  };

  const currentDoc = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  const updatedDoc = {
    ...currentDoc,
    events: [...currentDoc.events, newEvent]
  };
  const expectedBytes = Buffer.from(JSON.stringify(updatedDoc));
  const opId = `op-cont-cut-${cutOrdinal}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  filePublisher.prepare({
    operationId: opId,
    writerId: 'native-continuity',
    root: 'N',
    path: relPath,
    category: 'continuity',
    operation: 'replace',
    beforeVersion: String(cutOrdinal),
    afterVersion: String(cutOrdinal + 1),
    expectedBytes,
    basis: {
      scope: 'installation',
      registryVersion: registry.version
    },
    lease
  });

  await filePublisher.commit(opId, async () => {
    await continuityService.applyMerge([newEvent]);
  }, { lease });

  return { opId, event: newEvent };
}

async function writeNativeProfile({
  filePublisher,
  roots,
  registry,
  terrariumId,
  residentId,
  cutOrdinal,
  lease = null
}) {
  const relPath = `${terrariumId}/${residentId}.json`;
  const profileService = createResidentProfileAuthorityService({
    fs,
    profileRoot: roots.R,
    notesDir: roots.N,
    loadAuthority: (tid) => {
      const bPath = path.join(roots.N, tid, 'enclosure_baseline.json');
      return JSON.parse(fs.readFileSync(bPath, 'utf8'));
    },
    tPathsFor: (tid) => ({
      baselineJsonFile: path.join(roots.N, tid, 'enclosure_baseline.json')
    }),
    terrariumIdPattern: /^[a-zA-Z0-9_-]+$/,
    residentIdPattern: /^[a-z0-9][a-z0-9-]{0,39}$/
  });

  const profileDoc = makeProfile({
    terrariumId,
    residentId,
    story: `Updated native story at cut ${cutOrdinal}`,
    highlights: []
  });

  const expectedBytes = Buffer.from(`${JSON.stringify(profileDoc)}\n`, 'utf8');
  const opId = `op-profile-cut-${cutOrdinal}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  filePublisher.prepare({
    operationId: opId,
    writerId: 'native-profile',
    root: 'R',
    path: relPath,
    category: 'profile',
    operation: 'replace',
    beforeVersion: String(cutOrdinal),
    afterVersion: String(cutOrdinal + 1),
    expectedBytes,
    basis: {
      scope: 'terrarium',
      terrariumId,
      registryVersion: registry.version,
      contextEpoch: registry.contexts[terrariumId],
      residentId
    },
    lease
  });

  await filePublisher.commit(opId, async () => {
    await profileService.withRestoreTarget({ terrariumId, residentId }, async ({ writeProfileBytes }) => {
      writeProfileBytes(expectedBytes);
    });
  }, { lease });

  return { opId, profile: profileDoc };
}

async function addEnhancedMediaFile({
  filePublisher,
  roots,
  registry,
  terrariumId,
  mediaRelPath,
  cutOrdinal,
  lease = null
}) {
  const fullPath = path.join(roots.T, mediaRelPath);
  const jpegBytes = createValidMinimalJpeg();
  const opId = `op-media-cut-${cutOrdinal}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  // Update registry mediaOwners
  registry.mediaOwners[mediaRelPath] = terrariumId;

  filePublisher.prepare({
    operationId: opId,
    writerId: 'enhanced-media',
    root: 'T',
    path: mediaRelPath,
    category: 'media',
    operation: 'replace',
    beforeVersion: '0',
    afterVersion: '1',
    expectedBytes: jpegBytes,
    basis: {
      scope: 'terrarium',
      terrariumId,
      registryVersion: registry.version,
      contextEpoch: registry.contexts[terrariumId]
    },
    media: {
      ownerTerrarium: terrariumId,
      mtimeMs: 1760000000000,
      provenance: 'camera-feed-cut'
    },
    lease
  });

  await filePublisher.commit(opId, async () => {
    fs.mkdirSync(path.dirname(fullPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(fullPath, jpegBytes, { mode: 0o600 });
    fs.utimesSync(fullPath, 1760000000, 1760000000);
  }, { lease });

  return { opId, path: mediaRelPath };
}

async function removeFileScenario({
  filePublisher,
  roots,
  registry,
  terrariumId,
  relPath,
  beforeVersion = '1',
  afterVersion = '2',
  lease = null
}) {
  const fullPath = path.join(roots.N, relPath);
  const opId = `op-del-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

  filePublisher.prepare({
    operationId: opId,
    writerId: 'enhanced-unclassified',
    root: 'N',
    path: relPath,
    category: 'safe-unclassified',
    operation: 'delete',
    beforeVersion,
    afterVersion,
    basis: {
      scope: 'terrarium',
      terrariumId,
      registryVersion: registry.version,
      contextEpoch: registry.contexts[terrariumId]
    },
    lease
  });

  await filePublisher.commit(opId, async () => {
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
  }, { lease });

  return { opId, removed: relPath };
}

module.exports = {
  appendNativeObservation,
  appendNativeCareWeight,
  appendNativeContinuityEvent,
  writeNativeProfile,
  addEnhancedMediaFile,
  removeFileScenario
};

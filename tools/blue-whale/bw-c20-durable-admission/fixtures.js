'use strict';

const fs = require('fs');
const path = require('path');
const { createDbFixture } = require('./db-fixtures');
const { createFileFixtureFactory } = require('./file-fixtures');
const { freezeSourceOracle } = require('./oracle');
const { sha256Hex } = require('./contracts');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../../lib/atomic-write');
const {
  appendNativeObservation,
  appendNativeCareWeight,
  appendNativeContinuityEvent,
  writeNativeProfile,
  addEnhancedMediaFile,
  removeFileScenario
} = require('./integration-native-sources');

function createMasterFixture({
  root,
  scale = 16,
  terrariumIds = ['terra', 'terra-2'],
  fault = () => {}
} = {}) {
  if (!root || typeof root !== 'string') {
    throw new TypeError('root directory string required');
  }

  const resolvedRoot = path.resolve(root);
  fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });

  const authorityDir = path.join(resolvedRoot, 'authority');
  const filesDir = path.join(resolvedRoot, 'files');
  const publicationRoot = path.join(resolvedRoot, 'publication');
  const stagingRoot = path.join(resolvedRoot, 'staging');

  fs.mkdirSync(authorityDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(publicationRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });

  // 1. Initialize real V10 SQLite Database fixture (using terrarium 'terra')
  const dbFixture = createDbFixture({
    scratchRoot: authorityDir,
    scale,
    fault
  });

  // 2. Initialize real File fixture using createFileFixtureFactory
  const fileFixture = createFileFixtureFactory({
    root: filesDir,
    scale,
    terrariumIds,
    fault
  });

  const { contextEpoch, validateOccupancyAuthority } = require('../../../lib/occupancy-authority');
  const { makeProfile } = require('../../../lib/resident-profile-schema');
  const { createRegistryPublication } = require('../../../lib/registry-publication');

  for (const tid of terrariumIds) {
    const bFile = path.join(fileFixture.roots.N, tid, 'enclosure_baseline.json');
    const baseline = JSON.parse(fs.readFileSync(bFile, 'utf8'));
    const residentIdActive = `resident-${tid}-1`;
    const residentIdArchived = `resident-${tid}-archived`;

    baseline.residents = [
      { id: residentIdActive, active: true },
      { id: residentIdArchived, active: false, arrival_date: '2019-01-01', departure_date: '2019-12-31', archive_reason: 'other' }
    ];
    baseline.periods = [
      {
        resident_id: residentIdActive,
        start_at: '2020-01-01T00:00:00Z',
        end_at: null,
        arrival_date: '2020-01-01',
        departure_date: null,
        recognition_namespace: `generated-${tid}-active`,
        primary: true
      },
      {
        resident_id: residentIdArchived,
        start_at: '2019-01-01T00:00:00Z',
        end_at: '2020-01-01T00:00:00Z',
        arrival_date: '2019-01-01',
        departure_date: '2019-12-31',
        archive_reason: 'other',
        recognition_namespace: `generated-${tid}-archived`,
        primary: false
      }
    ];

    baseline.context_epoch = contextEpoch(baseline);
    if (!validateOccupancyAuthority(baseline).valid) throw new Error('Updated baseline schema invalid');

    fileFixture.baselinePersistence({ jsonFile: bFile, markdownFile: path.join(fileFixture.roots.N, tid, 'enclosure_baseline.txt'),
      baseline, markdown: `Generated baseline authority ${JSON.stringify(baseline)}\n` });
    fileFixture.registry.contexts[tid] = baseline.context_epoch;

    // Seed initial archived profile in roots.R
    const archivedProfile = makeProfile({
      terrariumId: tid,
      residentId: residentIdArchived,
      story: `Archived resident story for ${residentIdArchived}`,
      highlights: []
    });
    const profFile = path.join(fileFixture.roots.R, tid, `${residentIdArchived}.json`);
    fs.mkdirSync(path.dirname(profFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(profFile, JSON.stringify(archivedProfile), { mode: 0o600 });
  }

  // Actually exercise unchanged registry publication journal publishSync in native seed
  const regPub = createRegistryPublication({
    fs,
    path,
    registryFile: path.join(fileFixture.roots.N, 'terrariums.json'),
    notesDir: fileFixture.roots.N,
    terrariumIdPattern: /^[a-zA-Z0-9_-]+$/,
    durableWrite: writeFileAtomicDurable,
    directorySync: fsyncDirectory
  });
  regPub.publishSync(fileFixture.registry, (reg, add) => {
    for (const t of reg.terrariums) {
      add({ id: t.id, name: t.name, has_camera: false, has_sensors: false });
    }
  });

  const incarnations = {
    ...fileFixture.incarnations,
    A: dbFixture.recorder.cursor().incarnation
  };

  const fixtureId = `fix-${sha256Hex(resolvedRoot).slice(0, 16)}`;
  const fixtureBinding = {
    fixtureId,
    incarnations,
    registry: fileFixture.registry,
    authorityTerrariums: ['terra'],
    epochSha256: sha256Hex(fixtureId),
    registryVersion: fileFixture.registry.version,
    dependencyIndexSha256: sha256Hex(`dep-index-${fixtureId}`),
    missingEvidence: []
  };

  function getResolvedInventory() {
    const catalog = fileFixture.publisher.catalog();
    const inv = catalog.map(pub => ({
      root: pub.root,
      entity: pub.path,
      version: String(pub.afterVersion),
      owner_terrarium: pub.basis.scope === 'installation' ? null : pub.basis.terrariumId
    }));
    inv.push({
      root: 'A',
      entity: 'sensor-authority.db',
      version: String(dbFixture.recorder.cursor().sequence),
      owner_terrarium: null
    });
    return inv;
  }

  function getDependencyIndex() {
    return getResolvedInventory().filter(entry => entry.root !== 'A');
  }

  async function applyFixtureMutations(currentScale, cutOrdinal, barrier = null, fixedMutationCohort = null) {
    const tid = terrariumIds[0];

    // 1. DB Authority Mutation under sensor-authority lease
    const dbLease = barrier ? barrier.enter('sensor-authority') : null;
    try {
      dbFixture.applyDelta(cutOrdinal, {
        writerId: 'sensor-authority',
        transactionId: `tx-cut-${cutOrdinal}-${Date.now()}`,
        lease: dbLease
      });
    } finally {
      if (barrier && dbLease) {
        barrier.release(dbLease);
      }
    }

    // 2. Care Weight Append under native-care lease (grows history across scales 128/512/2048)
    const careLease = barrier ? barrier.enter('native-care') : null;
    try {
      const careCount = fixedMutationCohort?.care ?? Math.max(1, Math.floor(currentScale / 32));
      await appendNativeCareWeight({
        filePublisher: fileFixture.publisher,
        roots: fileFixture.roots,
        registry: fileFixture.registry,
        terrariumId: tid,
        residentId: `resident-${tid}-1`,
        cutOrdinal,
        count: careCount,
        lease: careLease
      });
    } finally {
      if (barrier && careLease) {
        barrier.release(careLease);
      }
    }

    // 3. Observation Append under native-obs lease (grows history across scales 128/512/2048)
    const obsLease = barrier ? barrier.enter('native-obs') : null;
    try {
      const obsCount = fixedMutationCohort?.observations ?? Math.max(1, Math.floor(currentScale / 32));
      await appendNativeObservation({
        filePublisher: fileFixture.publisher,
        roots: fileFixture.roots,
        registry: fileFixture.registry,
        terrariumId: tid,
        cutOrdinal,
        count: obsCount,
        lease: obsLease
      });
    } finally {
      if (barrier && obsLease) {
        barrier.release(obsLease);
      }
    }

    // 4. Continuity Event under native-continuity lease
    const contLease = barrier ? barrier.enter('native-continuity') : null;
    try {
      await appendNativeContinuityEvent({
        filePublisher: fileFixture.publisher,
        roots: fileFixture.roots,
        registry: fileFixture.registry,
        cutOrdinal,
        lease: contLease
      });
    } finally {
      if (barrier && contLease) {
        barrier.release(contLease);
      }
    }

    // 5. Resident Profile Mutation under native-profile lease
    const profLease = barrier ? barrier.enter('native-profile') : null;
    try {
      await writeNativeProfile({
        filePublisher: fileFixture.publisher,
        roots: fileFixture.roots,
        registry: fileFixture.registry,
        terrariumId: tid,
        residentId: `resident-${tid}-archived`,
        cutOrdinal,
        lease: profLease
      });
    } finally {
      if (barrier && profLease) {
        barrier.release(profLease);
      }
    }

    // 6. Enhanced Media Addition under enhanced-media lease
    const mediaLease = barrier ? barrier.enter('enhanced-media') : null;
    try {
      await addEnhancedMediaFile({
        filePublisher: fileFixture.publisher,
        roots: fileFixture.roots,
        registry: fileFixture.registry,
        terrariumId: tid,
        mediaRelPath: `2026/10/01/frame-${String(cutOrdinal + 1).padStart(3, '0')}.jpg`,
        cutOrdinal,
        lease: mediaLease
      });
    } finally {
      if (barrier && mediaLease) {
        barrier.release(mediaLease);
      }
    }

    // 7. Real File Removal Scenario on Cut 2
    if (cutOrdinal >= 2) {
      const fieldNotesRel = `${tid}/notes/user-field-notes.txt`;
      if (fs.existsSync(path.join(fileFixture.roots.N, fieldNotesRel))) {
        const delLease = barrier ? barrier.enter('enhanced-unclassified') : null;
        try {
          await removeFileScenario({
            filePublisher: fileFixture.publisher,
            roots: fileFixture.roots,
            registry: fileFixture.registry,
            terrariumId: tid,
            relPath: fieldNotesRel,
            beforeVersion: '1',
            afterVersion: '2',
            lease: delLease
          });
        } finally {
          if (barrier && delLease) {
            barrier.release(delLease);
          }
        }
      }
    }
  }

  function freezeOracleSnapshot(seal = null) {
    return freezeSourceOracle({
      db: dbFixture.db,
      dbPath: dbFixture.dbPath,
      roots: fileFixture.roots,
      registry: fileFixture.registry,
      journalRoot: fileFixture.journalRoot,
      seal
    });
  }

  // Lifetime publisher close mandatory, never delete retained native experiment evidence after run!
  function close() {
    fileFixture.publisher.close();
    dbFixture.close();
  }

  return {
    root: resolvedRoot,
    journalRoot: fileFixture.journalRoot,
    publicationRoot,
    stagingRoot,
    authorityDbDir: authorityDir,
    roots: fileFixture.roots,
    incarnations,
    registry: fileFixture.registry,
    dbFixture,
    filePublisher: fileFixture.publisher,
    fixtureBinding,
    getResolvedInventory,
    getDependencyIndex,
    authorityTerrariums: ['terra'],
    seedAllFixtureEntities: () => fileFixture.seedAllCategories(),
    applyFixtureMutations,
    freezeOracleSnapshot,
    close
  };
}

module.exports = {
  createMasterFixture
};

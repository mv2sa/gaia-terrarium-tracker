'use strict';

// Focused unit coverage for lib/restore-sensor-authority.js (BW-07 PR6a apply/recovery helper).
// The real export -> ZIP path is exercised end-to-end in
// tests/backup-sensor-authority-restore.test.js; this suite isolates the helper's authorization,
// bounded inventory, checkpoint persistence and fail-closed branches with a minimal real archive
// plus injected recovery ports.

const crypto = require('crypto');
const path = require('path');
const { createZipBuffer } = require('../lib/archive-helper');
const {
  TABLES,
  DESCRIPTORS,
  COMPANION_PATH,
  MANIFEST_PATH,
  CLASSES
} = require('../lib/sensor-authority-dla/archive-contract');
const { hashTable, hashOverallRoot, sha256 } = require('../lib/sensor-authority-dla/evidence');
const {
  DEFAULT_LIMITS,
  isSensorAuthorityManifest,
  resolveOperationalRecoveryPort,
  validateSensorAuthorityApplyPreconditions,
  verifyAuthorityDecompressedInventory,
  createArchiveChunkReader,
  formatSensorAuthoritySummary,
  executeSensorAuthorityDlaRestore
} = require('../lib/restore-sensor-authority');

const JOB_ID = '00000000-0000-4000-8000-0000000000aa';
const SHA_A = 'a'.repeat(64);

function buildAuthoritySubdoc() {
  const zeroTables = TABLES.map(source => ({
    source,
    dla_table: DESCRIPTORS[source].dlaTable,
    root: hashTable(source, []),
    rows: 0,
    chunks: []
  }));
  const companionBytes = Buffer.from(JSON.stringify({ memberships: [] }), 'utf8');
  return {
    subdoc: {
      format: 'gaia-sensor-authority-logical',
      version: 1,
      context: {
        source_fingerprint: sha256('source'),
        snapshot_time: '2030-01-01T00:00:00.000Z',
        export_operation_id: '00000000-0000-4000-8000-0000000000bb',
        app_version: '1.2.3',
        terrariums: ['terra'],
        physical_counts: Object.fromEntries(TABLES.map(table => [table, 0])),
        unresolved: 0
      },
      tables: zeroTables,
      companion: { path: COMPANION_PATH, sha256: sha256(companionBytes) },
      digest_classes: [...CLASSES],
      dla_root: hashOverallRoot(zeroTables.map(t => ({ tableName: t.source, rowCount: t.rows, tableRoot: t.root })))
    },
    companionBytes
  };
}

function outerManifestFor(subdoc) {
  return {
    selection: { categories: ['core', 'sensor_authority'], terrariums: ['terra'] },
    terrariums: [{ id: 'terra' }],
    sensor_authority: subdoc
  };
}

async function buildAuthorityArchive() {
  const { subdoc, companionBytes } = buildAuthoritySubdoc();
  const innerBytes = Buffer.from(JSON.stringify(subdoc) + '\n', 'utf8');
  const { buffer, sha256: archiveSha } = await createZipBuffer([
    { name: 'backup-manifest.json', content: JSON.stringify(outerManifestFor(subdoc)) },
    { name: 'notes/terrariums.json', content: JSON.stringify({ terrariums: [{ id: 'terra' }] }) },
    { name: MANIFEST_PATH, buffer: innerBytes },
    { name: COMPANION_PATH, buffer: companionBytes }
  ]);
  return { buffer, archiveSha, subdoc, innerBytes, companionBytes };
}

function trustedPort(overrides = {}) {
  return {
    enabled: true,
    recoveryRoot: path.join(path.sep, 'tmp', 'rec-root'),
    protectedRoots: { authorityDir: '/tmp/a', liveDir: '/tmp/a', notesDir: '/tmp/n', authDir: '/tmp/c' },
    Database: function FakeDatabase() {},
    ...overrides
  };
}

function baseJob(overrides = {}) {
  return { id: JOB_ID, sha256: SHA_A, ...overrides };
}

function applyOptions(port, job, extra = {}) {
  return {
    sensorAuthorityArchiveEnabled: true,
    recoveryPort: port,
    confirmationSha256: job.sha256,
    archiveSha256: job.sha256,
    ...extra
  };
}

describe('lib/restore-sensor-authority.js', () => {
  let archive;

  beforeAll(async () => {
    archive = await buildAuthorityArchive();
  });

  describe('isSensorAuthorityManifest', () => {
    test('is true only when sensor_authority is present and non-null', () => {
      expect(isSensorAuthorityManifest({ sensor_authority: { version: 1 } })).toBe(true);
      expect(isSensorAuthorityManifest({ sensor_authority: null })).toBe(false);
      expect(isSensorAuthorityManifest({ sensor_authority: undefined })).toBe(false);
      expect(isSensorAuthorityManifest({})).toBe(false);
      expect(isSensorAuthorityManifest(null)).toBe(false);
    });
  });

  describe('resolveOperationalRecoveryPort', () => {
    test('accepts only a fully injected, enabled, rooted port', () => {
      expect(resolveOperationalRecoveryPort()).toBeNull();
      expect(resolveOperationalRecoveryPort({})).toBeNull();
      expect(resolveOperationalRecoveryPort({ recoveryRoot: '/tmp/r' })).toBeNull();
      expect(resolveOperationalRecoveryPort({ recoveryPort: { ...trustedPort(), recoveryRoot: 7 } })).toBeNull();
      expect(resolveOperationalRecoveryPort({ recoveryPort: 'nope' })).toBeNull();
      expect(resolveOperationalRecoveryPort({ recoveryPort: [] })).toBeNull();
      expect(resolveOperationalRecoveryPort({ recoveryPort: { ...trustedPort(), enabled: false } })).toBeNull();
      expect(resolveOperationalRecoveryPort({ recoveryPort: { ...trustedPort(), recoveryRoot: '' } })).toBeNull();
      expect(resolveOperationalRecoveryPort({ recoveryPort: { ...trustedPort(), recoveryRoot: ' /tmp/r ' } })).toBeNull();
      expect(resolveOperationalRecoveryPort({ recoveryPort: { ...trustedPort(), Database: undefined } })).toBeNull();
      expect(resolveOperationalRecoveryPort({ recoveryPort: { ...trustedPort(), protectedRoots: null } })).toBeNull();

      const resolved = resolveOperationalRecoveryPort({ recoveryPort: trustedPort() });
      expect(resolved).toMatchObject({
        recoveryRoot: trustedPort().recoveryRoot,
        Database: expect.any(Function),
        restoreDla: null
      });

      const injectedRestore = () => {};
      const withRestore = resolveOperationalRecoveryPort({ recoveryPort: trustedPort({ restoreDla: injectedRestore }) });
      expect(withRestore.restoreDla).toBe(injectedRestore);
    });

    test('recognizes the sensorRecoveryPort and sensorAuthorityRecovery aliases', () => {
      expect(resolveOperationalRecoveryPort({ sensorRecoveryPort: trustedPort() })).not.toBeNull();
      expect(resolveOperationalRecoveryPort({ sensorAuthorityRecovery: trustedPort() })).not.toBeNull();
    });
  });

  describe('validateSensorAuthorityApplyPreconditions', () => {
    test('a manifest without sensor_authority requires nothing', () => {
      expect(validateSensorAuthorityApplyPreconditions({ manifest: { sensor_authority: null } })).toEqual({ required: false, port: null });
      expect(validateSensorAuthorityApplyPreconditions({ manifest: {} })).toEqual({ required: false, port: null });
    });

    test('refuses when the capability flag is off, even with a trusted port', () => {
      const job = baseJob();
      expect(() => validateSensorAuthorityApplyPreconditions({
        manifest: outerManifestFor(archive.subdoc),
        options: applyOptions(trustedPort(), job, { sensorAuthorityArchiveEnabled: false }),
        job
      })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED', status: 400 }));
    });

    test('refuses when no operational trusted port is injected', () => {
      const job = baseJob();
      expect(() => validateSensorAuthorityApplyPreconditions({
        manifest: outerManifestFor(archive.subdoc),
        options: { sensorAuthorityArchiveEnabled: true },
        job
      })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED', status: 400 }));
    });

    test('rejects an incomplete authority scope before confirmation', () => {
      const job = baseJob();
      const manifest = outerManifestFor(archive.subdoc);
      manifest.selection = { categories: ['core'], terrariums: ['terra'] };
      expect(() => validateSensorAuthorityApplyPreconditions({
        manifest,
        options: applyOptions(trustedPort(), job),
        job
      })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));
    });

    test('requires a mandatory SHA confirmation that matches the job', () => {
      const manifest = outerManifestFor(archive.subdoc);
      const job = baseJob();
      const missing = applyOptions(trustedPort(), job, { confirmationSha256: undefined });
      expect(() => validateSensorAuthorityApplyPreconditions({ manifest, options: missing, job }))
        .toThrow(expect.objectContaining({ code: 'RESTORE_JOB_HASH_MISMATCH', status: 409 }));

      const mismatch = applyOptions(trustedPort(), job, { confirmationSha256: 'b'.repeat(64) });
      expect(() => validateSensorAuthorityApplyPreconditions({ manifest, options: mismatch, job }))
        .toThrow(expect.objectContaining({ code: 'RESTORE_JOB_HASH_MISMATCH' }));

      const jobWithoutHash = baseJob({ sha256: undefined });
      expect(() => validateSensorAuthorityApplyPreconditions({
        manifest, options: applyOptions(trustedPort(), jobWithoutHash, { confirmationSha256: SHA_A }), job: jobWithoutHash
      })).toThrow(expect.objectContaining({ code: 'RESTORE_JOB_HASH_MISMATCH' }));

      const archiveMismatch = applyOptions(trustedPort(), job, { archiveSha256: 'c'.repeat(64) });
      expect(() => validateSensorAuthorityApplyPreconditions({ manifest, options: archiveMismatch, job }))
        .toThrow(expect.objectContaining({ code: 'RESTORE_JOB_HASH_MISMATCH' }));
    });

    test('returns the operational port when fully authorized', () => {
      const job = baseJob();
      const result = validateSensorAuthorityApplyPreconditions({
        manifest: outerManifestFor(archive.subdoc),
        options: applyOptions(trustedPort(), job),
        job
      });
      expect(result.required).toBe(true);
      expect(result.port.recoveryRoot).toBe(trustedPort().recoveryRoot);
    });
  });

  describe('verifyAuthorityDecompressedInventory', () => {
    test('returns the streamed entry inventory for a valid archive', async () => {
      const manifest = outerManifestFor(archive.subdoc);
      const { authorityZipEntries } = await verifyAuthorityDecompressedInventory({
        source: archive.buffer,
        manifest
      });
      expect(authorityZipEntries.map(e => e.path).sort()).toEqual([COMPANION_PATH, MANIFEST_PATH]);
      expect(authorityZipEntries.every(e => /^[0-9a-f]{64}$/.test(e.sha256))).toBe(true);
    });

    test('rejects a missing inner manifest entry', async () => {
      const { subdoc, companionBytes } = buildAuthoritySubdoc();
      const { buffer } = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify(outerManifestFor(subdoc)) },
        { name: COMPANION_PATH, buffer: companionBytes }
      ]);
      await expect(verifyAuthorityDecompressedInventory({ source: buffer, manifest: outerManifestFor(subdoc) }))
        .rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_MANIFEST_MISMATCH', status: 400 });
    });

    test('rejects inner/outer subdocument divergence', async () => {
      const { subdoc, companionBytes } = buildAuthoritySubdoc();
      const different = { ...subdoc, version: 2 };
      const { buffer } = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify(outerManifestFor(subdoc)) },
        { name: MANIFEST_PATH, buffer: Buffer.from(JSON.stringify(different) + '\n', 'utf8') },
        { name: COMPANION_PATH, buffer: companionBytes }
      ]);
      await expect(verifyAuthorityDecompressedInventory({ source: buffer, manifest: outerManifestFor(subdoc) }))
        .rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_MANIFEST_MISMATCH' });
    });

    test('rejects a structurally invalid DLA manifest', async () => {
      const { subdoc, companionBytes } = buildAuthoritySubdoc();
      const tampered = { ...subdoc, dla_root: '0'.repeat(64) };
      const { buffer } = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify(outerManifestFor(tampered)) },
        { name: MANIFEST_PATH, buffer: Buffer.from(JSON.stringify(tampered) + '\n', 'utf8') },
        { name: COMPANION_PATH, buffer: companionBytes }
      ]);
      await expect(verifyAuthorityDecompressedInventory({ source: buffer, manifest: outerManifestFor(tampered) }))
        .rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_INVALID', status: 400 });
    });
  });

  describe('createArchiveChunkReader', () => {
    test('reads a chunk on demand', async () => {
      const readChunk = createArchiveChunkReader({ source: archive.buffer });
      const bytes = await readChunk(MANIFEST_PATH);
      expect(bytes.equals(archive.innerBytes)).toBe(true);
    });

    test('maps a missing chunk to the DLA loader ENOENT code', async () => {
      const readChunk = createArchiveChunkReader({ source: archive.buffer, limits: DEFAULT_LIMITS });
      await expect(readChunk('sensor-authority/does-not-exist.ndjson'))
        .rejects.toMatchObject({ code: 'ENOENT' });
    });

    test('propagates unrelated archive read failures unchanged', async () => {
      const readChunk = createArchiveChunkReader({ source: Buffer.from('not a zip archive') });
      await expect(readChunk(MANIFEST_PATH)).rejects.toThrow();
    });
  });

  describe('formatSensorAuthoritySummary', () => {
    test('defaults to a dormant status and copies counts', () => {
      expect(formatSensorAuthoritySummary({ recoveryId: 'r', dlaRoot: 'd', counts: { sensor_events: 2 } })).toEqual({
        status: 'dormant',
        recovery_id: 'r',
        dla_root: 'd',
        counts: { sensor_events: 2 }
      });
      expect(formatSensorAuthoritySummary({ recoveryId: 'r', dlaRoot: 'd', counts: {}, status: 'ready' }).status).toBe('ready');
    });
  });

  describe('executeSensorAuthorityDlaRestore', () => {
    function publishedJob() {
      const recoveryId = 'f'.repeat(32);
      const counts = archive.subdoc.context.physical_counts;
      return baseJob({
        recoveryId,
        dlaPublished: true,
        dlaCheckpoint: { phase: 'published', recoveryId, dlaRoot: archive.subdoc.dla_root, counts: { ...counts }, replayed: false, publishedAt: 42 },
        sensorAuthorityResult: { status: 'dormant', recovery_id: recoveryId, dla_root: archive.subdoc.dla_root, counts: { ...counts } }
      });
    }

    test('preserves published proof across steps and an error, then acknowledges a verified replay', async () => {
      const job = publishedJob();
      const original = structuredClone(job);
      let fail = true;
      const restoreDla = jest.fn(async ({ step, requireExistingPublication, recoveryId }) => {
        expect(requireExistingPublication).toBe(true);
        step('before-read-manifest');
        expect(job).toEqual(original);
        if (fail) throw new Error('suspended');
        step('after-publish-target');
        return { recoveryId, dlaRoot: archive.subdoc.dla_root, counts: { ...archive.subdoc.context.physical_counts }, replayed: true };
      });
      const args = { manifest: outerManifestFor(archive.subdoc), uploadPath: archive.buffer, job, options: applyOptions(trustedPort({ restoreDla }), job) };
      await expect(executeSensorAuthorityDlaRestore(args)).rejects.toThrow('suspended');
      expect(job).toEqual(original);
      fail = false;
      await expect(executeSensorAuthorityDlaRestore(args)).resolves.toMatchObject({ executed: true, replayed: true });
      expect(restoreDla).toHaveBeenCalledTimes(2);
      expect(job.dlaCheckpoint).toEqual({ ...original.dlaCheckpoint, replayed: true });
      expect(job.sensorAuthorityResult).toEqual(original.sensorAuthorityResult);
    });

    test.each(['id', 'root', 'counts', 'replayed'])('rejects wrong revalidation %s without changing proof', async field => {
      const job = publishedJob();
      const original = structuredClone(job);
      const result = { recoveryId: job.recoveryId, dlaRoot: archive.subdoc.dla_root, counts: { ...archive.subdoc.context.physical_counts }, replayed: true };
      if (field === 'id') result.recoveryId = 'a'.repeat(32);
      if (field === 'root') result.dlaRoot = 'a'.repeat(64);
      if (field === 'counts') result.counts = {};
      if (field === 'replayed') result.replayed = false;
      const restoreDla = jest.fn(async () => result);
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc), uploadPath: archive.buffer, job,
        options: applyOptions(trustedPort({ restoreDla }), job)
      })).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_PUBLICATION_MISMATCH' });
      expect(job).toEqual(original);
      expect(restoreDla).toHaveBeenCalledTimes(1);
    });

    test.each(['id', 'root', 'counts', 'status', 'publishedAt'])('rejects invalid saved %s before restore', async field => {
      const job = publishedJob();
      if (field === 'id') job.recoveryId = 'a'.repeat(32);
      if (field === 'root') job.dlaCheckpoint.dlaRoot = 'a'.repeat(64);
      if (field === 'counts') job.sensorAuthorityResult.counts = {};
      if (field === 'status') job.sensorAuthorityResult.status = 'active';
      if (field === 'publishedAt') delete job.dlaCheckpoint.publishedAt;
      const original = structuredClone(job);
      const restoreDla = jest.fn();
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc), uploadPath: archive.buffer, job,
        options: applyOptions(trustedPort({ restoreDla }), job)
      })).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_PUBLICATION_MISMATCH' });
      expect(restoreDla).not.toHaveBeenCalled();
      expect(job).toEqual(original);
    });

    test('does not acknowledge replay if persistence fails', async () => {
      const job = publishedJob();
      const original = structuredClone(job);
      const restoreDla = async ({ recoveryId }) => ({ recoveryId, dlaRoot: archive.subdoc.dla_root, counts: archive.subdoc.context.physical_counts, replayed: true });
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc), uploadPath: archive.buffer, job,
        options: applyOptions(trustedPort({ restoreDla }), job),
        persistJobSafely: () => new Error('checkpoint failed')
      })).rejects.toThrow('checkpoint failed');
      expect(job).toEqual(original);
    });

    test('does nothing for a manifest without sensor_authority', async () => {
      await expect(executeSensorAuthorityDlaRestore({
        manifest: {},
        uploadPath: archive.buffer,
        job: baseJob()
      })).resolves.toEqual({ executed: false, summary: null });
    });

    test('refuses before any restore when the capability is disabled', async () => {
      const restoreCalls = [];
      const port = trustedPort({ restoreDla: async () => { restoreCalls.push('x'); return {}; } });
      const job = baseJob();
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc),
        uploadPath: archive.buffer,
        job,
        options: applyOptions(port, job, { sensorAuthorityArchiveEnabled: false })
      })).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED' });
      expect(restoreCalls).toEqual([]);
      expect(job.recoveryId).toBeUndefined();
    });

    test('journal all phases, derives a durable recovery id and publishes before returning', async () => {
      const phases = [];
      const port = trustedPort({
        restoreDla: async ({ step, recoveryId }) => {
          step('fake-before-table', {});
          step('fake-publish', { replayed: false });
          return { recoveryId, dlaRoot: 'd'.repeat(64), counts: { sensor_events: 3 }, replayed: false };
        }
      });
      const job = baseJob();
      const persisted = [];
      const result = await executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc),
        uploadPath: archive.buffer,
        job,
        options: applyOptions(port, job),
        persistJobSafely: (j, action) => { persisted.push({ phase: j.dlaCheckpoint.phase, action }); return null; },
        nowFn: () => 1234
      });

      phases.push(job.dlaCheckpoint.phase);
      expect(result.executed).toBe(true);
      expect(result.replayed).toBe(false);
      expect(result.summary).toEqual({
        status: 'dormant',
        recovery_id: job.recoveryId,
        dla_root: 'd'.repeat(64),
        counts: { sensor_events: 3 }
      });
      expect(job.dlaPublished).toBe(true);
      expect(job.sensorAuthorityResult).toBe(result.summary);
      expect(job.recoveryId).toMatch(/^[0-9a-f]{32}$/);
      expect(job.recoveryId).toBe(crypto.createHash('sha256').update(`${JOB_ID}:${SHA_A}`).digest('hex').slice(0, 32));
      expect(persisted.map(p => p.phase)).toEqual(['starting', 'fake-before-table', 'fake-publish', 'published']);
      expect(persisted[0].action).toBe('checkpointing DLA restore start');
    });

    test('reuses a valid durable recovery id and records replayed phases', async () => {
      const port = trustedPort({
        restoreDla: async ({ step, recoveryId }) => {
          step('fake-publish', { replayed: true });
          return { recoveryId, dlaRoot: 'e'.repeat(64), counts: {}, replayed: true };
        }
      });
      const job = baseJob({ recoveryId: 'f'.repeat(32) });
      const result = await executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc),
        uploadPath: archive.buffer,
        job,
        options: applyOptions(port, job),
        persistJobSafely: () => null,
        fsImpl: require('fs'),
        nowFn: () => 5
      });
      expect(job.recoveryId).toBe('f'.repeat(32));
      expect(result.replayed).toBe(true);
      expect(job.dlaCheckpoint.replayed).toBe(true);
    });

    test('falls back to documented defaults for omitted optional injection points', async () => {
      const port = trustedPort({
        restoreDla: async ({ step, recoveryId }) => {
          step('fake-no-details');
          return { recoveryId, dlaRoot: '1'.repeat(64), counts: {}, replayed: false };
        }
      });
      const job = baseJob();
      const result = await executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc),
        uploadPath: archive.buffer,
        job,
        options: applyOptions(port, job)
      });
      expect(result.executed).toBe(true);
      expect(job.dlaCheckpoint).toMatchObject({ phase: 'published', replayed: false });
      expect(job.dlaCheckpoint.replayed).toBe(false);
    });

    test('fails closed when the start checkpoint cannot be persisted', async () => {
      const restoreCalls = [];
      const port = trustedPort({ restoreDla: async () => { restoreCalls.push('x'); return {}; } });
      const job = baseJob();
      const persistError = new Error('disk full persisting start');
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc),
        uploadPath: archive.buffer,
        job,
        options: applyOptions(port, job),
        persistJobSafely: () => persistError
      })).rejects.toBe(persistError);
      expect(restoreCalls).toEqual([]);
      expect(job.dlaCheckpoint.phase).toBe('starting');
    });

    test('fails closed when a phase checkpoint cannot be persisted', async () => {
      const port = trustedPort({
        restoreDla: async ({ step }) => { step('fake-phase', {}); return {}; }
      });
      const job = baseJob();
      const persistError = new Error('fsync uncertainty');
      let calls = 0;
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc),
        uploadPath: archive.buffer,
        job,
        options: applyOptions(port, job),
        persistJobSafely: () => {
          calls += 1;
          return calls === 1 ? null : persistError;
        }
      })).rejects.toBe(persistError);
      expect(job.dlaCheckpoint.phase).toBe('fake-phase');
    });

    test('keeps a published DLA when the completion checkpoint fails', async () => {
      const port = trustedPort({
        restoreDla: async ({ recoveryId }) => ({ recoveryId, dlaRoot: 'a'.repeat(64), counts: {}, replayed: false })
      });
      const job = baseJob();
      const persistError = new Error('publication checkpoint failed');
      let calls = 0;
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc),
        uploadPath: archive.buffer,
        job,
        options: applyOptions(port, job),
        persistJobSafely: () => {
          calls += 1;
          return calls === 2 ? persistError : null;
        }
      })).rejects.toBe(persistError);
      expect(job.dlaPublished).toBe(true);
      expect(job.dlaCheckpoint.phase).toBe('published');
    });

    test('records a coded restore failure and never discards progress', async () => {
      const coded = Object.assign(new Error('DLA storage failure'), { code: 'DLA_STORAGE_FAILED' });
      const port = trustedPort({ restoreDla: async ({ step }) => { step('fake-phase', {}); throw coded; } });
      const job = baseJob();
      const persisted = [];
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc),
        uploadPath: archive.buffer,
        job,
        options: applyOptions(port, job),
        persistJobSafely: (j, action) => { persisted.push({ phase: j.dlaCheckpoint.phase, action }); return null; }
      })).rejects.toBe(coded);
      expect(job.dlaCheckpoint).toMatchObject({
        phase: 'fake-phase',
        error: { code: 'DLA_STORAGE_FAILED', message: 'DLA storage failure' }
      });
      expect(job.dlaPublished).toBeUndefined();
      expect(persisted.at(-1).action).toBe('recording DLA restore failure');
    });

    test('records an uncoded restore failure under the generic DLA code', async () => {
      const port = trustedPort({ restoreDla: async () => { throw new Error('boom'); } });
      const job = baseJob();
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(archive.subdoc),
        uploadPath: archive.buffer,
        job,
        options: applyOptions(port, job),
        persistJobSafely: () => null
      })).rejects.toMatchObject({ message: 'boom' });
      expect(job.dlaCheckpoint).toMatchObject({ phase: 'starting', error: { code: 'DLA_RESTORE_FAILED' } });
    });

    test('rejects an archive whose inner manifest is missing before any restore', async () => {
      const { subdoc, companionBytes } = buildAuthoritySubdoc();
      const { buffer } = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify(outerManifestFor(subdoc)) },
        { name: COMPANION_PATH, buffer: companionBytes }
      ]);
      const restoreCalls = [];
      const port = trustedPort({ restoreDla: async () => { restoreCalls.push('x'); return {}; } });
      const job = baseJob();
      await expect(executeSensorAuthorityDlaRestore({
        manifest: outerManifestFor(subdoc),
        uploadPath: buffer,
        job,
        options: applyOptions(port, job)
      })).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_MANIFEST_MISMATCH' });
      expect(restoreCalls).toEqual([]);
    });
  });
});

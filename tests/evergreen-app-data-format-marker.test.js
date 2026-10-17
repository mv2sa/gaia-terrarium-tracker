'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  readMarker,
  advanceMarkerToFormat2,
  renderFormat2Marker,
  renderFormat2RestoreMarker,
  initializeRestoreMarker
} = require('../scripts/evergreen/app-data-format-marker');
const markerCore = require('../lib/app-data-format-marker-core');
const {
  acquireOperation,
  readJournal,
  transitionJournal,
  releaseOperation
} = require('../scripts/evergreen/update-journal');

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function tempDir(name = 'marker-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  roots.push(dir);
  fs.chmodSync(dir, 0o700);
  return dir;
}

function privateFile(dir, name, content = 'data') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

function artifactFixture(base) {
  const dir = path.join(base, 'artifacts');
  fs.mkdirSync(dir, { mode: 0o700 });
  const files = {
    notesBackup: privateFile(dir, 'notes.zip'),
    oldImage: privateFile(dir, 'old-image.tar'),
    environment: privateFile(dir, 'env'),
    compose: privateFile(dir, 'compose'),
    evidence: privateFile(dir, 'evidence'),
    piBaseline: privateFile(dir, 'pi')
  };
  const hashes = Object.fromEntries(
    Object.entries(files).map(([key, file]) => [
      key,
      crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    ])
  );
  return { files, hashes };
}

function authorizedOperationFixture() {
  const base = tempDir('marker-auth-');
  const stateDir = path.join(base, 'state');
  const markerStateDir = path.join(base, 'marker-state');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  fs.mkdirSync(markerStateDir, { mode: 0o700 });

  const artifacts = artifactFixture(base);
  const operationId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const planSha256 = 'c'.repeat(64);
  const instant = '2026-08-20T12:00:00.000Z';

  const identities = {
    source_image_id: `sha256:${'1'.repeat(64)}`,
    target_image_ref: `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:${'2'.repeat(64)}`,
    old_image_archive_sha256: artifacts.hashes.oldImage,
    environment_sha256: artifacts.hashes.environment,
    compose_sha256: artifacts.hashes.compose,
    pi_baseline_sha256: artifacts.hashes.piBaseline,
    release_version: '2.1.12',
    release_revision: 'a'.repeat(40),
    authority_state: 'disabled',
    operation_config_sha256: 'f'.repeat(64)
  };

  const rendered = renderFormat2Marker({
    operationId,
    migrationInstant: instant,
    planSha256
  });

  const migration = {
    required: true,
    state: 'planned',
    plan_sha256: planSha256,
    preimage_sha256: 'd'.repeat(64),
    output_sha256: 'e'.repeat(64),
    preimage_manifest_sha256: '9'.repeat(64),
    marker_preimage_sha256: null,
    instant
  };

  const operation = acquireOperation({ stateDir, operationId, identities, migration });

  transitionJournal({
    stateDir,
    token: operation.token,
    phase: 'verified',
    nextAction: 'initialize-marker',
    identities: {
      notes_backup_sha256: artifacts.hashes.notesBackup,
      evidence_manifest_sha256: artifacts.hashes.evidence
    },
    migration: { state: 'verified', marker_output_sha256: rendered.sha256 },
    incompatibleWrites: true,
    completedStep: 'migration'
  });

  const fchownSync = jest.fn();
  const markerFs = {
    ...fs,
    lstatSync(file) {
      const stat = fs.lstatSync(file);
      if (path.resolve(String(file)) !== markerStateDir) return stat;
      return new Proxy(stat, {
        get(target, key) {
          if (key === 'uid' || key === 'gid') return 10001;
          const result = Reflect.get(target, key, target);
          return typeof result === 'function' ? result.bind(target) : result;
        }
      });
    },
    fchownSync
  };

  return {
    base,
    stateDir,
    markerStateDir,
    token: operation.token,
    operationId,
    planSha256,
    instant,
    artifacts,
    rendered,
    markerFs,
    fchownSync
  };
}

describe('App Data Format Marker', () => {
  test('pure marker core rejects malformed roots, files, UTF-8, schemas and restore/migration bindings', () => {
    const base = tempDir('marker-core-');
    expect(markerCore.canonicalUtc('2026-08-20T12:00:00.000Z')).toBe(true);
    expect(markerCore.canonicalUtc('2026-02-30T12:00:00.000Z')).toBe(false);
    expect(markerCore.canonicalUtc(null)).toBe(false);
    expect(markerCore.markerPath(base)).toBe(path.join(base, 'app-data-format.json'));
    expect(markerCore.privateRoot(base).root).toBe(base);
    expect(() => markerCore.readMarker()).toThrow();
    expect(() => markerCore.initializeRestoreMarker()).toThrow();
    expect(() => markerCore.renderFormat2RestoreMarker()).toThrow('operation ID');
    expect(() => markerCore.validateMarker(null)).toThrow('malformed');
    expect(() => markerCore.validateMarker([])).toThrow('malformed');
    expect(() => markerCore.validateMarker({ schema_version: 1, app_data_format_version: 3,
      initialized_at: '2026-08-20T12:00:00.000Z' })).toThrow('malformed');
    expect(markerCore.validateMarker({ schema_version: 1, app_data_format_version: 1,
      initialized_at: '2026-08-20T12:00:00.000Z' }).app_data_format_version).toBe(1);
    expect(() => markerCore.validateMarker({ schema_version: 1, app_data_format_version: 2,
      initialized_from: 'verified_isolated_backup_restore', initialized_at: '2026-08-20T12:00:00.000Z',
      restore_operation_id: 'bad', restore_point_binding: 'a'.repeat(64) })).toThrow('restore binding');
    expect(() => markerCore.validateMarker({ schema_version: 1, app_data_format_version: 2,
      initialized_from: 'migration', initialized_at: '2026-08-20T12:00:00.000Z',
      migration_operation_id: 'bad', migration_plan_sha256: 'a'.repeat(64) })).toThrow('migration binding');
    expect(markerCore.fail).toThrow();
    expect(() => markerCore.privateRoot('', fs)).toThrow('unsafe');
    const symlink = path.join(base, 'symlink-root');
    fs.symlinkSync(base, symlink);
    expect(() => markerCore.privateRoot(symlink, fs)).toThrow('unsafe');
    const modeRoot = path.join(base, 'mode-root');
    fs.mkdirSync(modeRoot, { mode: 0o755 }); fs.chmodSync(modeRoot, 0o755);
    expect(() => markerCore.privateRoot(modeRoot, fs)).toThrow('unsafe');
    expect(() => markerCore.privateRoot(base, { ...fs, realpathSync: () => '/different/root' })).toThrow('unsafe');
    expect(() => markerCore.privateRoot(base, { ...fs, lstatSync: file => {
      const stat = fs.lstatSync(file);
      return new Proxy(stat, { get(target, key) { if (key === 'uid' || key === 'gid') return 1; const got = Reflect.get(target, key, target); return typeof got === 'function' ? got.bind(target) : got; } });
    } }, true)).toThrow('UID/GID 10001');
  });

  test('pure marker core bounds marker file reads and uses exclusive no-follow output without requiring chown', () => {
    const base = tempDir('marker-core-read-');
    const marker = path.join(base, 'app-data-format.json');
    const valid = Buffer.from('{"schema_version":1,"app_data_format_version":1,"initialized_at":"2026-08-20T12:00:00.000Z"}\n');
    fs.writeFileSync(marker, valid, { mode: 0o600 }); fs.chmodSync(marker, 0o600);
    expect(markerCore.readRaw(base).value.app_data_format_version).toBe(1);
    const changedFs = { ...fs, readFileSync(fd, ...args) {
      if (typeof fd === 'number') return Buffer.alloc(valid.length - 1);
      return fs.readFileSync(fd, ...args);
    } };
    expect(() => markerCore.readRaw(base, changedFs)).toThrow('size changed');
    fs.chmodSync(marker, 0o644);
    expect(() => markerCore.readRaw(base)).toThrow('path is unsafe');
    fs.chmodSync(marker, 0o600);
    fs.unlinkSync(marker); fs.writeFileSync(marker, Buffer.from([0xff]), { mode: 0o600 });
    fs.chmodSync(marker, 0o600);
    expect(() => markerCore.readRaw(base)).toThrow('UTF-8');
    fs.unlinkSync(marker); fs.writeFileSync(marker, 'x'.repeat(65537), { mode: 0o600 }); fs.chmodSync(marker, 0o600);
    expect(() => markerCore.readRaw(base)).toThrow('unsafe');
    fs.unlinkSync(marker);
    fs.writeFileSync(marker, '{bad json', { mode: 0o600 }); fs.chmodSync(marker, 0o600);
    expect(() => markerCore.readRaw(base)).toThrow();
    fs.unlinkSync(marker);
    fs.writeFileSync(marker, valid, { mode: 0o600 }); fs.chmodSync(marker, 0o600);
    fs.linkSync(marker, path.join(base, 'marker-hardlink'));
    expect(() => markerCore.readRaw(base)).toThrow('path is unsafe');
    fs.unlinkSync(path.join(base, 'marker-hardlink'));
    fs.unlinkSync(marker);
    fs.symlinkSync(path.join(base, 'missing-marker'), marker);
    expect(() => markerCore.readRaw(base)).toThrow();
    fs.unlinkSync(marker);
    const withoutChown = { ...fs, fchownSync: undefined };
    const result = markerCore.initializeRestoreMarker({ stateDir: base, restoreOperationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      pointBinding: 'a'.repeat(64), restoreInstant: '2026-08-20T12:00:00.000Z', fsImpl: withoutChown });
    expect(result.applied).toBe(true);
    expect(markerCore.readMarker({ stateDir: base }).restore_point_binding).toBe('a'.repeat(64));
    const withoutNoFollow = { ...fs, constants: { ...fs.constants, O_NOFOLLOW: 0 } };
    expect(markerCore.readRaw(base, withoutNoFollow).value.restore_point_binding).toBe('a'.repeat(64));
    const noFollowState = path.join(base, 'no-follow-state'); fs.mkdirSync(noFollowState, { mode: 0o700 }); fs.chmodSync(noFollowState, 0o700);
    expect(markerCore.initializeRestoreMarker({ stateDir: noFollowState, restoreOperationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      pointBinding: 'b'.repeat(64), restoreInstant: '2026-08-20T12:00:00.000Z', fsImpl: withoutNoFollow }).applied).toBe(true);
    const plainFile = path.join(base, 'plain-private-file');
    markerCore.writeExclusive(plainFile, Buffer.from('private'), fs.lstatSync(base));
    expect(fs.readFileSync(plainFile, 'utf8')).toBe('private');
  });

  test('pure marker core rejects a write whose no-follow readback differs from the frozen bytes', () => {
    const base = tempDir('marker-core-readback-');
    const originalRead = fs.readFileSync;
    const driftedFs = { ...fs, readFileSync(file, ...args) {
      const bytes = originalRead(file, ...args);
      if (typeof file === 'number' && Buffer.isBuffer(bytes) && bytes.includes(Buffer.from('restore_point_binding'))) {
        const text = bytes.toString('utf8').replace('"restore_point_binding":"a', '"restore_point_binding":"b');
        return Buffer.from(text);
      }
      return bytes;
    } };
    expect(() => markerCore.initializeRestoreMarker({ stateDir: base,
      restoreOperationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', pointBinding: 'a'.repeat(64),
      restoreInstant: '2026-08-20T12:00:00.000Z', fsImpl: driftedFs })).toThrow('write verification failed');
  });

  test('pure renderFormat2Marker renders exact bytes and hash deterministically', () => {
    const operationId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const migrationInstant = '2026-08-20T12:00:00.000Z';
    const planSha256 = 'b'.repeat(64);

    const rendered = renderFormat2Marker({ operationId, migrationInstant, planSha256 });
    expect(rendered.value).toEqual({
      schema_version: 1,
      app_data_format_version: 2,
      initialized_from: 'supervised_occupancy_schema_v2',
      initialized_at: migrationInstant,
      migration_operation_id: operationId,
      migration_plan_sha256: planSha256
    });

    const expectedBytes = Buffer.from(`${JSON.stringify(rendered.value)}\n`);
    expect(rendered.bytes).toEqual(expectedBytes);
    expect(rendered.sha256).toBe(crypto.createHash('sha256').update(expectedBytes).digest('hex'));
  });

  test('renderFormat2Marker validates inputs and fails closed on invalid parameters', () => {
    const valid = {
      operationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      migrationInstant: '2026-08-20T12:00:00.000Z',
      planSha256: 'a'.repeat(64)
    };

    expect(() => renderFormat2Marker({ ...valid, operationId: 'invalid-id' })).toThrow('invalid');
    expect(() => renderFormat2Marker({ ...valid, migrationInstant: 'not-utc' })).toThrow('canonical UTC');
    expect(() => renderFormat2Marker({ ...valid, planSha256: 'short' })).toThrow('invalid');
  });

  test('advanceMarkerToFormat2 writes rendered bytes and does not leak private paths in output', () => {
    const fix = authorizedOperationFixture();

    const dry = advanceMarkerToFormat2({
      stateDir: fix.stateDir,
      markerStateDir: fix.markerStateDir,
      token: fix.token,
      artifacts: fix.artifacts.files,
      operationId: fix.operationId,
      planSha256: fix.planSha256,
      apply: false,
      fsImpl: fix.markerFs
    });

    expect(dry.applied).toBe(false);
    expect(dry.role).toBe('app-data-format');
    expect(dry.output_sha256).toBe(fix.rendered.sha256);
    expect(dry.path).toBeUndefined();
    expect(fs.existsSync(path.join(fix.markerStateDir, 'app-data-format.json'))).toBe(false);

    const applied = advanceMarkerToFormat2({
      stateDir: fix.stateDir,
      markerStateDir: fix.markerStateDir,
      token: fix.token,
      artifacts: fix.artifacts.files,
      operationId: fix.operationId,
      planSha256: fix.planSha256,
      apply: true,
      fsImpl: fix.markerFs
    });

    expect(applied.applied).toBe(true);
    expect(applied.resumed).toBe(false);
    expect(applied.role).toBe('app-data-format');
    expect(applied.output_sha256).toBe(fix.rendered.sha256);
    expect(applied.path).toBeUndefined();

    const markerOnDisk = fs.readFileSync(path.join(fix.markerStateDir, 'app-data-format.json'));
    expect(markerOnDisk).toEqual(fix.rendered.bytes);
    expect(crypto.createHash('sha256').update(markerOnDisk).digest('hex')).toBe(fix.rendered.sha256);
    expect(fix.fchownSync).toHaveBeenCalledWith(expect.any(Number), 10001, 10001);
  });

  test('advanceMarkerToFormat2 resumes cleanly if format-2 marker already written (crash after rename)', () => {
    const fix = authorizedOperationFixture();

    // Simulate crash after rename before journal completion
    fs.writeFileSync(path.join(fix.markerStateDir, 'app-data-format.json'), fix.rendered.bytes, { mode: 0o600 });

    const resumed = advanceMarkerToFormat2({
      stateDir: fix.stateDir,
      markerStateDir: fix.markerStateDir,
      token: fix.token,
      artifacts: fix.artifacts.files,
      operationId: fix.operationId,
      planSha256: fix.planSha256,
      apply: true,
      fsImpl: fix.markerFs
    });

    expect(resumed.applied).toBe(true);
    expect(resumed.resumed).toBe(true);
    expect(resumed.role).toBe('app-data-format');
    expect(resumed.output_sha256).toBe(fix.rendered.sha256);
    expect(resumed.path).toBeUndefined();
  });

  test('advanceMarkerToFormat2 rejects third-party or conflicting format-2 marker (CAS failure)', () => {
    const fix = authorizedOperationFixture();

    const conflicting = renderFormat2Marker({
      operationId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      migrationInstant: fix.instant,
      planSha256: fix.planSha256
    });
    fs.writeFileSync(path.join(fix.markerStateDir, 'app-data-format.json'), conflicting.bytes, { mode: 0o600 });

    expect(() =>
      advanceMarkerToFormat2({
        stateDir: fix.stateDir,
        markerStateDir: fix.markerStateDir,
        token: fix.token,
        artifacts: fix.artifacts.files,
        operationId: fix.operationId,
        planSha256: fix.planSha256,
        apply: true,
        fsImpl: fix.markerFs
      })
    ).toThrow('belongs to another migration');
  });

  test('advanceMarkerToFormat2 rejects unexpected preimage drift when preimage hash does not match journal', () => {
    const fix = authorizedOperationFixture();

    fs.writeFileSync(
      path.join(fix.markerStateDir, 'app-data-format.json'),
      JSON.stringify({ schema_version: 1, app_data_format_version: 1, initialized_at: '2026-08-01T00:00:00.000Z' }) + '\n',
      { mode: 0o600 }
    );

    expect(() =>
      advanceMarkerToFormat2({
        stateDir: fix.stateDir,
        markerStateDir: fix.markerStateDir,
        token: fix.token,
        artifacts: fix.artifacts.files,
        operationId: fix.operationId,
        planSha256: fix.planSha256,
        apply: true,
        fsImpl: fix.markerFs
      })
    ).toThrow('preimage differs');
  });

  test('readMarker fails closed when state directory is not 0700 or not non-symlink', () => {
    const base = tempDir('marker-security-');
    const markerDir = path.join(base, 'insecure-marker');
    fs.mkdirSync(markerDir, { mode: 0o755 });
    fs.writeFileSync(path.join(markerDir, 'app-data-format.json'), '{"schema_version":1,"app_data_format_version":1,"initialized_at":"2026-08-01T00:00:00.000Z"}\n', { mode: 0o600 });

    expect(() => readMarker({ stateDir: markerDir })).toThrow('unsafe');
  });

  test('request-supplied marker_output_sha256 at acquire/prepare fails closed', () => {
    const base = tempDir('marker-prepare-reject-');
    const stateDir = path.join(base, 'state');
    fs.mkdirSync(stateDir, { mode: 0o700 });
    const artifacts = artifactFixture(base);
    const identities = {
      source_image_id: `sha256:${'1'.repeat(64)}`,
      target_image_ref: `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:${'2'.repeat(64)}`,
      old_image_archive_sha256: artifacts.hashes.oldImage,
      environment_sha256: artifacts.hashes.environment,
      compose_sha256: artifacts.hashes.compose,
      pi_baseline_sha256: artifacts.hashes.piBaseline,
      release_version: '2.1.12',
      release_revision: 'a'.repeat(40),
      authority_state: 'disabled',
      operation_config_sha256: 'f'.repeat(64)
    };
    const migrationWithPrematureOutput = {
      required: true,
      state: 'planned',
      plan_sha256: 'c'.repeat(64),
      preimage_sha256: 'd'.repeat(64),
      output_sha256: 'e'.repeat(64),
      preimage_manifest_sha256: '9'.repeat(64),
      marker_preimage_sha256: null,
      marker_output_sha256: '1'.repeat(64),
      instant: '2026-08-20T12:00:00.000Z'
    };
    expect(() =>
      acquireOperation({
        stateDir,
        operationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        identities,
        migration: migrationWithPrematureOutput
      })
    ).toThrow('must not contain marker output hash before marker initialization');
  });

  test('advanceMarkerToFormat2 fails if journal is missing marker_output_sha256', () => {
    const fix = authorizedOperationFixture();
    // Simulate journal missing marker_output_sha256
    const badJournal = {
      ...readJournal({ stateDir: fix.stateDir }),
      migration: {
        ...readJournal({ stateDir: fix.stateDir }).migration,
        marker_output_sha256: undefined
      }
    };
    // Force write the journal bypassing validateJournal
    fs.writeFileSync(
      path.join(fix.stateDir, 'evergreen-update.json'),
      `${JSON.stringify({ ...badJournal, migration: { ...badJournal.migration, marker_output_sha256: undefined } })}\n`,
      { mode: 0o600 }
    );
    expect(() =>
      advanceMarkerToFormat2({
        stateDir: fix.stateDir,
        markerStateDir: fix.markerStateDir,
        token: fix.token,
        artifacts: fix.artifacts.files,
        operationId: fix.operationId,
        planSha256: fix.planSha256,
        apply: true,
        fsImpl: fix.markerFs
      })
    ).toThrow();
  });

  describe('Restore-specific format-2 marker', () => {
    test('renderFormat2RestoreMarker renders exact bytes and deterministic hash', () => {
      const restoreOperationId = '11111111-2222-3333-4444-555555555555';
      const restoreInstant = '2026-10-16T12:00:00.000Z';
      const pointBinding = 'a'.repeat(64);

      const rendered = renderFormat2RestoreMarker({ restoreOperationId, restoreInstant, pointBinding });
      expect(rendered.value).toEqual({
        schema_version: 1,
        app_data_format_version: 2,
        initialized_from: 'verified_isolated_backup_restore',
        initialized_at: restoreInstant,
        restore_operation_id: restoreOperationId,
        restore_point_binding: pointBinding
      });

      const expectedBytes = Buffer.from(`${JSON.stringify(rendered.value)}\n`);
      expect(rendered.bytes).toEqual(expectedBytes);
      expect(rendered.sha256).toBe(crypto.createHash('sha256').update(expectedBytes).digest('hex'));
    });

    test('renderFormat2RestoreMarker rejects malformed inputs', () => {
      const valid = {
        restoreOperationId: '11111111-2222-3333-4444-555555555555',
        restoreInstant: '2026-10-16T12:00:00.000Z',
        pointBinding: 'b'.repeat(64)
      };

      expect(() => renderFormat2RestoreMarker({ ...valid, restoreOperationId: 'not-a-uuid' })).toThrow('invalid');
      expect(() => renderFormat2RestoreMarker({ ...valid, restoreInstant: 'invalid-time' })).toThrow('canonical UTC');
      expect(() => renderFormat2RestoreMarker({ ...valid, pointBinding: 'short' })).toThrow('invalid');
    });

    test('initializeRestoreMarker writes exclusive 0600 marker in fresh 0700 state dir', () => {
      const base = tempDir('marker-restore-');
      const stateDir = path.join(base, 'fresh-state');
      fs.mkdirSync(stateDir, { mode: 0o700 });

      const restoreOperationId = '22222222-3333-4444-5555-666666666666';
      const restoreInstant = '2026-10-16T15:00:00.000Z';
      const pointBinding = 'c'.repeat(64);

      const result = initializeRestoreMarker({
        stateDir,
        restoreOperationId,
        pointBinding,
        restoreInstant
      });

      expect(result.applied).toBe(true);
      expect(result.role).toBe('app-data-format');
      expect(result.marker.initialized_from).toBe('verified_isolated_backup_restore');
      expect(result.marker.restore_operation_id).toBe(restoreOperationId);
      expect(result.marker.restore_point_binding).toBe(pointBinding);

      // Verify readMarker validates it
      const readBack = readMarker({ stateDir });
      expect(readBack).toEqual(result.marker);

      // Verify file permissions
      const stat = fs.statSync(path.join(stateDir, 'app-data-format.json'));
      expect(stat.mode & 0o777).toBe(0o600);
    });

    test('initializeRestoreMarker fails closed if marker file already exists', () => {
      const base = tempDir('marker-restore-exists-');
      const stateDir = path.join(base, 'existing-state');
      fs.mkdirSync(stateDir, { mode: 0o700 });
      fs.writeFileSync(path.join(stateDir, 'app-data-format.json'), 'already exists', { mode: 0o600 });

      expect(() =>
        initializeRestoreMarker({
          stateDir,
          restoreOperationId: '22222222-3333-4444-5555-666666666666',
          pointBinding: 'd'.repeat(64),
          restoreInstant: '2026-10-16T15:00:00.000Z'
        })
      ).toThrow(expect.objectContaining({ code: 'APP_DATA_FORMAT_MARKER_EXISTS' }));
    });

    test('readMarker rejects verified_isolated_backup_restore marker with invalid restore binding', () => {
      const base = tempDir('marker-restore-invalid-');
      const stateDir = path.join(base, 'state');
      fs.mkdirSync(stateDir, { mode: 0o700 });

      // Missing point binding
      const badMarker = {
        schema_version: 1,
        app_data_format_version: 2,
        initialized_from: 'verified_isolated_backup_restore',
        initialized_at: '2026-10-16T12:00:00.000Z',
        restore_operation_id: '22222222-3333-4444-5555-666666666666'
      };
      fs.writeFileSync(path.join(stateDir, 'app-data-format.json'), `${JSON.stringify(badMarker)}\n`, { mode: 0o600 });

      expect(() => readMarker({ stateDir })).toThrow('Format-2 marker restore binding is invalid.');
    });
  });
});

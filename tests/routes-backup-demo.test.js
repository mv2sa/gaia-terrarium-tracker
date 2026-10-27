'use strict';

// Focused end-to-end coverage for routes/backup.js: the synchronous /api/backup/export route
// (unchanged v1 semantics) and restore preview/apply. The Blue Whale BW-01 file-backed export
// *job* lifecycle (queueing, TTL cleanup, disk-full classification, staging-directory safety,
// etc.) lives in tests/routes-backup-file-backed.test.js -- both files share their fixture setup
// via tests/routes-backup-demo-fixtures.js so neither duplicates the router-mounting boilerplate.

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const {
  fs,
  path,
  testDir,
  notesDir,
  defaultRegistry,
  cleanTestDir,
  resetFixtures,
  writeRegistry,
  loadRegistry,
  saveRegistry,
  isValidTrendDate,
  writeFileAtomic,
  binaryParser,
  archiveFor,
  mountedBackup,
  createBackupArchive,
  readBackupManifest,
  RestorePreviewError,
  buildRestorePreview,
  listZipEntries,
  readZipEntryBuffer,
  createZipBuffer
} = createRoutesBackupFixtures('temp_routes_backup_demo');

beforeEach(() => {
  resetFixtures();
});

afterAll(() => {
  cleanTestDir();
});

describe('backup route factory', () => {
  test('exports V2 archives excluding auth while retaining stored disabled-capability photos with notice', async () => {
    fs.writeFileSync(path.join(notesDir, 'setup-token.txt'), 'secret-token', 'utf8');
    fs.mkdirSync(path.join(notesDir, 'auth'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'auth', 'local-auth.json'), '{"secret":true}', 'utf8');

    const { client } = mountedBackup();
    const response = await client.get('/api/backup/export').buffer(true).parse(binaryParser);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/zip');
    expect(response.headers['content-disposition']).toContain('terrarium-tracker-backup-2026-06-24T12-34-56-789Z.zip');
    expect(response.headers['x-backup-sha256']).toMatch(/^[a-f0-9]{64}$/);
    const entries = (await listZipEntries(response.body)).map(entry => entry.name);
    expect(entries).toContain('backup-manifest.json');
    expect(entries).toContain('notes/primary/photos/keeper.jpg');
    expect(entries).toContain('notes/terrariums.json');
    expect(entries).not.toContain('notes/setup-token.txt');
    expect(entries).not.toContain('notes/auth/local-auth.json');
    expect(entries).toContain('notes/camera-off/photos/excluded.jpg');
    const manifest = JSON.parse((await readZipEntryBuffer(response.body, 'backup-manifest.json')).toString('utf8'));
    expect(manifest.exclusions).toEqual(expect.arrayContaining(['auth-protected-paths', 'environment-secrets']));
    expect(manifest).toMatchObject({ version: 2, archive_scope: 'selective' });
    expect(manifest.omissions).toContainEqual(expect.objectContaining({ path: 'notes/camera-off/photos/excluded.jpg', reason: 'stored-photos-retained-camera-disabled' }));
  });

  test('maps direct backup export failures to the existing 500 response', async () => {
    const logger = { error: jest.fn() };
    const { client } = mountedBackup({
      createBackupArchive: jest.fn(async () => { throw new Error(`${notesDir}/primary/config.json failed`); }),
      logger
    });

    const response = await client.get('/api/backup/export');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: 'Failed to create backup archive.', code: 'BACKUP_EXPORT_FAILED' });
    expect(JSON.stringify(response.body)).not.toContain(notesDir);
    expect(logger.error).toHaveBeenCalledWith('[backup/export] Failed to create backup archive:', expect.stringContaining('failed'));
  });
  test('previews restore archives from JSON or uploaded buffers without writing files', async () => {
    const archive = await archiveFor({
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const target = path.join(notesDir, 'restored', 'config.json');

    const jsonPreview = await mountedBackup().client
      .post('/api/backup/restore/dry-run')
      .send({ archiveBase64: archive.buffer.toString('base64') });
    expect(jsonPreview.status).toBe(200);
    expect(jsonPreview.body).toMatchObject({
      source: 'restore_dry_run',
      live_writes_performed: false,
      checksum_verified: true
    });
    expect(fs.existsSync(target)).toBe(false);

    const filePreview = await mountedBackup({
      parseRestoreArchiveUpload: (req, res, next) => {
        req.file = { buffer: archive.buffer };
        next();
      }
    }).client.post('/api/backup/restore/dry-run').send({});
    expect(filePreview.status).toBe(200);
    expect(filePreview.body.files[0]).toMatchObject({ path: 'notes/restored/config.json', action: 'write' });
    expect(fs.existsSync(target)).toBe(false);

    const fallbackPreview = await mountedBackup({
      parseRestoreArchiveUpload: (req, res, next) => {
        req.file = { buffer: 'not-a-buffer' };
        next();
      }
    }).client.post('/api/backup/restore/dry-run').send({ archiveBase64: archive.buffer.toString('base64') });
    expect(fallbackPreview.status).toBe(200);
    expect(fs.existsSync(target)).toBe(false);
  });

  test('rejects restore previews on upload, validation, archive, and unexpected failures', async () => {
    const validArchive = await archiveFor({
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const uploadRejected = await mountedBackup({
      parseRestoreArchiveUpload: (req, res) => res.status(400).json({
        error: 'Backup archive is too large for restore preview/apply.',
        code: 'LIMIT_FILE_SIZE'
      })
    }).client.post('/api/backup/restore/dry-run').send({ archiveBase64: validArchive.buffer.toString('base64') });
    expect(uploadRejected.status).toBe(400);
    expect(uploadRejected.body.code).toBe('LIMIT_FILE_SIZE');

    const badPayload = Buffer.from('{"restored":true}', 'utf8');
    const badArchive = await createZipBuffer([
      { name: 'backup-manifest.json', content: JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: 1,
        files: [{ path: 'notes/restored/config.json', size: badPayload.length, sha256: 'bad' }]
      }) },
      { name: 'notes/restored/config.json', buffer: badPayload }
    ]);
    const checksum = await mountedBackup().client
      .post('/api/backup/restore/dry-run')
      .send({ archiveBase64: badArchive.buffer.toString('base64') });
    expect(checksum.status).toBe(400);
    expect(checksum.body.code).toBe('CHECKSUM_MISMATCH');

    const noCode = await mountedBackup({
      buildRestorePreview: jest.fn(async () => { throw new RestorePreviewError('Preview failed without a code.'); })
    }).client.post('/api/backup/restore/dry-run').send({ archiveBase64: Buffer.from('zip').toString('base64') });
    expect(noCode.status).toBe(400);
    expect(noCode.body.code).toBe('RESTORE_PREVIEW_FAILED');

    const archiveError = new Error('Unsafe archive');
    archiveError.name = 'ArchiveValidationError';
    archiveError.code = 'ZIP_SLIP';
    const archiveFailure = await mountedBackup({
      buildRestorePreview: jest.fn(async () => { throw archiveError; })
    }).client.post('/api/backup/restore/dry-run').send({ archiveBase64: Buffer.from('zip').toString('base64') });
    expect(archiveFailure.status).toBe(400);
    expect(archiveFailure.body.code).toBe('ZIP_SLIP');

    const logger = { error: jest.fn() };
    const unexpected = await mountedBackup({
      buildRestorePreview: jest.fn(async () => { throw new Error('disk unavailable'); }),
      logger
    }).client.post('/api/backup/restore/dry-run').send({ archiveBase64: Buffer.from('zip').toString('base64') });
    expect(unexpected.status).toBe(500);
    expect(unexpected.body.code).toBe('RESTORE_PREVIEW_FAILED');
    expect(logger.error).toHaveBeenCalledWith('[backup/restore/dry-run] Failed to preview restore:', 'disk unavailable');
  });

  test('applies restore archives with atomic writes, registry merge, legacy corrections, and audit counts', async () => {
    const registryPayload = Buffer.from(JSON.stringify({
      default_terrarium: 'restored',
      terrariums: [{
        id: 'restored',
        name: 'Restored Full Metadata',
        role: 'animal',
        resident: 'Fern',
        has_camera: true,
        has_sensors: true,
        camera_prefix: 'restored'
      }]
    }), 'utf8');
    const observationPayload = Buffer.from([
      JSON.stringify({ image: '/legacy/photo-1.jpg', observation: { summary: 'one' } }),
      '',
      JSON.stringify({ image: '/legacy/photo-2.jpg', observation: { summary: 'two' } })
    ].join('\n'), 'utf8');
    const files = [
      { path: 'notes/terrariums.json', buffer: registryPayload },
      { path: 'notes/restored/observations/2026-06-20-observations.jsonl', buffer: observationPayload },
      { path: 'notes/restored/observations/2026-06-monthly-report.json', buffer: Buffer.from('{"photo_path":"/legacy/month.jpg"}', 'utf8') },
      { path: 'notes/restored/observations/2026-Q2-quarterly-report.json', buffer: Buffer.from('{"title":"quarter"}', 'utf8') },
      { path: 'notes/restored/observations/2026-yearly-report.json', buffer: Buffer.from('{"title":"year"}', 'utf8') },
      { path: 'notes/restored/observations/custom-report.json', buffer: Buffer.from('{"title":"custom"}', 'utf8') },
      { path: 'notes/restored/photos/uploaded_2026-06-22T08-00-00-000Z.jpg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) },
      { path: 'notes/restored/sensors/2026-06-23-sensors.jsonl', buffer: Buffer.from('{"timestamp":"2026-06-23T12:00:00"}\n', 'utf8') },
      { path: 'notes/restored/config.json', buffer: Buffer.from('{"path":"/legacy/config.json","note":"/legacy should stay in prose"}', 'utf8') },
      { path: 'notes/restored/blob.bin', buffer: Buffer.from('/legacy/raw-binary', 'utf8') }
    ];
    const archive = await archiveFor({
      files,
      terrariums: [{ id: 'restored', name: 'Restored Manifest', role: 'animal', has_camera: true, has_sensors: true }]
    });
    const writeSpy = jest.fn(writeFileAtomic);
    const { client } = mountedBackup({ writeFileAtomic: writeSpy });

    const dryRun = await client.post('/api/backup/restore/dry-run').send({ archiveBase64: archive.buffer.toString('base64') });
    expect(dryRun.status).toBe(200);
    expect(fs.existsSync(path.join(notesDir, 'restored', 'config.json'))).toBe(false);

    const applied = await client.post('/api/backup/restore/apply').send({
      archiveBase64: archive.buffer.toString('base64'),
      legacyPathRewrites: JSON.stringify([{ from: '/legacy', to: '/restored' }])
    });

    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({
      success: true,
      mode: 'additive',
      terrariums_created: ['restored'],
      terrariums_updated: [],
      files_written: files.filter(file => file.path !== 'notes/terrariums.json').map(file => file.path),
      restore_audit: {
        terrarium_count: 1,
        observation_count: 2,
        report_count: 4,
        uploaded_image_count: 1,
        sensor_history_day_count: 1,
        earliest_restored_date: '2026-01-01',
        latest_restored_date: '2026-06-23',
        latest_data_date: '2026-06-23',
        view_latest_data_date: '2026-06-23'
      }
    });
    expect(writeSpy).toHaveBeenCalled();
    expect(fs.readFileSync(path.join(notesDir, 'restored', 'observations', '2026-06-20-observations.jsonl'), 'utf8')).toContain('/restored/photo-1.jpg');
    expect(JSON.parse(fs.readFileSync(path.join(notesDir, 'restored', 'config.json'), 'utf8')).path).toBe('/restored/config.json');
    expect(fs.readFileSync(path.join(notesDir, 'restored', 'blob.bin'), 'utf8')).toBe('/legacy/raw-binary');
    expect(applied.body.legacy_path_corrections).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: 'notes/restored/config.json', path: 'path', from: '/legacy/config.json', to: '/restored/config.json' }),
      expect.objectContaining({ file: 'notes/restored/observations/2026-06-20-observations.jsonl', line: 1, path: 'image' })
    ]));
    const registry = loadRegistry();
    expect(registry.terrariums.find(item => item.id === 'restored')).toMatchObject({
      name: 'Restored Full Metadata',
      resident: 'Fern'
    });
  });

  test('selects restore default terrariums from incoming metadata and safe fallbacks', async () => {
    writeRegistry({ default_terrarium: null, terrariums: [] });
    const incomingDefaultRegistry = Buffer.from(JSON.stringify({
      default_terrarium: 'incoming-default',
      terrariums: [{ id: 'incoming-default', name: 'Incoming Default Full', role: 'animal', has_camera: false, has_sensors: false }]
    }), 'utf8');
    const incomingDefaultArchive = await archiveFor({
      terrariums: [{ id: 'incoming-default', name: 'Incoming Default', role: 'animal', has_camera: false, has_sensors: false }],
      defaultTerrarium: 'incoming-default',
      files: [{ path: 'notes/terrariums.json', buffer: incomingDefaultRegistry }]
    });
    const incomingDefault = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: incomingDefaultArchive.buffer.toString('base64') });
    expect(incomingDefault.status).toBe(200);
    expect(loadRegistry().default_terrarium).toBe('incoming-default');

    writeRegistry({ default_terrarium: null, terrariums: [] });
    const animalFallbackArchive = await archiveFor({
      terrariums: [{ id: 'animal-fallback', name: 'Animal Fallback', role: 'animal', has_camera: false, has_sensors: false }],
      defaultTerrarium: 'missing-default',
      files: []
    });
    const animalFallback = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: animalFallbackArchive.buffer.toString('base64') });
    expect(animalFallback.status).toBe(200);
    expect(loadRegistry().default_terrarium).toBe('animal-fallback');

    writeRegistry({ default_terrarium: null, terrariums: [] });
    const referenceFallbackArchive = await archiveFor({
      terrariums: [{ id: 'ambient-restore', name: 'Ambient Restore', role: 'reference', has_camera: false, has_sensors: true }],
      defaultTerrarium: 'missing-default',
      files: []
    });
    const referenceFallback = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: referenceFallbackArchive.buffer.toString('base64') });
    expect(referenceFallback.status).toBe(200);
    expect(loadRegistry().default_terrarium).toBe('ambient-restore');

    writeRegistry({ default_terrarium: null, terrariums: [] });
    const emptyArchive = await createZipBuffer([
      { name: 'backup-manifest.json', content: JSON.stringify({ format: 'terrarium-tracker-backup', version: 1, files: [] }) }
    ]);
    const empty = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: emptyArchive.buffer.toString('base64') });
    expect(empty.status).toBe(200);
    expect(empty.body.restore_audit.terrarium_count).toBe(0);
    expect(loadRegistry()).toEqual({ default_terrarium: null, terrariums: [] });
  });

  test('leaves restore audit dates empty when report date parsing rejects a matched path', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'invalid-date-audit', name: 'Invalid Date Audit', role: 'animal', has_camera: false, has_sensors: false }],
      files: [
        { path: 'notes/invalid-date-audit/observations/2026-Q2-quarterly-report.json', buffer: Buffer.from('{"title":"quarter"}', 'utf8') }
      ]
    });
    const response = await mountedBackup({
      isValidTrendDate: jest.fn(date => date !== '2026-04-01' && isValidTrendDate(date))
    }).client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64') });

    expect(response.status).toBe(200);
    expect(response.body.restore_audit).toMatchObject({
      report_count: 1,
      earliest_restored_date: null,
      latest_restored_date: null,
      latest_data_date: null,
      view_latest_data_date: null
    });
  });

  test('keeps additive registry merges idempotent when injected preview reports no conflicts', async () => {
    const manifest = {
      format: 'terrarium-tracker-backup',
      version: 1,
      terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal' }],
      files: []
    };
    const response = await mountedBackup({
      buildRestorePreview: jest.fn(async () => ({
        terrariums: [],
        files: []
      })),
      readBackupManifest: jest.fn(async () => manifest)
    }).client.post('/api/backup/restore/apply').send({ archiveBase64: Buffer.from('stub').toString('base64') });

    expect(response.status).toBe(200);
    expect(response.body.terrariums_created).toEqual([]);
    expect(response.body.terrariums_updated).toEqual([]);
    expect(loadRegistry().terrariums.find(item => item.id === 'primary').name).toBe('Primary Habitat');
  });

  test('passes previewed baseline JSON snapshots to synchronous restore writes', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'primary', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/primary/enclosure_baseline.json', buffer: Buffer.from('{"generation":2}') }]
    });
    const { client } = mountedBackup({ crypto: require('crypto') });
    const body = { archiveBase64: archive.buffer.toString('base64'), mode: 'overwrite' };
    const preview = await client.post('/api/backup/restore/dry-run').send(body);
    const response = await client.post('/api/backup/restore/apply').send({ ...body, care_preimage_token: preview.body.care_preimage_token });
    expect(response.status).toBe(200);
    expect(fs.readFileSync(path.join(notesDir, 'primary', 'enclosure_baseline.json'), 'utf8')).toBe('{"generation":2}');
  });

  test.each([
    {
      label: 'additive duplicate prefix',
      mode: 'additive',
      registry: defaultRegistry,
      incoming: {
        id: 'restored-duplicate',
        name: 'Restored Duplicate',
        role: 'animal',
        has_camera: true,
        camera_prefix: 'PRIMARY'
      },
      target: 'restored-duplicate',
      expectedOwners: ['primary', 'restored-duplicate']
    },
    {
      label: 'overwrite duplicate prefix',
      mode: 'overwrite',
      registry: {
        default_terrarium: 'primary',
        terrariums: [
          defaultRegistry.terrariums[0],
          {
            id: 'secondary',
            name: 'Secondary',
            role: 'animal',
            has_camera: true,
            camera_prefix: 'secondary'
          }
        ]
      },
      incoming: {
        id: 'secondary',
        name: 'Secondary',
        role: 'animal',
        has_camera: true,
        camera_prefix: 'primary'
      },
      target: 'secondary',
      expectedOwners: ['primary', 'secondary']
    },
    {
      label: 'overwrite prefix-less ambiguity',
      mode: 'overwrite',
      registry: {
        default_terrarium: 'primary',
        terrariums: [
          defaultRegistry.terrariums[0],
          {
            id: 'secondary',
            name: 'Secondary',
            role: 'animal',
            has_camera: true,
            camera_prefix: 'secondary'
          }
        ]
      },
      incoming: {
        id: 'secondary',
        name: 'Secondary',
        role: 'animal',
        has_camera: true,
        camera_prefix: ''
      },
      target: 'secondary',
      expectedOwners: ['secondary']
    }
  ])('rejects $label before any restore write', async ({
    mode,
    registry,
    incoming,
    target,
    expectedOwners
  }) => {
    writeRegistry(registry);
    const targetFile = path.join(notesDir, target, 'restored.json');
    const archive = await archiveFor({
      terrariums: [incoming],
      files: [{
        path: `notes/${target}/restored.json`,
        buffer: Buffer.from('{"restored":true}', 'utf8')
      }]
    });
    const atomicWrite = jest.fn(writeFileAtomic);
    const registryWrite = jest.fn(saveRegistry);
    const response = await mountedBackup({
      writeFileAtomic: atomicWrite,
      saveRegistry: registryWrite
    }).client.post('/api/backup/restore/apply').send({
      archiveBase64: archive.buffer.toString('base64'),
      mode
    });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'CAMERA_PREFIX_REQUIRED',
      camera_status: {
        status: 'configuration_error',
        ambiguousOwnerIds: expectedOwners
      }
    });
    expect(atomicWrite).not.toHaveBeenCalled();
    expect(registryWrite).not.toHaveBeenCalled();
    expect(fs.existsSync(targetFile)).toBe(false);
    expect(loadRegistry()).toEqual(registry);
  });

  test('handles restore conflicts, overwrite updates, role conflicts, symlink protection, and apply failures', async () => {
    const conflictArchive = await archiveFor({
      terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true }],
      files: [{ path: 'notes/primary/config.json', buffer: Buffer.from('{"overwrite":true}', 'utf8') }]
    });
    const additiveConflict = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: conflictArchive.buffer.toString('base64') });
    expect(additiveConflict.status).toBe(409);
    expect(additiveConflict.body).toMatchObject({
      code: 'RESTORE_CONFLICT',
      terrarium_conflicts: ['primary'],
      file_conflicts: ['notes/primary/config.json']
    });

    const overwrite = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: conflictArchive.buffer.toString('base64'), mode: 'overwrite', legacyPathRewrites: [] });
    expect(overwrite.status).toBe(200);
    expect(overwrite.body.terrariums_updated).toEqual(['primary']);
    expect(JSON.parse(fs.readFileSync(path.join(notesDir, 'primary', 'config.json'), 'utf8'))).toEqual({ overwrite: true });

    writeRegistry({
      default_terrarium: 'primary',
      terrariums: [{ id: 'primary', name: 'Primary Habitat', has_camera: true, has_sensors: true }]
    });
    const missingRoleArchive = await archiveFor({
      terrariums: [{ id: 'primary', name: 'Primary Missing Role', has_camera: true, has_sensors: true }],
      files: [{ path: 'notes/primary/config.json', buffer: Buffer.from('{"roleDefault":true}', 'utf8') }]
    });
    const missingRole = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: missingRoleArchive.buffer.toString('base64'), mode: 'overwrite' });
    expect(missingRole.status).toBe(200);
    expect(loadRegistry().terrariums.find(item => item.id === 'primary')).toMatchObject({ name: 'Primary Missing Role' });

    const badMode = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: conflictArchive.buffer.toString('base64'), mode: 'replace' });
    expect(badMode.status).toBe(400);
    expect(badMode.body.code).toBe('UNSUPPORTED_RESTORE_MODE');

    const roleConflictArchive = await archiveFor({
      terrariums: [{ id: 'primary', name: 'Primary Reference', role: 'reference', has_camera: false, has_sensors: true }],
      files: []
    });
    const roleConflict = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: roleConflictArchive.buffer.toString('base64'), mode: 'overwrite' });
    expect(roleConflict.status).toBe(409);
    expect(roleConflict.body.code).toBe('RESTORE_ROLE_CONFLICT');

    const outside = path.join(testDir, 'outside-symlink-target');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(notesDir, 'linkdir'));
    const symlinkArchive = await archiveFor({
      terrariums: [{ id: 'linkdir', name: 'Link Dir', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/linkdir/config.json', buffer: Buffer.from('{"unsafe":true}', 'utf8') }]
    });
    const symlink = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: symlinkArchive.buffer.toString('base64') });
    expect(symlink.status).toBe(400);
    expect(symlink.body.code).toBe('DESTINATION_SYMLINK');
    expect(fs.existsSync(path.join(outside, 'config.json'))).toBe(false);

    const failureArchive = await archiveFor({
      terrariums: [{ id: 'failure', name: 'Failure', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/failure/config.json', buffer: Buffer.from('{"path":"/legacy/failure.json"}', 'utf8') }]
    });
    const logger = { error: jest.fn() };
    const failure = await mountedBackup({ logger }).client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: failureArchive.buffer.toString('base64'), legacyPathRewrites: '{not-json' });
    expect(failure.status).toBe(500);
    expect(failure.body.code).toBe('RESTORE_APPLY_FAILED');
    expect(fs.existsSync(path.join(notesDir, 'failure', 'config.json'))).toBe(false);
    expect(logger.error).toHaveBeenCalledWith('[backup/restore/apply] Failed to apply restore:', expect.any(String));
  });

  test('falls back to manifest registry metadata when archived terrariums.json cannot be read', async () => {
    const registryPayload = Buffer.from(JSON.stringify({
      default_terrarium: 'fallback',
      terrariums: [{ id: 'fallback', name: 'Full Metadata', role: 'animal' }]
    }), 'utf8');
    const archive = await archiveFor({
      terrariums: [{ id: 'fallback', name: 'Manifest Metadata', role: 'animal', has_camera: false, has_sensors: false }],
      files: [
        { path: 'notes/terrariums.json', buffer: registryPayload },
        { path: 'notes/fallback/config.json', buffer: Buffer.from('{"ok":true}', 'utf8') }
      ]
    });
    const logger = { error: jest.fn() };
    const readEntry = jest.fn(async (buffer, entryPath) => {
      if (entryPath === 'notes/terrariums.json') throw new Error('registry unavailable');
      return readZipEntryBuffer(buffer, entryPath);
    });

    const response = await mountedBackup({ readZipEntryBuffer: readEntry, logger }).client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: archive.buffer.toString('base64') });

    expect(response.status).toBe(200);
    expect(loadRegistry().terrariums.find(item => item.id === 'fallback').name).toBe('Manifest Metadata');
    expect(logger.error).toHaveBeenCalledWith('[backup/restore/apply] Failed to read archived terrariums.json metadata:', 'registry unavailable');

    const noMatchRegistry = Buffer.from(JSON.stringify({
      default_terrarium: 'not-in-manifest',
      terrariums: [{ id: 'not-in-manifest', name: 'Not In Manifest', role: 'animal' }]
    }), 'utf8');
    const noMatchArchive = await archiveFor({
      terrariums: [{ id: 'manifest-only', name: 'Manifest Only', role: 'animal', has_camera: false, has_sensors: false }],
      files: [
        { path: 'notes/terrariums.json', buffer: noMatchRegistry },
        { path: 'notes/manifest-only/config.json', buffer: Buffer.from('{"ok":true}', 'utf8') }
      ]
    });
    const noMatch = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: noMatchArchive.buffer.toString('base64') });
    expect(noMatch.status).toBe(200);
    expect(loadRegistry().terrariums.find(item => item.id === 'manifest-only').name).toBe('Manifest Only');

    const manifestDefaultRegistry = Buffer.from(JSON.stringify({
      default_terrarium: 'not-in-manifest',
      terrariums: [{
        id: 'manifest-default',
        name: 'Manifest Default Full',
        role: 'animal',
        has_camera: false
      }]
    }), 'utf8');
    const manifestDefaultArchive = await archiveFor({
      terrariums: [{ id: 'manifest-default', name: 'Manifest Default', role: 'animal', has_camera: false, has_sensors: false }],
      defaultTerrarium: 'manifest-default',
      files: [
        { path: 'notes/terrariums.json', buffer: manifestDefaultRegistry },
        { path: 'notes/manifest-default/config.json', buffer: Buffer.from('{"ok":true}', 'utf8') }
      ]
    });
    const manifestDefault = await mountedBackup().client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: manifestDefaultArchive.buffer.toString('base64') });
    expect(manifestDefault.status).toBe(200);
    expect(loadRegistry().terrariums.find(item => item.id === 'manifest-default').name).toBe('Manifest Default Full');
  });

  test('maps restore apply preview and archive validation failures to client errors', async () => {
    const previewError = new RestorePreviewError('preview rejected', 'PREVIEW_REJECTED');
    const preview = await mountedBackup({
      buildRestorePreview: jest.fn(async () => { throw previewError; })
    }).client.post('/api/backup/restore/apply').send({ archiveBase64: Buffer.from('zip').toString('base64') });
    expect(preview.status).toBe(400);
    expect(preview.body.code).toBe('PREVIEW_REJECTED');

    const noCode = await mountedBackup({
      buildRestorePreview: jest.fn(async () => { throw new RestorePreviewError('preview rejected without code'); })
    }).client.post('/api/backup/restore/apply').send({ archiveBase64: Buffer.from('zip').toString('base64') });
    expect(noCode.status).toBe(400);
    expect(noCode.body.code).toBe('RESTORE_APPLY_FAILED');

    const archiveError = new Error('unsafe destination');
    archiveError.name = 'ArchiveValidationError';
    archiveError.code = 'ZIP_SLIP';
    const archive = await mountedBackup({
      buildRestorePreview: jest.fn(async () => { throw archiveError; })
    }).client.post('/api/backup/restore/apply').send({ archiveBase64: Buffer.from('zip').toString('base64') });
    expect(archive.status).toBe(400);
    expect(archive.body.code).toBe('ZIP_SLIP');
  });

  test('sync apply fails closed (409, partial) when an observation log appears between preview and the lock (issue #238)', async () => {
    const obsRel = 'notes/freshterr/observations/2026-07-09-observations.jsonl';
    const obsDisk = path.join(notesDir, 'freshterr', 'observations', '2026-07-09-observations.jsonl');
    const archive = await archiveFor({
      terrariums: [{ id: 'freshterr', name: 'Fresh', role: 'animal', has_camera: false, has_sensors: false }],
      files: [
        { path: 'notes/freshterr/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') },
        { path: obsRel, buffer: Buffer.from('{"image":"a.jpg","restored":true}\n', 'utf8') }
      ]
    });
    // The config.json write stands in for apply-time elapsing: a live writer creates the observation
    // log (absent when previewed) before the restore reaches its lock turn for that file.
    let injected = false;
    const { client } = mountedBackup({
      writeFileAtomic: (target, content) => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
        if (String(target).endsWith('config.json') && !injected) {
          injected = true;
          fs.mkdirSync(path.dirname(obsDisk), { recursive: true });
          fs.writeFileSync(obsDisk, '{"image":"camera-frame.jpg"}\n');
        }
      }
    });

    const applied = await client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64') });

    expect(applied.status).toBe(409);
    expect(applied.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [obsRel], partial_apply: true });
    // The concurrently-created log is preserved and the registry was not saved past the conflict.
    expect(fs.readFileSync(obsDisk, 'utf8')).toBe('{"image":"camera-frame.jpg"}\n');
  });
});

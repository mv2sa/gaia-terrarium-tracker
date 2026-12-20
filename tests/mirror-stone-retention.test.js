'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createArchiveCoverage, manifestMembership } = require('../lib/backup-archive-coverage');
const { acquireFdFlock } = require('../lib/backup-retention-fences');
const { BACKUP_WIRE_FORMAT } = require('../lib/backup-manifest-v2');
const { createBackupExportArtifacts } = require('../lib/backup-export-artifacts');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { exportJobFilePaths } = require('../lib/backup-export-jobs');
const { inspectArchiveDestinationReadOnly, inspectArchiveDestinationReadOnlyAsync } = require('../lib/backup-retention-inventory');
const { publishScheduledAppArchive } = require('../lib/backup-schedule-publication');
const { prepareService, waitForAttempt, removeFixtureRoot, deliveryPath } = require('./helpers/backup-destinations-backend-fixture');
const { createPrivateFixtureRoot, removeOwnedFixture } = require('./helpers/backup-destination-fixtures');
const { evaluateRetentionPreview } = require('../lib/backup-retention-preview');
const { createBackupRetentionService } = require('../lib/services/backup-retention');

const category = 'application_archives';
const point = (point_id, timestamp_ms, terrarium_ids) => ({ category, point_id, terrarium_ids, timestamp_ms,
  timestamp_iso: new Date(timestamp_ms).toISOString(), measured_bytes: 100 });
function preview(protectedIds, pin = false) {
  return evaluateRetentionPreview({ request: { categories: [category], policy: { keep_last: 1 },
    pinned_point_ids: pin ? ['mixed'] : [] }, scopes: [{ category, scope_id: 'local', status: 'ok',
    points: [point('mixed', 100, ['east', 'west']), point('latest', 200, protectedIds)] }] });
}

test('per-destination coverage reflects actual survivors and changes the review digest', () => {
  const reduced = preview(['west']);
  expect(reduced.scopes[0].coverage).toEqual({ losing_terrarium_ids: ['east'], losing_reference_ids: [],
    membership_digest: expect.stringMatching(/^[a-f0-9]{64}$/), incomplete: false });
  const retained = preview(['east', 'west']);
  expect(retained.scopes[0].coverage).toMatchObject({ losing_terrarium_ids: [], losing_reference_ids: [], incomplete: false });
  expect(retained.preview_digest).not.toBe(preview(['east', 'south', 'west']).preview_digest);
  expect(reduced.preview_digest).not.toEqual(retained.preview_digest);
  const pinned = preview(['west'], true);
  expect(pinned.scopes[0].candidates).toEqual([]);
  expect(pinned.scopes[0].coverage).toBeUndefined();
  expect(pinned.scopes[0].protected_points[1].protection_reasons).toContain('pinned');
});

test('incomplete receipts disclose uncertainty without leaking invalid scope data', () => {
  expect(preview().scopes[0].coverage.incomplete).toBe(true);
  const result = preview(['west', '/private']);
  expect(result.scopes[0].coverage).toMatchObject({ losing_terrarium_ids: ['east', 'west'], incomplete: true });
  expect(JSON.stringify(result)).not.toContain('/private');
});

test('a retained copy elsewhere or a partial list on a protected point cannot suppress a local loss', () => {
  const scope = (id, protectedIds) => ({ category, scope_id: `dest:${id}`, status: 'ok', points: [
    point(`${id}-old`, 100, ['-east', '_west']), point(`${id}-new`, 200, protectedIds)
  ] });
  const result = evaluateRetentionPreview({ request: { categories: [category], policy: { keep_last: 1 } },
    scopes: [scope('first', ['-east', 'invalid/id']), scope('second', ['-east', '_west'])] });
  expect(result.scopes[0].coverage).toMatchObject({ losing_terrarium_ids: ['-east', '_west'], incomplete: true });
  expect(result.scopes[1].coverage).toMatchObject({ losing_terrarium_ids: [], incomplete: false });
});

const ids = ['east', 'room', 'west'];
const manifest = {
  format: BACKUP_WIRE_FORMAT, version: 2, archive_scope: 'selective',
  categories: [{ id: 'core', status: 'included' }], selection: { terrariums: ids, categories: ['core'] },
  terrariums: ids.map(id => ({ id, name: id, role: id === 'room' ? 'reference' : 'animal', has_camera: false, has_sensors: false }))
};
const membership = { terrarium_ids: ['east', 'west'], reference_ids: ['room'] };

test('only accepts a complete, bounded producer selection matching the final manifest and roles', () => {
  expect(manifestMembership(manifest, manifest.selection)).toEqual(membership);
  for (const invalid of [null, {}, { ...manifest, version: 1 }, { ...manifest, archive_scope: 'full' },
    { ...manifest, selection: { terrariums: [] } }, { ...manifest, selection: { terrariums: ['-east', '-east'] } },
    { ...manifest, selection: { terrariums: ['bad/id'] } }, { ...manifest, selection: { terrariums: new Array(1025).fill('east') } },
    { ...manifest, terrariums: [] }, { ...manifest, categories: [] }, { ...manifest, categories: undefined },
    { ...manifest, terrariums: [null, ...manifest.terrariums.slice(1)] }]) {
    expect(manifestMembership(invalid, manifest.selection)).toBeNull();
  }
  expect(manifestMembership(manifest, { terrariums: ['another', '_west', 'room'] })).toBeNull();
  expect(manifestMembership(manifest, null)).toBeNull();
});

test('real plain delivery and scheduled publication leave receipts unchanged and name losses in each fresh inventory', async () => {
  let artifacts;
  const fixture = prepareService('coverage', Buffer.from('unused'), { artifactProvider: { acquire: input => artifacts.acquire(input) } });
  const { stagingDir, notes, destination, journal, configured, service, req } = fixture;
  const cache = () => createArchiveCoverage({ fs, path, stagingDir });
  const jobs = new Map();
  const roster = [{ id: 'ambient', name: 'Room Reference', has_camera: false, has_sensors: true }, ...manifest.terrariums];
  const generate = async (jobId, selected) => {
    const registry = { default_terrarium: selected.at(-1), terrariums: roster.filter(t => selected.includes(t.id)) };
    fs.writeFileSync(path.join(notes, 'terrariums.json'), JSON.stringify(registry), { mode: 0o600 });
    for (const id of selected) {
      fs.mkdirSync(path.join(notes, id), { mode: 0o700, recursive: true });
      fs.writeFileSync(path.join(notes, id, 'config.json'), '{}', { mode: 0o600 });
    }
    const files = exportJobFilePaths(stagingDir, jobId);
    return createBackupArchiveToFile({ notesDir: notes, registry, generatedAt: '2026-11-13T12:00:00.000Z',
      selectionPlan: { terrariums: selected, categories: ['core'] }, tmpPath: files.tmpPath,
      destPath: files.readyPath, scratchDir: files.scratchDir });
  };
  try {
    artifacts = createBackupExportArtifacts({ env: { BACKUP_EXPORT_STAGING_DIR: stagingDir }, notesDir: notes,
      backupExportJobs: jobs, destinationJournal: journal, archiveCoverage: cache() });
    artifacts.initialize();
    const id = crypto.randomUUID();
    // Older registries omit the role on the reserved Room Reference. Its
    // existing archive representation must not dictate its coverage class.
    const first = await generate(id, ['ambient', ...ids]);
    expect(first.manifest.terrariums.find(row => row.id === 'ambient').role).toBe('animal');
    const job = { id, status: 'ready', phase: 'ready', archiveScope: 'selective', selection: first.manifest.selection,
      bytes: { archive: first.size }, sha256: first.sha256, path: first.path };
    jobs.set(id, job);
    expect(artifacts.registerSettled(job, first)).toMatchObject({ kind: 'plain' });
    const accepted = await service.create(req, fixture.request({ source_job_id: id, sha256: first.sha256, bytes: first.size }));
    const complete = await waitForAttempt(service, req, accepted.attempt_id);
    expect(complete.status).toBe('verified');
    const manualPath = deliveryPath(destination, accepted.attempt_id, 'receipt.json');
    const manualReceipt = fs.readFileSync(manualPath);
    expect(cache().snapshot()(manualReceipt)).toEqual({ terrarium_ids: ['east', 'west'], reference_ids: ['ambient', 'room'] });

    const second = await generate(crypto.randomUUID(), ['west']);
    const dest = configured.snapshot.destinations[0];
    const publication = await publishScheduledAppArchive({ destination: dest, configRevision: configured.snapshot.revision,
      sourcePath: second.path, sourceSha256: second.sha256, sourceBytes: second.size,
      cycleId: crypto.randomUUID(), attemptId: crypto.randomUUID(), scheduleDay: '2027-02-01', categories: ['core'],
      generatedAt: '2027-02-01T00:00:00.000Z', nowFn: () => Date.parse('2027-02-01T00:00:10.000Z'),
      recordCoverage: receipt => cache().record(receipt, manifestMembership(second.manifest, second.manifest.selection)) });
    const scheduledReceipt = fs.readFileSync(path.join(destination, publication.receiptLeaf));
    expect(JSON.stringify([JSON.parse(manualReceipt), JSON.parse(scheduledReceipt), complete])).not.toContain('west');
    const options = { destination: dest, archiveCoverage: cache(), allowReadOnlyRoot: true };
    const request = { categories: [category], policy: { keep_last: 1 } };
    const review = (scope, pins = []) => evaluateRetentionPreview({ request: { ...request, pinned_point_ids: pins }, scopes: [scope] });
    const initial = inspectArchiveDestinationReadOnly(options);
    expect(initial.status).toBe('ok');
    const result = review(initial);
    expect(result.scopes[0].coverage).toMatchObject({ losing_terrarium_ids: ['east'], losing_reference_ids: ['ambient', 'room'], incomplete: false });
    const retention = createBackupRetentionService({ destinationConfig: configured.config, archiveCoverage: cache(),
      getOwner: input => input.actor, isOwnerLive: actor => actor === req.actor,
      inspectActiveRestoreAnchorsFn: () => ({}), inspectScheduleAndDeliveryAnchorsFn: () => ({}) });
    const direct = retention.previewDirect(request);
    expect(direct.scopes[0].coverage).toEqual(result.scopes[0].coverage);
    expect((await retention.preview(req, request)).preview_digest).toBe(direct.preview_digest);
    expect(JSON.stringify(result)).not.toContain('west');
    expect(review(initial, [accepted.attempt_id]).scopes[0].candidates).toEqual([]);
    const fresh = await inspectArchiveDestinationReadOnlyAsync({ ...options, includeInternalStats: true });
    expect(review(fresh).preview_digest).toBe(result.preview_digest);
    const uncatalogued = review(await inspectArchiveDestinationReadOnlyAsync({ ...options, archiveCoverage: undefined, includeInternalStats: true }));
    expect(uncatalogued.preview_digest).not.toBe(result.preview_digest);
    expect(uncatalogued.scopes[0].coverage).toMatchObject({ losing_terrarium_ids: [], incomplete: true });
    expect(uncatalogued.scopes[0].candidates).toEqual(result.scopes[0].candidates);
    expect(uncatalogued.scopes[0].protected_points).toEqual(result.scopes[0].protected_points);
    fs.appendFileSync(manualPath, ' ');
    const changed = review(await inspectArchiveDestinationReadOnlyAsync(options));
    const refreshed = await retention.preview(req, request);
    expect(refreshed.preview_digest).not.toBe(direct.preview_digest);
    expect(refreshed.scopes[0].coverage).toEqual(changed.scopes[0].coverage);
    expect(retention.previewDirect(request).preview_digest).toBe(refreshed.preview_digest);
    expect(changed.preview_digest).not.toBe(result.preview_digest);
    expect(changed.scopes[0].coverage).toMatchObject({ losing_terrarium_ids: [], incomplete: true });
    expect(changed.scopes[0].candidates.map(point => point.point_id)).toEqual([accepted.attempt_id]);
  } finally {
    await service.close();
    fixture.sourceProvider.close();
    removeFixtureRoot(fixture.root);
  }
});

test('the record count bound evicts only the oldest receipt and keeps prior snapshots stable', () => {
  const stagingDir = createPrivateFixtureRoot('coverage-count');
  try {
    const index = createArchiveCoverage({ fs, path, stagingDir });
    const receipt = i => Buffer.from(`receipt-${i}`);
    const records = Array.from({ length: 1024 }, (_, i) => [crypto.createHash('sha256').update(receipt(i)).digest('hex'), membership]);
    const checksum = crypto.createHash('sha256').update(JSON.stringify(records)).digest('hex');
    const file = path.join(stagingDir, '.backup-archive-coverage-v1.json');
    fs.writeFileSync(file, JSON.stringify({ records, checksum }), { mode: 0o600 });
    const before = index.snapshot();
    index.record(receipt(1024), membership);
    const after = index.snapshot();
    expect(before(receipt(0))).toEqual(membership);
    expect(before(receipt(1024))).toBeUndefined();
    expect(after(receipt(0))).toBeUndefined();
    expect(after(receipt(1))).toEqual(membership);
    expect(after(receipt(1024))).toEqual(membership);
    expect(JSON.parse(fs.readFileSync(file)).records).toHaveLength(1024);
  } finally { removeOwnedFixture(stagingDir, { allConsumersClosed: true }); }
});

test('an unavailable staging root cannot create or imply coverage', () => {
  const parent = createPrivateFixtureRoot('coverage-unavailable');
  try {
    const stagingDir = path.join(parent, 'missing');
    const index = createArchiveCoverage({ fs, path, stagingDir });
    expect(index.snapshot()).toBeNull();
    index.record(Buffer.from('unavailable'), membership);
    expect(fs.existsSync(stagingDir)).toBe(false);
  } finally { removeOwnedFixture(parent, { allConsumersClosed: true }); }
});

test('compaction bounds the advisory index and an evicted receipt becomes unknown', () => {
  const stagingDir = createPrivateFixtureRoot('coverage-bounds');
  try {
    const index = createArchiveCoverage({ fs, path, stagingDir });
    const large = { terrarium_ids: Array.from({ length: 1024 }, (_, i) => `id${i + 1000}`.padEnd(128, 'x')), reference_ids: [] };
    index.record(Buffer.from('first'), large);
    index.record(Buffer.from('second'), large);
    const snapshot = index.snapshot();
    expect(snapshot(Buffer.from('second'))).toEqual(large);
    expect(snapshot(Buffer.from('first'))).toBeUndefined();
    const [leaf] = fs.readdirSync(stagingDir);
    expect(fs.statSync(path.join(stagingDir, leaf)).size).toBeLessThanOrEqual(256 * 1024);
  } finally { removeOwnedFixture(stagingDir, { allConsumersClosed: true }); }
});

test('only the lock owner can replace interrupted coverage; damaged hints never transfer to a fresh index', () => {
  const stagingDir = createPrivateFixtureRoot('coverage-index');
  try {
    const logger = { warn: jest.fn() };
    const index = createArchiveCoverage({ fs, path, stagingDir, logger });
    const receipt = Buffer.from('synthetic-receipt');
    expect(index.snapshot()).toBeNull();
    index.record(receipt, null);
    index.record(receipt, { terrarium_ids: ['same'], reference_ids: ['same'] });
    expect(fs.readdirSync(stagingDir)).toEqual([]);
    index.record(receipt, membership);
    const [leaf] = fs.readdirSync(stagingDir);
    const file = path.join(stagingDir, leaf);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    index.record(receipt, { terrarium_ids: ['changed'], reference_ids: [] });
    expect(index.snapshot()(receipt)).toEqual(membership);
    const second = Buffer.from('another-receipt');
    fs.writeFileSync(`${file}.tmp`, 'other writer', { mode: 0o600 });
    const fd = fs.openSync(stagingDir, 'r');
    try {
      acquireFdFlock({ fd });
      index.record(second, membership);
      index.record(second, membership);
      expect(index.snapshot()(second)).toBeUndefined();
      expect(fs.readFileSync(`${file}.tmp`, 'utf8')).toBe('other writer');
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/writer busy/i));
    } finally { fs.closeSync(fd); }
    index.record(second, membership);
    expect(index.snapshot()(second)).toEqual(membership);
    expect(index.snapshot()(receipt)).toEqual(membership);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    const saved = JSON.parse(fs.readFileSync(file));
    for (const malformed of ['{', 'null', '{}', '{"records":[null]}', JSON.stringify({ records: [['bogus', membership]] }),
      JSON.stringify({ ...saved, checksum: 'incorrect' })]) {
      fs.writeFileSync(file, malformed);
      expect(index.snapshot()?.(receipt)).toBeUndefined();
      index.record(second, membership);
      expect(index.snapshot()(receipt)).toBeUndefined();
      expect(index.snapshot()(second)).toEqual(membership);
    }
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/interrupted/i));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/damaged/i));
    fs.chmodSync(file, 0o644);
    const previous = fs.readFileSync(file);
    index.record(receipt, membership);
    expect(index.snapshot()).toBeNull();
    expect(fs.readFileSync(file)).toEqual(previous);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/unavailable/i));
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/another-receipt|coverage-index|synthetic-receipt|east/);
  } finally { removeOwnedFixture(stagingDir, { allConsumersClosed: true }); }
});

test('unsafe temporary entries and unavailable diagnostics cannot affect verified deliveries', () => {
  const stagingDir = createPrivateFixtureRoot('coverage-temp');
  try {
    const index = createArchiveCoverage({ fs, path, stagingDir, logger: { warn() { throw new Error('offline'); } } });
    const unrelated = path.join(stagingDir, 'unrelated');
    const temp = path.join(stagingDir, '.backup-archive-coverage-v1.json.tmp');
    fs.writeFileSync(unrelated, 'untouched', { mode: 0o600 });
    fs.symlinkSync(unrelated, temp);
    index.record(Buffer.from('first'), membership);
    expect(fs.readlinkSync(temp)).toBe(unrelated);
    expect(fs.readFileSync(unrelated, 'utf8')).toBe('untouched');
    expect(index.snapshot()).toBeNull();
  } finally { removeOwnedFixture(stagingDir, { allConsumersClosed: true }); }
});

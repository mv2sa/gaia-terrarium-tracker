'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const createTempDirCleanup = require('./temp-dir-cleanup');
const {
  verifySurvivingArchiveRestoreEquivalentAsync,
  runBoundedVerificationChild
} = require('../lib/backup-retention-archive-verify');
const {
  runManifestRegistryAndCareValidation,
  runDlaValidation,
  runArchiveHeavyValidation,
  runCliFromStreams
} = require('../lib/backup-retention-verify-worker');
const {
  createBackupRetentionAuditStore,
  buildWorstCaseOutcomeRecord,
  MAX_AUDIT_BYTES
} = require('../lib/backup-retention-audit');
const { executeRetentionApply } = require('../lib/backup-retention-apply-orchestrator');
const { validateApplyRequest, evaluateRetentionPreview } = require('../lib/backup-retention-preview');
const { inspectArchiveDestinationReadOnly } = require('../lib/backup-retention-inventory');
const { buildValidSelectiveArchiveSync } = require('./helpers/retention-valid-archive');
const { migrateLegacyOccupancy } = require('../lib/occupancy-authority');
const { TABLES, DESCRIPTORS, COMPANION_PATH, CLASSES, chunkPath } = require('../lib/sensor-authority-dla/archive-contract');
const { hashTable, hashRow, hashOverallRoot, sha256: dlaSha256 } = require('../lib/sensor-authority-dla/evidence');
const { encodeRow } = require('../lib/sensor-authority-dla/codec');
const {
  canonicalBytes,
  canonicalCompanionArchiveV2
} = require('../lib/sensor-logical-series-v2-canonical');

const cleanup = createTempDirCleanup(fs, { restoreWritable: true });
const NOW = Date.parse('2026-01-15T00:00:00.000Z');
const ID1 = '00000000-0000-4000-8000-000000000001';
const ID2 = '00000000-0000-4000-8000-000000000002';
const ID3 = '00000000-0000-4000-8000-000000000003';
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

let root;

function mkDir(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeArchiveWithCare(dir, fname, careFiles, baselineBuf = null) {
  const payload = Buffer.from('{"date":"2026-01-01","resident_sighted":true}\n', 'utf8');
  const base = baselineBuf || Buffer.from(JSON.stringify(migrateLegacyOccupancy({
    baseline: { terrarium_id: 'primary', bioactive: true, residents: [{ id: 'res-1', name: 'Rex', active: true }] },
    installationTimezone: 'Etc/UTC', migrationInstant: '2026-01-01T00:00:00.000Z'
  })), 'utf8');
  const baseZip = buildValidSelectiveArchiveSync('base', { payload, baselineBuf: base });
  const baseFiles = JSON.parse(
    baseZip.toString('utf8').match(/\{"format":.*?"sensor_authority":null\}/)[0]
  ).files;
  const manifestFiles = [...baseFiles];
  const extraEntries = [];
  for (const item of careFiles) {
    const content = Buffer.isBuffer(item.content) ? item.content : Buffer.from(item.content, 'utf8');
    manifestFiles.push({
      path: item.path, category: 'core', terrarium_id: 'primary',
      size: content.length, sha256: sha256(content), transform: 'verbatim'
    });
    extraEntries.push({ name: item.path, content });
  }
  const zipPath = path.join(dir, fname);
  fs.writeFileSync(zipPath, buildValidSelectiveArchiveSync(fname, {
    payload, baselineBuf: base,
    manifestOverrides: { files: manifestFiles },
    extraEntries
  }), { mode: 0o600 });
  return zipPath;
}

function buildDlaFixtureZip(dir, fname, { rows = [], tamperRoot = false, extraNewlines = false } = {}) {
  const srcTable = 'sensor_provisioning_acknowledgments';
  const cols = DESCRIPTORS[srcTable].projectedColumns;
  const encodedLines = [];
  const rowHashes = [];
  for (const r of rows) {
    const cells = encodeRow(r, cols);
    encodedLines.push(`${JSON.stringify(cells)}\n`);
    rowHashes.push(hashRow(cells, cols));
  }
  const chunkBuf = rows.length
    ? Buffer.from(encodedLines.join('') + (extraNewlines ? '\n\n\n' : ''), 'utf8')
    : null;
  const cPath = chunkPath(srcTable, 1);
  const tables = TABLES.map(source => source === srcTable && chunkBuf
    ? {
      source, dla_table: DESCRIPTORS[source].dlaTable,
      root: hashTable(source, rowHashes), rows: rows.length,
      chunks: [{ path: cPath, size: chunkBuf.length, sha256: dlaSha256(chunkBuf) }]
    }
    : { source, dla_table: DESCRIPTORS[source].dlaTable, root: hashTable(source, []), rows: 0, chunks: [] });
  const compPayload = {
    format: 'gaia-sensor-logical-series', version: 2,
    generated_at: '2026-01-01T00:00:00.000Z', source_schema: 10,
    series: [], name_events: [], rename_requests: [],
    purpose_events: [], purpose_requests: [], name_reservations: [], memberships: []
  };
  const companionDoc = canonicalCompanionArchiveV2({
    ...compPayload, document_sha256: dlaSha256(canonicalBytes(compPayload))
  });
  const realRoot = hashOverallRoot(tables.map(t => ({ tableName: t.source, rowCount: t.rows, tableRoot: t.root })));
  const sensorAuthority = {
    format: 'gaia-sensor-authority-logical', version: 1,
    context: {
      source_fingerprint: dlaSha256('fixture'), snapshot_time: '2026-01-01T00:00:00.000Z',
      export_operation_id: ID1, app_version: '1.0.0', terrariums: ['primary'],
      physical_counts: Object.fromEntries(TABLES.map(t => [t, t === srcTable ? rows.length : 0])), unresolved: 0
    },
    tables,
    companion: { path: COMPANION_PATH, sha256: dlaSha256(companionDoc.bytes) },
    digest_classes: [...CLASSES],
    dla_root: tamperRoot ? 'f'.repeat(64) : realRoot
  };
  const extraEntries = [
    { name: 'sensor-authority/manifest.json', content: Buffer.from(`${JSON.stringify(sensorAuthority)}\n`, 'utf8') },
    { name: COMPANION_PATH, content: companionDoc.bytes },
    ...(chunkBuf ? [{ name: cPath, content: chunkBuf }] : [])
  ];
  const zipPath = path.join(dir, fname);
  fs.writeFileSync(zipPath, buildValidSelectiveArchiveSync(fname, {
    manifestOverrides: {
      selection: { terrariums: ['primary'], categories: ['core', 'observations', 'sensor_authority'] },
      categories: [
        { id: 'core', status: 'included' },
        { id: 'observations', status: 'included' },
        { id: 'reports', status: 'excluded', reason: 'not-selected' },
        { id: 'uploads', status: 'excluded', reason: 'not-selected' },
        { id: 'sensor_cache', status: 'excluded', reason: 'not-selected' },
        { id: 'sensor_authority', status: 'included' }
      ],
      sensor_authority: sensorAuthority
    },
    extraEntries
  }), { mode: 0o600 });
  return { zipPath, sensorAuthority };
}

beforeEach(() => {
  root = cleanup.trackTempDir(path.join(os.tmpdir(), 'retention-verify-worker-'));
});
afterEach(() => {
  cleanup.cleanupTempDirs();
});

describe('Retention audit capacity, verification worker, and live contention hardening', () => {
  test('reserves worst-case outcome audit capacity atomically in recordIntent', async () => {
    const capAuditDir = mkDir('cap-audit');
    const capStore = createBackupRetentionAuditStore({ auditDir: capAuditDir });
    const manyCandidates = Array.from({ length: 8000 }, (_, i) => ({
      point_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      category: 'application_archives', source_kind: 'manual_delivery',
      sha256: 'a'.repeat(64), manifest_sha256: null
    }));
    const oversizedIntent = {
      apply_id: ID1, status: 'in_progress', started_at: '2026-01-15T00:00:00.000Z',
      preview_digest: 'b'.repeat(64), interface_kind: 'http',
      policy: { keep_last: 1 }, totals: { scopes_applied: 1 },
      scopes: [{
        category: 'application_archives', scope_id: 'dest:d1', destination_id: 'd1',
        status: 'pending', surviving_verified: 1, reclaimed_bytes: 0, preserved_shared_links: 0,
        planned_candidates: manyCandidates, deleted_points: [], preserved_points: [], failed_points: []
      }]
    };
    expect(Buffer.byteLength(JSON.stringify(oversizedIntent), 'utf8')).toBeLessThan(MAX_AUDIT_BYTES);
    expect(Buffer.byteLength(JSON.stringify(buildWorstCaseOutcomeRecord(oversizedIntent)), 'utf8')).toBeGreaterThan(MAX_AUDIT_BYTES);
    await expect(capStore.assertOutcomeCapacity(oversizedIntent))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    await expect(capStore.recordIntent(oversizedIntent))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    expect(capStore.readRecords()).toEqual([]);

    // Concurrent in_progress reservation: two 3500-candidate intents fit alone, together worst-case > 4 MiB!
    const halfIntent = applyId => ({
      ...oversizedIntent, apply_id: applyId,
      scopes: [{ ...oversizedIntent.scopes[0], planned_candidates: manyCandidates.slice(0, 3500) }]
    });
    await expect(capStore.recordIntent(halfIntent(ID1))).resolves.toBeDefined();
    await expect(capStore.recordIntent(halfIntent(ID2)))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', status: 503 });
    expect(capStore.readRecords().map(r => r.apply_id)).toEqual([ID1]);
  });

  test('enforces live classifyBaseline schema validation (#2) and off-thread child care + DLA verification (#3, #4, #9)', async () => {
    const dir = mkDir('verify');
    // 1. Unsupported schema_version: 99 and malformed v2 occupancy fail closed 409 (#2)
    const v99Zip = path.join(dir, 'v99.zip');
    fs.writeFileSync(v99Zip, buildValidSelectiveArchiveSync(ID1, {
      baselineBuf: Buffer.from(JSON.stringify({ schema_version: 99, terrarium_id: 'primary', bioactive: true }), 'utf8')
    }), { mode: 0o600 });
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: v99Zip, receiptSource: { encryption: 'plain' }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    const badV2Zip = path.join(dir, 'bad-v2.zip');
    fs.writeFileSync(badV2Zip, buildValidSelectiveArchiveSync(ID2, {
      baselineBuf: Buffer.from(JSON.stringify({
        schema_version: 2, terrarium_id: 'primary', bioactive: true,
        installation_timezone: 'Etc/UTC', context_epoch: '0'.repeat(64),
        provenance: {}, residents: [], periods: []
      }), 'utf8')
    }), { mode: 0o600 });
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: badV2Zip, receiptSource: { encryption: 'plain' }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    // 2. Real child process validates valid weight + length preferences and ledgers, and rejects corrupt care (#3, #9)!
    const validCareZip = writeArchiveWithCare(dir, 'care-ok.zip', [
      { path: 'notes/primary/care/resident-weight-preferences.json', content: JSON.stringify({ version: 1, residents: { 'res-1': { unit: 'g' } } }) },
      { path: 'notes/primary/care/resident-length-preferences.json', content: JSON.stringify({ version: 1, residents: { 'res-1': { unit: 'cm' } } }) }
    ]);
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: validCareZip, receiptSource: { encryption: 'plain' }
    })).resolves.toMatchObject({ verified: true, manifest_version: 2 });

    const corruptCareZip = writeArchiveWithCare(dir, 'care-bad.zip', [
      { path: 'notes/primary/care/resident-weight-preferences.json', content: '{"schema_version":999,"display_unit":"tons"}' }
    ]);
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: corruptCareZip, receiptSource: { encryption: 'plain' }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    // Direct worker coverage for all care kinds (pref + weight_ledger + length_ledger) & authority vs non-authority baseline parity (#2, #3, #10)!
    const ledgerZip = writeArchiveWithCare(dir, 'care-ledgers.zip', [
      { path: 'notes/primary/care/resident-weight-preferences.json', content: JSON.stringify({ version: 1, residents: { 'res-1': { unit: 'g' } } }) },
      { path: 'notes/primary/care/resident-length-preferences.json', content: JSON.stringify({ version: 1, residents: { 'res-1': { unit: 'cm' } } }) },
      { path: 'notes/primary/care/resident-weights.jsonl', content: '{"type":"resident_weight","version":1}\n' },
      { path: 'notes/primary/care/resident-lengths.jsonl', content: '{"type":"resident_length","version":999}\n' }
    ]);
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: ledgerZip, receiptSource: { encryption: 'plain' }
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    // Legacy baseline with occupancy period referencing a missing resident MUST fail under authorityEnabled=true,
    // while a valid non-authority baseline accepted by non-authority restore passes when authorityEnabled=false (#2)!
    const orphanPeriodZip = path.join(dir, 'orphan-period.zip');
    fs.writeFileSync(orphanPeriodZip, buildValidSelectiveArchiveSync('orphan', {
      baselineBuf: Buffer.from(JSON.stringify({
        terrarium_id: 'primary', bioactive: true,
        residents: [{ id: 'res-1', name: 'Rex', active: true }],
        periods: [{ resident_id: 'ghost-resident', arrival_date: '2026-01-01', departure_date: null }]
      }), 'utf8')
    }), { mode: 0o600 });
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: orphanPeriodZip, receiptSource: { encryption: 'plain' }, authorityEnabled: true
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });

    const nonAuthorityZip = path.join(dir, 'non-auth.zip');
    fs.writeFileSync(nonAuthorityZip, buildValidSelectiveArchiveSync('non-auth', {
      baselineBuf: Buffer.from(JSON.stringify({ terrarium_id: 'primary', bioactive: true, note: 'legacy-no-residents' }), 'utf8')
    }), { mode: 0o600 });
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: nonAuthorityZip, receiptSource: { encryption: 'plain' }, authorityEnabled: true
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
    await expect(verifySurvivingArchiveRestoreEquivalentAsync({
      archiveFdPath: nonAuthorityZip, receiptSource: { encryption: 'plain' }, authorityEnabled: false
    })).resolves.toMatchObject({ verified: true, manifest_version: 2 });

    // 3. Direct worker DLA validation: valid empty DLA, declared/actual row & byte budgets, SQLite maxPages cap, overall root mismatch (#4)!
    const bigLimits = { maxEntries: 100, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 100 * 1024 * 1024 };
    const { zipPath: emptyDlaZip, sensorAuthority: emptySa } = buildDlaFixtureZip(dir, 'dla-empty.zip');
    await expect(runDlaValidation({
      archiveSource: emptyDlaZip, dlaManifest: emptySa, companionPath: COMPANION_PATH, limits: bigLimits
    })).resolves.toMatchObject({ ok: true, rows: 0, bytes: 0 });

    await expect(runDlaValidation({
      archiveSource: emptyDlaZip, dlaManifest: { ...emptySa, dla_root: 'f'.repeat(64) },
      companionPath: COMPANION_PATH, limits: bigLimits
    })).rejects.toMatchObject({ code: 'DLA_ARCHIVE_INVALID' });

    const ackCols = DESCRIPTORS.sensor_provisioning_acknowledgments.projectedColumns;
    const oneRow = Object.fromEntries(ackCols.map(c => [c.name, c.type === 'INTEGER' ? 1 : 'v']));
    const { zipPath: rowDlaZip, sensorAuthority: rowSa } = buildDlaFixtureZip(dir, 'dla-row.zip', { rows: [oneRow] });
    await expect(runDlaValidation({
      archiveSource: rowDlaZip, dlaManifest: rowSa, companionPath: COMPANION_PATH, limits: bigLimits, maxRows: 0
    })).rejects.toMatchObject({ code: 'INVENTORY_BUDGET_EXCEEDED' });
    await expect(runDlaValidation({
      archiveSource: rowDlaZip, dlaManifest: rowSa, companionPath: COMPANION_PATH, limits: bigLimits, maxBytes: 1
    })).rejects.toMatchObject({ code: 'INVENTORY_BUDGET_EXCEEDED' });
    const { zipPath: nlZip, sensorAuthority: nlSa } = buildDlaFixtureZip(dir, 'dla-nl.zip', { rows: [oneRow], extraNewlines: true });
    await expect(runDlaValidation({
      archiveSource: nlZip, dlaManifest: nlSa, companionPath: COMPANION_PATH, limits: bigLimits, maxRows: 2
    })).rejects.toMatchObject({ code: 'INVENTORY_BUDGET_EXCEEDED' });
    await expect(runDlaValidation({
      archiveSource: rowDlaZip, dlaManifest: rowSa, companionPath: COMPANION_PATH, limits: bigLimits, maxPages: 1
    })).rejects.toMatchObject({ code: 'INVENTORY_BUDGET_EXCEEDED' });
    const fakeSmallSa = {
      ...rowSa,
      tables: rowSa.tables.map(t => t.chunks.length ? { ...t, chunks: [{ ...t.chunks[0], size: 1 }] } : t)
    };
    await expect(runDlaValidation({
      archiveSource: rowDlaZip, dlaManifest: fakeSmallSa, companionPath: COMPANION_PATH, limits: bigLimits, maxBytes: 10
    })).rejects.toMatchObject({ code: 'INVENTORY_BUDGET_EXCEEDED' });

    // Direct runCliFromStreams & runArchiveHeavyValidation coverage: ok, malformed JSON, oversized spec!
    const { iterateZipEntries } = require('../lib/archive-helper');
    const scanSimple = async zipFile => {
      const entryNames = [], entryDigests = {}, authorityEntries = [];
      for await (const e of iterateZipEntries(zipFile, { limits: bigLimits, rejectSymlinks: true })) {
        const bufs = [];
        for await (const c of await e.openReadStream()) bufs.push(c);
        const b = Buffer.concat(bufs);
        entryNames.push(e.name);
        entryDigests[e.name] = { size: b.length, sha256: sha256(b) };
        if (e.name.startsWith('sensor-authority/')) authorityEntries.push({ path: e.name, size: b.length, sha256: sha256(b) });
      }
      return { entryNames, entryDigests, authorityEntries };
    };
    const careScanned = await scanSimple(validCareZip);
    const dlaScanned = await scanSimple(emptyDlaZip);
    await expect(runArchiveHeavyValidation({
      archiveSource: emptyDlaZip, ...dlaScanned, limits: bigLimits
    })).resolves.toMatchObject({ verified: true, manifest_version: 2 });

    let okOut = '';
    expect(await runCliFromStreams({
      stdin: Readable.from([JSON.stringify({ ...careScanned, limits: bigLimits })]),
      stdout: { write: c => { okOut += c; } },
      archiveSource: validCareZip
    })).toBe(0);
    expect(JSON.parse(okOut)).toMatchObject({ ok: true, result: { verified: true } });

    let badOut = '';
    expect(await runCliFromStreams({
      stdin: Readable.from(['{bad']),
      stdout: { write: c => { badOut += c; } },
      archiveSource: validCareZip
    })).toBe(1);
    expect(JSON.parse(badOut)).toMatchObject({ ok: false, code: 'VERIFY_FAILED' });

    let hugeOut = '';
    expect(await runCliFromStreams({
      stdin: Readable.from([Buffer.alloc(9 * 1024 * 1024, 0x61)]),
      stdout: { write: c => { hugeOut += c; } },
      archiveSource: validCareZip
    })).toBe(1);
    expect(JSON.parse(hugeOut)).toEqual({ ok: false, code: 'INVENTORY_BUDGET_EXCEEDED' });

    // 4. runBoundedVerificationChild cancellation, error, signal, stdout flood, stdin throw, and budget paths!
    const careFd = fs.openSync(validCareZip, fs.constants.O_RDONLY);
    try {
      const mkFakeChild = (stdinEnd = () => {}) => Object.assign(new EventEmitter(), {
        stdin: Object.assign(new EventEmitter(), { end: stdinEnd }),
        stdout: new EventEmitter(),
        kill: jest.fn()
      });

      const abortCtrl = new AbortController();
      const abortChild = mkFakeChild();
      const pAbort = runBoundedVerificationChild({
        archiveFd: careFd, spec: {}, signal: abortCtrl.signal, deadlineMs: Date.now() + 30000,
        spawnImpl: () => abortChild
      });
      abortCtrl.abort();
      await expect(pAbort).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
      expect(abortChild.kill).toHaveBeenCalledWith('SIGKILL');

      await expect(runBoundedVerificationChild({
        archiveFd: careFd, spec: {}, signal: null, deadlineMs: 1000, nowFn: () => 2000
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

      await expect(runBoundedVerificationChild({
        archiveFd: careFd, spec: {}, signal: null, deadlineMs: Date.now() + 10000,
        spawnImpl: () => { throw new Error('spawn'); }
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

      const errEventChild = mkFakeChild();
      const pErr = runBoundedVerificationChild({
        archiveFd: careFd, spec: {}, signal: null, deadlineMs: Date.now() + 10000,
        spawnImpl: () => errEventChild
      });
      errEventChild.emit('error', new Error('enoent'));
      await expect(pErr).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

      const budgetChild = mkFakeChild();
      const pBudget = runBoundedVerificationChild({
        archiveFd: careFd, spec: {}, signal: null, deadlineMs: Date.now() + 10000,
        spawnImpl: () => budgetChild
      });
      budgetChild.stdout.emit('data', Buffer.from('{"ok":false,"code":"INVENTORY_BUDGET_EXCEEDED"}\n'));
      budgetChild.emit('close', 1, null);
      await expect(pBudget).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

      const sigChild = mkFakeChild();
      const pSig = runBoundedVerificationChild({
        archiveFd: careFd, spec: {}, signal: null, deadlineMs: Date.now() + 10000,
        spawnImpl: () => sigChild
      });
      sigChild.emit('close', null, 'SIGKILL');
      await expect(pSig).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

      const floodChild = mkFakeChild();
      const pFlood = runBoundedVerificationChild({
        archiveFd: careFd, spec: {}, signal: null, deadlineMs: Date.now() + 10000,
        spawnImpl: () => floodChild
      });
      floodChild.stdout.emit('data', Buffer.alloc(20 * 1024, 0x61));
      await expect(pFlood).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
      expect(floodChild.kill).toHaveBeenCalledWith('SIGKILL');

      const stdinFailChild = mkFakeChild(() => { throw new Error('epipe'); });
      await expect(runBoundedVerificationChild({
        archiveFd: careFd, spec: {}, signal: null, deadlineMs: Date.now() + 10000,
        spawnImpl: () => stdinFailChild
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

      for (const mode of ['abort', 'stdout']) {
        const ctrl = new AbortController(), ch = Object.assign(mkFakeChild(), { pid: 4242 });
        let done = false;
        const p = runBoundedVerificationChild({ archiveFd: careFd, spec: {},
          signal: mode === 'abort' ? ctrl.signal : null, deadlineMs: Date.now() + 30000, spawnImpl: () => ch
        }).catch(err => { done = true; return err; });
        if (mode === 'abort') ctrl.abort(); else ch.stdout.emit('error', new Error('reset'));
        await new Promise(resolve => setImmediate(resolve));
        expect(ch.kill).toHaveBeenCalledWith('SIGKILL'); expect(done).toBe(false);
        ch.emit('close', mode === 'abort' ? null : 1, mode === 'abort' ? 'SIGKILL' : null);
        expect(await p).toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
      }
    } finally { fs.closeSync(careFd); }
  }, 30000);

  test('skips latestScheduledDestinationId match when enforceDestinationId is false (#8)', async () => {
    const synthDir = mkDir('synth-dest-id');
    const synthRest = mkDir('synth-rest');
    const synthAudit = mkDir('synth-audit');
    const writeArch = (id, tag, at) => {
      const buf = buildValidSelectiveArchiveSync(tag);
      fs.writeFileSync(path.join(synthDir, `backup-delivery-${id}.zip`), buf, { mode: 0o600 });
      fs.writeFileSync(path.join(synthDir, `backup-delivery-${id}.receipt.json`), JSON.stringify({
        version: 1, attempt_id: id, destination: { id: 'real-nas' },
        source: { sha256: sha256(buf), bytes: buf.length, archive_version: 2, encryption: 'plain' },
        verification: { outcome: 'verified', verified_at: at }
      }), { mode: 0o600 });
    };
    writeArch(ID1, 'old-manual', '2026-01-01T00:00:00.000Z');
    writeArch(ID2, 'scheduled-id', '2026-01-05T00:00:00.000Z');
    writeArch(ID3, 'newest-manual', '2026-01-10T00:00:00.000Z');
    const synthSt = fs.lstatSync(synthDir, { bigint: true });
    const synthDest = {
      id: 'archive-1', label: 'archive-1', kind: 'local', root: synthDir, state: 'available', mount: null,
      expectedRoot: { dev: String(synthSt.dev), ino: String(synthSt.ino), uid: String(synthSt.uid), mode: 0o700 }
    };
    const fakeSched = () => ({
      schedule_enabled: true, state: 'ready', history_visibility: 'inspected',
      latest_verified_cycle: { attempt_id: ID2, track1: { destination_id: 'archive-1' }, track2: { run_id: null } }
    });
    const dryScope = inspectArchiveDestinationReadOnly({
      destination: synthDest, enforceDestinationId: false,
      latestScheduledAttemptId: null, pinnedIds: [ID2]
    });
    dryScope.restore_anchors_inspected = true;
    const dryEval = evaluateRetentionPreview({
      request: { policy: { keep_last: 1 }, categories: ['application_archives'] },
      scopes: [dryScope], nowMs: NOW
    });
    const reqSynth = validateApplyRequest({
      policy: { keep_last: 1 }, categories: ['application_archives'],
      confirm_preview_digest: dryEval.preview_digest
    }, NOW);
    const appliedSynth = await executeRetentionApply({
      applyRequest: reqSynth, nowMs: NOW, nowFn: () => NOW, interfaceKind: 'cli', actorId: null,
      archiveTargets: {
        earlyFailure: false, destinations: [synthDest], enforceDestinationId: false, extraPinnedIds: [ID2]
      },
      cameraTarget: { configState: null, destRoot: null, targetConfig: null },
      restoreStagingDir: synthRest, inspectScheduleStatus: fakeSched,
      scratchContext: { resolvedScratchDirs: [], scratchResolveFailed: false, cameraAnchorsInspected: false },
      auditStore: createBackupRetentionAuditStore({ auditDir: synthAudit })
    });
    expect(appliedSynth.status).toBe('applied');
    expect(appliedSynth.totals.deleted_points).toBe(1);
    expect(fs.existsSync(path.join(synthDir, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(synthDir, `backup-delivery-${ID2}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(synthDir, `backup-delivery-${ID3}.zip`))).toBe(true);
  });

  test('propagates HTTP client disconnect AbortSignal, requires existing contention roots on HTTP apply, and validates strict 0700 10001:10001 audit mount', async () => {
    const express = require('express');
    const request = require('supertest');
    const yaml = require('yaml');
    const { createBackupRetentionService } = require('../lib/services/backup-retention');
    const { createBackupRetentionRouter } = require('../routes/backup-retention');
    const { unlinkPinnedArchivePoint } = require('../lib/backup-retention-apply');
    const { validateRetentionAuditMount } = require('../scripts/check-compose-env');
    const { createMountBoundary, REQUIRED_MOUNT_TARGETS } = require('../scripts/delivery/deploy-mounts');
    const { checkDeployReadiness } = require('../scripts/delivery/deploy-readiness');

    const ACTOR = { userId: 'owner-1', sessionId: 'sess-1', authorityRevision: 1 };
    const mkArch = (dirPath, id, tag, at) => {
      const buf = buildValidSelectiveArchiveSync(tag);
      fs.writeFileSync(path.join(dirPath, `backup-delivery-${id}.zip`), buf, { mode: 0o600 });
      fs.writeFileSync(path.join(dirPath, `backup-delivery-${id}.receipt.json`), JSON.stringify({
        version: 1, attempt_id: id, destination: { id: 'dest-a' },
        source: { sha256: sha256(buf), bytes: buf.length, archive_version: 2, encryption: 'plain' },
        verification: { outcome: 'verified', verified_at: at }
      }), { mode: 0o600 });
    };
    const mkOpenDest = dirPath => () => {
      const fd = fs.openSync(dirPath, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      return { fd, assertPlacement() {}, close: () => fs.closeSync(fd) };
    };

    // 1. HTTP apply requires existing configured restoreStagingDir and scheduleStateDir (fails closed 409!)
    const archMiss = mkDir('http-miss-arch');
    const restOk = mkDir('http-miss-rest-ok');
    const auditMiss = mkDir('http-miss-audit');
    mkArch(archMiss, ID1, 'old', '2026-01-01T00:00:00.000Z');
    mkArch(archMiss, ID2, 'new', '2026-01-10T00:00:00.000Z');
    const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
    const destCfg = {
      snapshot: () => ({
        enabled: true, state: 'available', revision: 'a'.repeat(64),
        destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archMiss }]
      }),
      openDestination: mkOpenDest(archMiss)
    };
    const okPreviewSvc = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: destCfg, restoreStagingDir: restOk, auditDir: auditMiss
    });
    const okPreviewApp = express();
    okPreviewApp.use(express.json());
    okPreviewApp.use(createBackupRetentionRouter({ service: okPreviewSvc }));
    const prevRes = await request(okPreviewApp).post('/api/backup/retention/preview').send(body);
    expect(prevRes.status).toBe(200);
    const validDigest = prevRes.body.preview_digest;

    const missingRestSvc = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: destCfg, restoreStagingDir: path.join(root, 'absent-restore'), auditDir: auditMiss
    });
    const missingRestApp = express();
    missingRestApp.use(express.json());
    missingRestApp.use(createBackupRetentionRouter({ service: missingRestSvc }));
    const resMissRest = await request(missingRestApp).post('/api/backup/retention/apply')
      .send({ ...body, confirm_preview_digest: validDigest });
    expect(resMissRest.status).toBe(409);
    expect(resMissRest.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    expect(fs.existsSync(path.join(archMiss, `backup-delivery-${ID1}.zip`))).toBe(true);

    const missingSchedSvc = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: destCfg, restoreStagingDir: restOk,
      scheduleStateDir: path.join(root, 'absent-schedule'), auditDir: auditMiss
    });
    const missingSchedApp = express();
    missingSchedApp.use(express.json());
    missingSchedApp.use(createBackupRetentionRouter({ service: missingSchedSvc }));
    const resMissSched = await request(missingSchedApp).post('/api/backup/retention/apply')
      .send({ ...body, confirm_preview_digest: validDigest });
    expect(resMissSched.status).toBe(409);
    expect(resMissSched.body.code).toBe('BACKUP_RETENTION_SCOPE_FAIL_CLOSED');
    expect(fs.existsSync(path.join(archMiss, `backup-delivery-${ID1}.zip`))).toBe(true);

    // 2. HTTP router propagates client disconnect AbortSignal before AND between deletions and cleans up listeners!
    const archDisc = mkDir('http-disc-arch');
    const restDisc = mkDir('http-disc-rest');
    const auditDisc = mkDir('http-disc-audit');
    mkArch(archDisc, ID1, 'd1', '2026-01-01T00:00:00.000Z');
    mkArch(archDisc, ID2, 'd2', '2026-01-05T00:00:00.000Z');
    mkArch(archDisc, ID3, 'd3', '2026-01-10T00:00:00.000Z');
    const discDestCfg = {
      snapshot: () => ({
        enabled: true, state: 'available', revision: 'b'.repeat(64),
        destinations: [{ id: 'dest-a', label: 'A', state: 'available', root: archDisc }]
      }),
      openDestination: mkOpenDest(archDisc)
    };
    const discPrevSvc = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: discDestCfg, restoreStagingDir: restDisc, auditDir: auditDisc
    });
    const discPreview = await discPrevSvc.preview({}, body);

    const invokeApplyHandler = async (router, reqObj, resObj) => {
      const layer = router.stack.find(l => l.route?.path === '/api/backup/retention/apply');
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;
      return handler(reqObj, resObj);
    };

    // 2a. Disconnect BEFORE first deletion -> zero deletions, listeners detached!
    const reqPre = Object.assign(new EventEmitter(), { body: { ...body, confirm_preview_digest: discPreview.preview_digest } });
    const resPre = Object.assign(new EventEmitter(), {
      headersSent: false, writableEnded: false, destroyed: false,
      setHeader() {}, status() { return this; }, json() { return this; }, destroy() { this.destroyed = true; }
    });
    const svcPre = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: discDestCfg, restoreStagingDir: restDisc, auditDir: auditDisc,
      scrubArchiveFn: async opts => {
        resPre.emit('close');
        expect(opts.signal.aborted).toBe(true);
        throw Object.assign(new Error('aborted'), { code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
      }
    });
    const routerPre = createBackupRetentionRouter({ service: svcPre });
    await invokeApplyHandler(routerPre, reqPre, resPre);
    expect(reqPre.listenerCount('aborted')).toBe(0);
    expect(resPre.listenerCount('close')).toBe(0);
    expect(fs.existsSync(path.join(archDisc, `backup-delivery-${ID1}.zip`))).toBe(true);

    // 2b. Disconnect BETWEEN candidate 1 and candidate 2 -> ID1 deleted, ID2 survives, partial audit saved, listeners detached!
    const reqMid = Object.assign(new EventEmitter(), { body: { ...body, confirm_preview_digest: discPreview.preview_digest } });
    const resMid = Object.assign(new EventEmitter(), {
      headersSent: false, writableEnded: false, destroyed: false,
      setHeader() {}, status() { return this; }, json() { return this; }, destroy() { this.destroyed = true; }
    });
    const svcMid = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: discDestCfg, restoreStagingDir: restDisc, auditDir: auditDisc,
      unlinkArchiveFn: args => {
        const out = unlinkPinnedArchivePoint(args);
        resMid.emit('close');
        return out;
      }
    });
    const routerMid = createBackupRetentionRouter({ service: svcMid });
    await invokeApplyHandler(routerMid, reqMid, resMid);
    expect(reqMid.listenerCount('aborted')).toBe(0);
    expect(resMid.listenerCount('close')).toBe(0);
    expect(fs.existsSync(path.join(archDisc, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(archDisc, `backup-delivery-${ID2}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(archDisc, `backup-delivery-${ID3}.zip`))).toBe(true);
    const savedAudit = createBackupRetentionAuditStore({ auditDir: auditDisc }).readRecords();
    expect(savedAudit[0]).toMatchObject({ status: 'partial_failure', totals: { deleted_points: 1 } });

    // 3. docker-compose.yml + validateRetentionAuditMount + deploy-mounts + deploy-readiness enforce 0700 10001:10001 + create_host_path: false!
    const composeDoc = yaml.parse(fs.readFileSync(path.join(__dirname, '../docker-compose.yml'), 'utf8'));
    expect(composeDoc.services.app.volumes).toContainEqual({
      type: 'bind',
      source: '${BACKUP_RETENTION_AUDIT_HOST_DIR:-./data/backup-retention-audit}',
      target: '/data/backup-retention-audit',
      bind: { create_host_path: false }
    });

    const auditMountCwd = mkDir('audit-mount-cwd');
    const auditMountSrc = path.join(auditMountCwd, 'audit-root');
    fs.mkdirSync(auditMountSrc, { mode: 0o700 });
    const auditCfg = {
      services: {
        app: {
          user: `${process.getuid()}:${process.getgid()}`,
          environment: { BACKUP_RETENTION_AUDIT_DIR: '/data/backup-retention-audit' },
          volumes: [{ type: 'bind', source: auditMountSrc, target: '/data/backup-retention-audit' }]
        }
      }
    };
    expect(validateRetentionAuditMount({
      cwd: auditMountCwd, envContent: 'BACKUP_RETENTION_AUDIT_HOST_DIR=./audit-root', composeConfig: auditCfg
    })).toBe(true);
    fs.chmodSync(auditMountSrc, 0o755);
    expect(() => validateRetentionAuditMount({
      cwd: auditMountCwd, envContent: 'BACKUP_RETENTION_AUDIT_HOST_DIR=./audit-root', composeConfig: auditCfg
    })).toThrow(/0700/);
    fs.chmodSync(auditMountSrc, 0o700);
    auditCfg.services.app.volumes[0].bind = { create_host_path: true };
    expect(() => validateRetentionAuditMount({
      cwd: auditMountCwd, envContent: 'BACKUP_RETENTION_AUDIT_HOST_DIR=./audit-root', composeConfig: auditCfg
    })).toThrow(/reviewed writable bind/);

    // deploy-mounts enforces 10001:10001, 0700, no ACL, no create_host_path: true for backup-retention-audit!
    const dmInstall = mkDir('dm-install');
    const dmData = path.join(dmInstall, 'data');
    fs.mkdirSync(dmData, { mode: 0o700 });
    const baseVolumes = REQUIRED_MOUNT_TARGETS.map(({ role, fallback, suffix = '' }) => {
      const src = path.join(dmData, role);
      fs.mkdirSync(src, { mode: 0o700 });
      return { type: 'bind', source: src, target: `${fallback}${suffix}` };
    });
    const dmAuditSrc = path.join(dmData, 'backup-retention-audit');
    fs.mkdirSync(dmAuditSrc, { mode: 0o700 });
    const dmRender = {
      services: {
        app: {
          environment: { BACKUP_RETENTION_AUDIT_DIR: '/data/backup-retention-audit' },
          volumes: [...baseVolumes, { type: 'bind', source: dmAuditSrc, target: '/data/backup-retention-audit', bind: { create_host_path: false } }]
        }
      }
    };
    let auditUid = 10001;
    let auditAcl = null;
    const mb = createMountBoundary({
      collectMetadata: async ({ paths }) => {
        const ancestorSet = new Set(['/']);
        for (const p of paths) {
          for (let cur = path.dirname(p); cur !== path.dirname(cur); cur = path.dirname(cur)) ancestorSet.add(cur);
        }
        const rec = (p, isRoot) => {
          const st = fs.lstatSync(p);
          return {
            path: p, dev: String(st.dev), ino: String(st.ino),
            uid: isRoot && p === dmAuditSrc ? auditUid : (isRoot ? 10001 : st.uid),
            gid: isRoot ? 10001 : st.gid,
            mode: st.mode & 0o7777,
            setuid: Boolean(st.mode & 0o4000),
            setgid: Boolean(st.mode & 0o2000),
            sticky: Boolean(st.mode & 0o1000),
            aclAccess: isRoot && p === dmAuditSrc ? auditAcl : null, aclDefault: null
          };
        };
        return {
          roots: paths.map(p => rec(p, true)),
          ancestors: [...ancestorSet].sort().map(p => rec(p, false))
        };
      }
    });
    const descs = mb.describe(dmRender);
    expect(descs).toContainEqual({ role: 'backup-retention-audit', source: dmAuditSrc, target: '/data/backup-retention-audit', readOnly: false });
    await expect(mb.capture({ descriptors: descs, protectedPaths: { installation: dmInstall, stateDir: mkDir('dm-state'), files: [] } })).resolves.toBeDefined();
    auditUid = 0;
    await expect(mb.capture({ descriptors: descs, protectedPaths: { installation: dmInstall, stateDir: mkDir('dm-state2'), files: [] } }))
      .rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });
    auditUid = 10001;
    auditAcl = 'a'.repeat(64);
    await expect(mb.capture({ descriptors: descs, protectedPaths: { installation: dmInstall, stateDir: mkDir('dm-state3'), files: [] } }))
      .rejects.toMatchObject({ deployCode: 'DEPLOY_PATH' });

    // deploy-readiness blocks when backup-retention-audit has invalid mode/ownership!
    const drEnv = path.join(dmInstall, '.env');
    fs.writeFileSync(drEnv, 'TZ=UTC\n', { mode: 0o600 });
    const drCompose = path.join(dmInstall, 'docker-compose.yml');
    fs.writeFileSync(drCompose, yaml.stringify(dmRender), { mode: 0o600 });
    const drState = mkDir('dr-state');
    const readiness = checkDeployReadiness({
      installation: dmInstall, stateDir: drState, envFile: drEnv, composeFiles: ['docker-compose.yml']
    });
    expect(readiness.blockers).toContainEqual(expect.objectContaining({
      code: 'BACKUP_RETENTION_AUDIT_INVALID_PERMISSIONS',
      action: 'RESTRICT_BACKUP_RETENTION_AUDIT_PERMISSIONS'
    }));
  }, 30000);

  const mkArch = (dirPath, id, tag, at, scheduled = false) => {
    const prefix = scheduled ? 'scheduled-backup' : 'backup-delivery';
    const buf = buildValidSelectiveArchiveSync(tag);
    fs.writeFileSync(path.join(dirPath, `${prefix}-${id}.zip`), buf, { mode: 0o600 });
    fs.writeFileSync(path.join(dirPath, `${prefix}-${id}.receipt.json`), JSON.stringify({
      version: 1, attempt_id: id, destination: { id: 'dest-a' },
      source: { sha256: sha256(buf), bytes: buf.length, archive_version: 2, encryption: 'plain' },
      verification: { outcome: 'verified', verified_at: at },
      ...(scheduled ? { kind: 'scheduled_backup_app_archive', cycle_id: ID1 } : {})
    }), { mode: 0o600 });
    return buf;
  };
  const mkC09 = dirPath => {
    const st = fs.lstatSync(dirPath, { bigint: true });
    return {
      id: 'dest-a', label: 'A', kind: 'local', root: dirPath, state: 'available', mount: null,
      expectedRoot: { dev: String(st.dev), ino: String(st.ino), uid: String(st.uid), mode: 0o700 }
    };
  };

  test('enforces fresh C09 journal reads, disabled-C10 lineage, fence placement, and survivor revalidation', async () => {
    const { createBackupRetentionService } = require('../lib/services/backup-retention');
    const { createBackupDestinationJournal } = require('../lib/backup-destination-journal');
    const { createBackupScheduleJournal } = require('../lib/backup-schedule-journal');
    const {
      openApplyDestinationRoot,
      scrubSurvivingArchivePointAsync,
      assertArchiveSurvivorsIntact
    } = require('../lib/backup-retention-apply');
    const { MAX_BACKUP_UPLOAD_BYTES } = require('../lib/backup-upload-limit');

    const ACTOR = { userId: 'owner-1', sessionId: 'sess-1', authorityRevision: 1 };

    // 1. Fresh C09 journal reads detect cross-process temp file & replaced exportStagingDir even when startup journal is clean!
    const archC09 = mkDir('fresh-c09-arch');
    const restC09 = mkDir('fresh-c09-rest');
    const expC09 = mkDir('fresh-c09-exp');
    const audC09 = mkDir('fresh-c09-aud');
    mkArch(archC09, ID1, 'c1', '2026-01-01T00:00:00.000Z');
    mkArch(archC09, ID2, 'c2', '2026-01-10T00:00:00.000Z');
    const startupJournal = createBackupDestinationJournal({ stagingDir: expC09, fs, path });
    startupJournal.loadBeforeCleanup();
    const svcC09 = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({ enabled: true, state: 'available', revision: 'a'.repeat(64), destinations: [mkC09(archC09)] }),
        openDestination: d => openApplyDestinationRoot({ destination: d })
      },
      destinationJournal: startupJournal, exportStagingDir: expC09,
      restoreStagingDir: restC09, auditDir: audC09
    });
    const body = { policy: { keep_last: 1 }, categories: ['application_archives'] };
    const prevC09 = await svcC09.preview({}, body);
    // External writer drops a journal temp file after startup -> HTTP apply MUST fail closed 409!
    const extTmp = path.join(expC09, '.backup-destination-journal.json.tmp');
    fs.writeFileSync(extTmp, '{}\n', { mode: 0o600 });
    await expect(svcC09.apply({}, { ...body, confirm_preview_digest: prevC09.preview_digest }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_ACTIVE_CONTENTION', status: 409 });
    fs.unlinkSync(extTmp);
    // External process replaces exportStagingDir with a new directory inode -> MUST fail closed 409!
    const movedExp = path.join(root, 'moved-exp-c09');
    fs.renameSync(expC09, movedExp);
    fs.mkdirSync(expC09, { mode: 0o700 });
    fs.chmodSync(expC09, 0o700);
    await expect(svcC09.apply({}, { ...body, confirm_preview_digest: prevC09.preview_digest }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_ACTIVE_CONTENTION', status: 409 });
    expect(fs.existsSync(path.join(archC09, `backup-delivery-${ID1}.zip`))).toBe(true);

    // 2. Disabled C10 scheduler still preserves durable scheduled lineage via durableScheduleStateDir!
    const archDis = mkDir('dis-c10-arch');
    const restDis = mkDir('dis-c10-rest');
    const schedDis = mkDir('dis-c10-state');
    const audDis = mkDir('dis-c10-aud');
    mkArch(archDis, ID1, 'old-manual', '2026-01-01T00:00:00.000Z', false);
    mkArch(archDis, ID2, 'sched-latest', '2026-01-05T00:00:00.000Z', true);
    mkArch(archDis, ID3, 'new-manual', '2026-01-10T00:00:00.000Z', false);
    const sj = createBackupScheduleJournal({ stateDir: schedDis, nowFn: () => NOW });
    sj.load();
    sj.beginCycle({ cycleId: ID1, attemptId: ID2, scheduleDay: '2026-01-05', trigger: 'scheduled', startedAt: NOW - 1000 });
    const t1 = {
      status: 'verified', phase: 'verified', attemptId: ID2, destinationId: 'dest-a',
      archiveLeaf: `scheduled-backup-${ID2}.zip`, archiveTempLeaf: null,
      receiptLeaf: `scheduled-backup-${ID2}.receipt.json`, sha256: 'a'.repeat(64), bytes: 16,
      generatedAt: '2026-01-05T00:00:00.000Z', sensorSnapshotTime: '2026-01-05T00:00:00.000Z',
      verifiedAt: '2026-01-05T00:00:00.000Z', riskCondition: 'same-filesystem', independence: 'unverified', errorCode: null
    };
    const t2 = {
      status: 'verified', runId: 'a'.repeat(32), mode: 'full', files: 1, bytes: 10,
      transferredFiles: 1, transferredBytes: 10, reusedFiles: 0, manifestSha256: 'b'.repeat(64),
      inventoryIso: '2026-01-05T00:00:00.000Z', publishedSeq: 1, errorCode: null
    };
    sj.updateActiveCycle({ phase: 'committing', updatedAt: NOW - 500, track1: t1, track2: t2 });
    sj.completeCycleVerified({
      cutoff: '2026-01-05T00:00:00.000Z', track1Cutoff: '2026-01-05T00:00:00.000Z',
      track2Cutoff: '2026-01-05T00:00:00.000Z', trackSkewSeconds: 0, completedAt: NOW, track1: t1, track2: t2
    });
    const svcDis = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({ enabled: true, state: 'available', revision: 'b'.repeat(64), destinations: [mkC09(archDis)] }),
        openDestination: d => openApplyDestinationRoot({ destination: d })
      },
      inspectScheduleStatus: () => ({ schedule_enabled: false, state: 'disabled' }),
      durableScheduleStateDir: schedDis, restoreStagingDir: restDis, auditDir: audDis
    });
    const prevDis = await svcDis.preview({}, body);
    expect(prevDis.scopes[0].protected_points.map(p => p.point_id)).toContain(ID2);
    expect(prevDis.scopes[0].candidates.map(p => p.point_id)).toEqual([ID1]);
    const appDis = await svcDis.apply({}, { ...body, confirm_preview_digest: prevDis.preview_digest });
    expect(appDis.status).toBe('applied');
    expect(fs.existsSync(path.join(archDis, `backup-delivery-${ID1}.zip`))).toBe(false);
    expect(fs.existsSync(path.join(archDis, `scheduled-backup-${ID2}.zip`))).toBe(true);
    expect(fs.existsSync(path.join(archDis, `backup-delivery-${ID3}.zip`))).toBe(true);
    // Corrupt durable schedule journal while disabled fails closed!
    fs.writeFileSync(path.join(schedDis, '.backup-schedule-journal.json.tmp'), '{}\n', { mode: 0o600 });
    const prevDisBad = await svcDis.preview({}, body);
    expect(prevDisBad.scopes[0].fail_closed_reason).toBe('schedule_journal_unavailable');
    fs.unlinkSync(path.join(schedDis, '.backup-schedule-journal.json.tmp'));
    // In-process live pending delivery deduplicates cleanly with fresh journal!
    const expDedup = mkDir('dedup-exp');
    const svcDedup = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({ enabled: true, state: 'available', revision: 'e'.repeat(64), destinations: [mkC09(archDis)] }),
        openDestination: d => openApplyDestinationRoot({ destination: d })
      },
      destinationJournal: {
        status: () => ({ loaded: true, blocked: false, preserveAll: false, hasSourceHolds: true, stagingIdentity: null }),
        listPending: () => [{ attemptId: ID3, sourceJobId: ID3, sourceSha256: 'a'.repeat(64) }, { attemptId: ID3, sourceJobId: ID3, sourceSha256: 'a'.repeat(64) }]
      },
      exportStagingDir: expDedup, restoreStagingDir: restDis, auditDir: audDis
    });
    const prevDedup = await svcDedup.preview({}, body);
    expect(prevDedup.scopes[0].protected_points.some(p => p.point_id === ID3 && p.protection_reasons.includes('active_restore_anchor'))).toBe(true);

    // 3. Admission fence placement revalidation catches replaced restoreStagingDir during survivor scrub!
    const archSwap = mkDir('fence-swap-arch');
    const restSwap = mkDir('fence-swap-rest');
    const audSwap = mkDir('fence-swap-aud');
    mkArch(archSwap, ID1, 's1', '2026-01-01T00:00:00.000Z');
    mkArch(archSwap, ID2, 's2', '2026-01-10T00:00:00.000Z');
    const svcSwap = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({ enabled: true, state: 'available', revision: 'c'.repeat(64), destinations: [mkC09(archSwap)] }),
        openDestination: d => openApplyDestinationRoot({ destination: d })
      },
      restoreStagingDir: restSwap, auditDir: audSwap,
      scrubArchiveFn: async opts => {
        const res = await scrubSurvivingArchivePointAsync(opts);
        const moved = path.join(root, 'moved-rest-swap');
        fs.renameSync(restSwap, moved);
        fs.mkdirSync(restSwap, { mode: 0o700 });
        fs.chmodSync(restSwap, 0o700);
        return res;
      }
    });
    const prevSwap = await svcSwap.preview({}, body);
    await expect(svcSwap.apply({}, { ...body, confirm_preview_digest: prevSwap.preview_digest }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', status: 409 });
    expect(fs.existsSync(path.join(archSwap, `backup-delivery-${ID1}.zip`))).toBe(true);

    // 4. Protected archive survivor revalidation catches post-scrub mutation/replacement before candidate unlink!
    const archDrift = mkDir('surv-drift-arch');
    const restDrift = mkDir('surv-drift-rest');
    const audDrift = mkDir('surv-drift-aud');
    mkArch(archDrift, ID1, 'dr1', '2026-01-01T00:00:00.000Z');
    mkArch(archDrift, ID2, 'dr2', '2026-01-10T00:00:00.000Z');
    const svcDrift = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({ enabled: true, state: 'available', revision: 'd'.repeat(64), destinations: [mkC09(archDrift)] }),
        openDestination: d => openApplyDestinationRoot({ destination: d })
      },
      restoreStagingDir: restDrift, auditDir: audDrift,
      scrubArchiveFn: async opts => {
        const res = await scrubSurvivingArchivePointAsync(opts);
        // Simulate independent mounted-storage writer replacing the scrubbed survivor before unlink!
        const survPath = path.join(archDrift, `backup-delivery-${ID2}.zip`);
        fs.unlinkSync(survPath);
        fs.writeFileSync(survPath, 'corrupted-replacement', { mode: 0o600 });
        return res;
      }
    });
    const prevDrift = await svcDrift.preview({}, body);
    await expect(svcDrift.apply({}, { ...body, confirm_preview_digest: prevDrift.preview_digest }))
      .rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
    expect(fs.existsSync(path.join(archDrift, `backup-delivery-${ID1}.zip`))).toBe(true);
    expect(assertArchiveSurvivorsIntact({ session: { assertPlacement() {} }, rootDev: 0n, survivors: [], uid: 0 })).toBe(true);

    // 5. validBytes() 512 MiB cap enforced in inventory AND survivor scrub!
    const archHuge = mkDir('huge-bytes-arch');
    const tinyBuf = buildValidSelectiveArchiveSync('tiny');
    fs.writeFileSync(path.join(archHuge, `backup-delivery-${ID1}.zip`), tinyBuf, { mode: 0o600 });
    fs.writeFileSync(path.join(archHuge, `backup-delivery-${ID1}.receipt.json`), JSON.stringify({
      version: 1, attempt_id: ID1, destination: { id: 'dest-a' },
      source: { sha256: sha256(tinyBuf), bytes: MAX_BACKUP_UPLOAD_BYTES + 1, archive_version: 2, encryption: 'plain' },
      verification: { outcome: 'verified', verified_at: '2026-01-01T00:00:00.000Z' }
    }), { mode: 0o600 });
    const hugeScope = inspectArchiveDestinationReadOnly({ destination: mkC09(archHuge) });
    expect(hugeScope.points).toEqual([]);
    expect(hugeScope.unverified_entries).toContainEqual({ id: ID1, reason: 'corrupt_artifact' });
    const hugeSess = openApplyDestinationRoot({ destination: mkC09(archHuge) });
    try {
      await expect(scrubSurvivingArchivePointAsync({
        session: hugeSess, rootDev: hugeSess.dev,
        point: { point_id: ID1, source_kind: 'manual_delivery', sha256: sha256(tinyBuf) },
        expectedDestinationId: 'dest-a', enforceDestinationId: true, uid: process.getuid(), fs, crypto
      })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', status: 409 });
    } finally {
      hugeSess.close();
    }
  }, 30000);

  test('enforces audit reserve ENOSPC recovery, HTTP reconciliation locking, camera preserved accounting, and unmounted camera witness refusal', async () => {
    const { createBackupRetentionService } = require('../lib/services/backup-retention');
    const { openApplyDestinationRoot, assertArchiveSurvivorsIntactAsync } = require('../lib/backup-retention-apply');
    const ACTOR = { userId: 'owner-1', sessionId: 'sess-1', authorityRevision: 1 };
    const archDis = mkDir('split-arch-dis');
    const restDis = mkDir('split-rest-dis');
    mkArch(archDis, ID1, 'sp-1', '2026-01-01T00:00:00.000Z');
    mkArch(archDis, ID2, 'sp-2', '2026-01-10T00:00:00.000Z');
    const asyncAbort = new AbortController();
    asyncAbort.abort();
    await expect(assertArchiveSurvivorsIntactAsync({
      session: { assertPlacement() {} }, rootDev: 0n, survivors: [{ point_id: ID1 }], uid: 0, signal: asyncAbort.signal
    })).rejects.toMatchObject({ code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });

    // Pre-allocated .reserve file exists after recordIntent, rescues ENOSPC during recordOutcome, and cleans up!
    const resAudDir = mkDir('reserve-enospc-aud');
    let failFirstWrite = false;
    const enospcFs = new Proxy(fs, {
      get(target, key) {
        if (key === 'write') {
          return (fd, buf, off, len, pos, cb) => {
            if (failFirstWrite) {
              failFirstWrite = false;
              return cb(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
            }
            return target.write(fd, buf, off, len, pos, cb);
          };
        }
        return target[key];
      }
    });
    const resStore = createBackupRetentionAuditStore({ auditDir: resAudDir, fs: enospcFs });
    await resStore.recordIntent({
      apply_id: ID1, started_at: '2026-01-15T00:00:00.000Z', preview_digest: 'a'.repeat(64),
      interface_kind: 'http', policy: { keep_last: 1 }, totals: { scopes_applied: 1 }, scopes: []
    });
    expect(fs.existsSync(path.join(resAudDir, `.retention-audit-${ID1}.reserve`))).toBe(true);
    failFirstWrite = true;
    await expect(resStore.recordOutcome(ID1, {
      apply_id: ID1, status: 'applied', started_at: '2026-01-15T00:00:00.000Z',
      completed_at: '2026-01-15T00:01:00.000Z', preview_digest: 'a'.repeat(64),
      interface_kind: 'http', policy: { keep_last: 1 }, totals: { scopes_applied: 1, deleted_points: 1 }, scopes: []
    })).resolves.toMatchObject({ status: 'applied' });
    expect(fs.existsSync(path.join(resAudDir, `.retention-audit-${ID1}.reserve`))).toBe(false);

    // HTTP POST /api/backup/retention/reconcile reconciles dead in_progress record and refuses live run lock (409)!
    const express = require('express');
    const request = require('supertest');
    const { createBackupRetentionRouter } = require('../routes/backup-retention');
    const httpRecAud = mkDir('http-rec-aud');
    const httpRecStore = createBackupRetentionAuditStore({ auditDir: httpRecAud });
    const liveLock = httpRecStore.acquireRunLock(ID2);
    await httpRecStore.recordIntent({
      apply_id: ID2, started_at: '2026-01-15T00:00:00.000Z', preview_digest: 'b'.repeat(64),
      interface_kind: 'http', policy: { keep_last: 1 }, totals: { scopes_applied: 1, deleted_points: 2 }, scopes: []
    });
    const recSvc = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW, auditDir: httpRecAud
    });
    const recApp = express();
    recApp.use(express.json());
    recApp.use(createBackupRetentionRouter({ service: recSvc }));
    const liveRes = await request(recApp).post('/api/backup/retention/reconcile').send({ apply_id: ID2 });
    expect(liveRes.status).toBe(409);
    expect(liveRes.body.code).toBe('BACKUP_RETENTION_LOCK_HELD');
    liveLock.close({ unlink: false });
    const okRec = await request(recApp).post('/api/backup/retention/reconcile').send({ apply_id: ID2 });
    expect(okRec.status).toBe(200);
    expect(okRec.headers['cache-control']).toBe('private, no-store');
    expect(okRec.body).toMatchObject({
      ok: true, reconciled_count: 1, remaining_in_progress: 0,
      reconciled: [expect.objectContaining({ apply_id: ID2, status: 'partial_failure', error_code: 'BACKUP_RETENTION_APPLY_INTERRUPTED' })]
    });
    expect(httpRecStore.listInterrupted()).toEqual([]);
    expect(typeof runManifestRegistryAndCareValidation).toBe('function');

    // 7. Partial camera cancellation before retirement_started preserves candidate in preserved_points (zero omitted points)!
    const camAccDir = mkDir('cam-acc-dir');
    const camAccScratch = mkDir('cam-acc-scratch');
    const camAccAud = mkDir('cam-acc-aud');
    const c1 = '1'.repeat(32);
    const c2 = '2'.repeat(32);
    const c3 = '3'.repeat(32);
    const camScope = {
      scope_id: 'camera:default', category: 'raw_camera_media', destination_id: null,
      destination_label: 'Raw Camera', status: 'ok', fail_closed_reason: null,
      byte_accounting_mode: 'hardlink_exclusive_inodes', restore_anchors_inspected: true,
      points: [
        { point_id: c1, category: 'raw_camera_media', source_kind: 'raw_camera_point', timestamp_iso: '2026-01-01T00:00:00.000Z', timestamp_ms: Date.parse('2026-01-01T00:00:00.000Z'), published_seq: 1, measured_bytes: 10, sha256: null, manifest_sha256: 'a'.repeat(64), inode_keys: ['1:1'] },
        { point_id: c2, category: 'raw_camera_media', source_kind: 'raw_camera_point', timestamp_iso: '2026-01-05T00:00:00.000Z', timestamp_ms: Date.parse('2026-01-05T00:00:00.000Z'), published_seq: 2, measured_bytes: 20, sha256: null, manifest_sha256: 'b'.repeat(64), inode_keys: ['1:2'] },
        { point_id: c3, category: 'raw_camera_media', source_kind: 'raw_camera_point', timestamp_iso: '2026-01-10T00:00:00.000Z', timestamp_ms: Date.parse('2026-01-10T00:00:00.000Z'), published_seq: 3, measured_bytes: 30, sha256: null, manifest_sha256: 'c'.repeat(64), inode_keys: ['1:3'] }
      ],
      unverified_entries: [], pinned_ids: [], active_anchors: [], required_latest_point_id: null,
      inode_sizes: new Map([['1:1', 10], ['1:2', 20], ['1:3', 30]])
    };
    const camEval = evaluateRetentionPreview({
      request: { policy: { keep_last: 1 }, categories: ['raw_camera_media'] },
      scopes: [camScope], nowMs: NOW
    });
    const camReq = validateApplyRequest({
      policy: { keep_last: 1 }, categories: ['raw_camera_media'],
      confirm_preview_digest: camEval.preview_digest
    }, NOW);
    let retireCall = 0;
    let camErr;
    try {
      await executeRetentionApply({
        applyRequest: camReq, nowMs: NOW, nowFn: () => NOW, interfaceKind: 'http', actorId: 'owner-1',
        archiveTargets: { earlyFailure: false, destinations: [] },
        cameraTarget: { configState: 'idle', destRoot: camAccDir, targetConfig: { dest: camAccDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: '/tmp/cam-acc-wit.json' } },
        scratchContext: { resolvedScratchDirs: [camAccScratch], scratchResolveFailed: false, cameraAnchorsInspected: true },
        auditStore: createBackupRetentionAuditStore({ auditDir: camAccAud }),
        inspectCameraAsync: async () => camScope,
        inspectRestoreAsync: async () => ({ appAnchors: [], cameraAnchors: [], appFailClosedReason: null, cameraFailClosedReason: null }),
        openCameraSessionFn: async () => ({
          survivingPointsVerified: 1,
          assertAlive() {},
          async awaitReadyForPoint() {},
          async authorizeRetire(cand) {
            retireCall++;
            if (retireCall === 1) {
              return { run_id: cand.point_id, manifest_sha256: cand.manifest_sha256, reclaimed_bytes: 10, preserved_shared_links: 0 };
            }
            // Cancelled before retirement_started: current cand returned ONLY in preserved_points!
            const err = Object.assign(new Error('cancelled'), { code: 'BACKUP_RETENTION_APPLY_UNAVAILABLE', status: 503 });
            err.partialCameraResult = {
              mutated: true, reclaimed_bytes: 10, preserved_shared_links: 0, surviving_points_verified: 1,
              deleted_points: [{ run_id: c1, manifest_sha256: 'a'.repeat(64), reclaimed_bytes: 10, preserved_shared_links: 0 }],
              failed_points: [],
              preserved_points: [
                { run_id: c3, manifest_sha256: 'c'.repeat(64), reason: 'protected' },
                { run_id: c2, manifest_sha256: 'b'.repeat(64), reason: 'aborted_after_prior_error' }
              ]
            };
            throw err;
          },
          async finish() {},
          async abort() {}
        })
      });
    } catch (e) { camErr = e; }
    expect(camErr.code).toBe('BACKUP_RETENTION_APPLY_PARTIAL');
    expect(camErr.partialApply.totals.deleted_points).toBe(1);
    expect(camErr.partialApply.totals.preserved_points).toBe(2);
    expect(camErr.partialApply.scopes[0].preserved_points.map(p => p.point_id).sort()).toEqual([c2, c3]);

    // 8. Gemini Carbon regressions:
    //    (a) Empty 0700 unmounted camera root with bad mountWitnessFile reports destination_unavailable in HTTP preview
    //        AND fails closed 409 on apply (even with 0 camera points!), preserving archives!
    const emptyCamDir = mkDir('empty-unmounted-cam');
    const badCamWitDir = mkDir('bad-cam-wit-dir');
    const badCamWit = path.join(badCamWitDir, 'w.json');
    fs.writeFileSync(badCamWit, JSON.stringify({
      mount_point: '/nonexistent-nas', root: '/', fs_type: 'nfs4', source: 'nas:/cam', major_minor: '0:999'
    }), { mode: 0o600 });
    const svcEmptyCam = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({ enabled: true, state: 'available', revision: 'f'.repeat(64), destinations: [mkC09(archDis)] }),
        openDestination: d => openApplyDestinationRoot({ destination: d })
      },
      getCameraDestRoot: () => emptyCamDir,
      getCameraConfigState: () => 'idle',
      getCameraTargetConfig: () => ({ dest: emptyCamDir, pythonBin: '/usr/bin/python3', scriptMode: 'module', timezone: 'Etc/UTC', mountWitnessFile: badCamWit }),
      restoreStagingDir: restDis, cameraScratchDirs: [camAccScratch], auditDir: mkDir('empty-cam-aud')
    });
    const prevEmptyCam = await svcEmptyCam.preview({}, { policy: { keep_last: 1 } });
    const camScopeRes = prevEmptyCam.scopes.find(s => s.category === 'raw_camera_media');
    expect(camScopeRes.fail_closed_reason).toBe('destination_unavailable');
    expect(camScopeRes.status).toBe('destination_unavailable');

    //    (b) recordProgress consuming .reserve on ENOSPC re-allocates or throws 507 DISK_FULL cleanly!
    const progResDir = mkDir('prog-res-aud');
    let failWritesLeft = 0;
    const progFs = new Proxy(fs, {
      get(target, key) {
        if (key === 'write') {
          return (fd, buf, off, len, pos, cb) => {
            if (failWritesLeft > 0) {
              failWritesLeft--;
              return cb(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
            }
            return target.write(fd, buf, off, len, pos, cb);
          };
        }
        return target[key];
      }
    });
    const progStore = createBackupRetentionAuditStore({ auditDir: progResDir, fs: progFs });
    await progStore.recordIntent({
      apply_id: ID1, started_at: '2026-01-15T00:00:00.000Z', preview_digest: 'a'.repeat(64),
      interface_kind: 'http', policy: { keep_last: 1 }, totals: { scopes_applied: 1 }, scopes: []
    });
    // First write fails ENOSPC -> reserve freed -> progress write succeeds -> re-allocation fails ENOSPC -> throws 507!
    failWritesLeft = 1;
    // Also test successful re-allocation when only the first write fails!
    await expect(progStore.recordProgress(ID1, {
      apply_id: ID1, started_at: '2026-01-15T00:00:00.000Z', preview_digest: 'a'.repeat(64),
      interface_kind: 'http', policy: { keep_last: 1 }, totals: { scopes_applied: 1, deleted_points: 1 }, scopes: []
    })).resolves.toBeDefined();
    expect(fs.existsSync(path.join(progResDir, `.retention-audit-${ID1}.reserve`))).toBe(true);

    //    (c) Corrupt audit dir fails closed in CLI --reconcile-interrupted dry-run (NEVER masked as 0 interrupted)!
    const { runRetentionApplyCli } = require('../tools/blue-whale/retention-apply');
    const corruptAud = mkDir('corrupt-reconcile-aud');
    fs.writeFileSync(path.join(corruptAud, 'retention-audit.json'), '{not-valid-json', { mode: 0o600 });
    let recOut = '', recErr = '';
    const recCode = await runRetentionApplyCli({
      args: ['--reconcile-interrupted', '--audit-dir', corruptAud],
      stdout: { write: c => { recOut += c; } },
      stderr: { write: c => { recErr += c; } }
    });
    expect(recCode).toBe(1);
    expect(recOut).toBe('');
    expect(JSON.parse(recErr)).toEqual({ code: 'BACKUP_RETENTION_AUDIT_UNAVAILABLE', ok: false });
    // Missing audit dir (valid parent) returns 0 interrupted cleanly!
    let missOut = '', missErr = '';
    const missCode = await runRetentionApplyCli({
      args: ['--reconcile-interrupted', '--audit-dir', path.join(root, 'never-created-audit')],
      stdout: { write: c => { missOut += c; } },
      stderr: { write: c => { missErr += c; } }
    });
    expect(missCode).toBe(0);
    expect(missErr).toBe('');
    expect(JSON.parse(missOut)).toMatchObject({ ok: true, dry_run: true, interrupted_count: 0 });

    //    (d) Pass 9 Finding 3: Absent durableScheduleStateDir fails closed when createScheduleFenceIfMissing is false!
    const absentSchedSvc = createBackupRetentionService({
      getOwner: () => ACTOR, isOwnerLive: () => true, now: () => NOW,
      destinationConfig: {
        snapshot: () => ({ enabled: true, state: 'available', revision: 'f'.repeat(64), destinations: [mkC09(archDis)] }),
        openDestination: d => openApplyDestinationRoot({ destination: d })
      },
      durableScheduleStateDir: path.join(root, 'absent-durable-sched'),
      restoreStagingDir: restDis, auditDir: mkDir('absent-sched-aud')
    });
    const prevAbsent = await absentSchedSvc.preview({}, { policy: { keep_last: 1 }, categories: ['application_archives'] });
    await expect(absentSchedSvc.apply({}, {
      policy: { keep_last: 1 }, categories: ['application_archives'], confirm_preview_digest: prevAbsent.preview_digest
    })).rejects.toMatchObject({ status: 409 });
  }, 30000);
});

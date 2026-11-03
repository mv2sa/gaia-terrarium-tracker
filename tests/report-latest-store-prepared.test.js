'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { encodeReportArtifact } = require('../lib/report-artifact-codec');
const { validReport } = require('./report-latest-fixture');
const { validateLatestRecord } = require('../lib/report-response-validation');

describe('report-latest-store publishPrepared wrapper', () => {
  let rootDir;
  let notesDir;
  let spoolDir;
  const scope = { id: 'enc-store-test', kind: 'enclosure' };

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-prep-'));
    fs.chmodSync(rootDir, 0o700);
    notesDir = path.join(rootDir, 'notes');
    spoolDir = path.join(rootDir, 'spool');
    fs.mkdirSync(notesDir, { mode: 0o700 });
    fs.mkdirSync(spoolDir, { mode: 0o700 });
  });

  afterEach(() => {
    try {
      fs.rmSync(rootDir, { recursive: true, force: true });
    } catch (_) {}
  });

  function setupSpoolArtifact(reportId = 'rep-valid-1', reportScope = scope) {
    const report = validReport(reportScope.id, reportScope.kind);
    const envelope = validateLatestRecord({
      contract_version: 'keeper-report-latest-v1',
      scope: { id: reportScope.id, kind: reportScope.kind },
      status: 'saved',
      saved_at: '2026-11-01T12:00:00.000Z',
      ...(reportId === null ? {} : { report_id: reportId }),
      report
    }, reportScope);

    const artifactBytes = encodeReportArtifact(envelope);
    const artifactSha = crypto.createHash('sha256').update(artifactBytes).digest('hex');
    const artifactPath = path.join(spoolDir, 'artifact.bin');
    fs.writeFileSync(artifactPath, artifactBytes, { mode: 0o600 });
    fs.chmodSync(artifactPath, 0o600);

    const wireJson = JSON.stringify(envelope);
    const wireBytes = Buffer.from(wireJson, 'utf8');
    const wireSha = crypto.createHash('sha256').update(wireBytes).digest('hex');
    const wirePath = path.join(spoolDir, 'wire.json');
    fs.writeFileSync(wirePath, wireBytes, { mode: 0o600 });
    fs.chmodSync(wirePath, 0o600);

    const manifest = {
      scopeId: reportScope.id,
      reportId,
      savedAt: '2026-11-01T12:00:00.000Z',
      codec: 'keeper-report-v1',
      version: '1',
      artifact: {
        name: 'artifact.bin',
        size: artifactBytes.length,
        sha256: artifactSha
      },
      wire: {
        name: 'wire.json',
        size: wireBytes.length,
        sha256: wireSha
      }
    };

    return { manifest, envelope, artifactBytes, artifactPath };
  }

  test('normal valid roundtrip preserves complete JSON, Markdown, and leaves spool artifact unchanged', async () => {
    const { manifest, envelope, artifactBytes, artifactPath } = setupSpoolArtifact('rep-normal-1');
    const store = createReportLatestStore({ fs, path, notesDir });

    const published = await store.publishPrepared(scope, manifest, spoolDir, { reportId: 'rep-normal-1' });
    expect(published).toMatchObject({
      scope: { id: scope.id },
      report_id: 'rep-normal-1',
      status: 'saved'
    });

    const readBack = store.read(scope);
    expect(readBack.status).toBe('saved');
    expect(readBack.report_id).toBe('rep-normal-1');
    expect(readBack.report.markdown).toBe(envelope.report.markdown);
    expect(readBack.report.sections).toEqual(envelope.report.sections);

    // Verify source artifact bytes were read-only and unchanged
    const sourceAfter = fs.readFileSync(artifactPath);
    expect(sourceAfter).toEqual(artifactBytes);
  });

  test('forwards camelCase reportId and snake_case report_id aliases', async () => {
    const store = createReportLatestStore({ fs, path, notesDir });

    // 1. camelCase reportId
    const { manifest: m1 } = setupSpoolArtifact('rep-camel-1');
    const pub1 = await store.publishPrepared(scope, m1, spoolDir, { reportId: 'rep-camel-1' });
    expect(pub1.report_id).toBe('rep-camel-1');

    // 2. snake_case report_id alias
    const { manifest: m2 } = setupSpoolArtifact('rep-snake-2');
    const pub2 = await store.publishPrepared(scope, m2, spoolDir, { report_id: 'rep-snake-2' });
    expect(pub2.report_id).toBe('rep-snake-2');

    // 3. Omitted/null options: expectedReportId becomes null, accepting null manifest.reportId
    const { manifest: m3 } = setupSpoolArtifact(null);
    const pub3 = await store.publishPrepared(scope, m3, spoolDir);
    expect(pub3.report_id).toBeNull();
    expect(store.read(scope)).not.toHaveProperty('report_id');
    const pubNull = await store.publishPrepared(scope, m3, spoolDir, null);
    expect(pubNull.report_id).toBeNull();

    // 4. Mismatch in reportId fails closed without publishing
    const { manifest: m4 } = setupSpoolArtifact('rep-real-4');
    await expect(
      store.publishPrepared(scope, m4, spoolDir, { reportId: 'rep-different' })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('forwards store-level limits and explicit per-operation overrides, rejecting invalid limits', async () => {
    const storeWithLimits = createReportLatestStore({
      fs,
      path,
      notesDir,
      maxEncodedBytes: 10 * 1024 * 1024,
      maxDecodedBytes: 20 * 1024 * 1024
    });

    // 1. Explicit per-operation limits forwarded
    const { manifest: m1 } = setupSpoolArtifact('rep-limits-1');
    const pub1 = await storeWithLimits.publishPrepared(scope, m1, spoolDir, {
      reportId: 'rep-limits-1',
      maxEncodedBytes: 5 * 1024 * 1024,
      maxDecodedBytes: 15 * 1024 * 1024
    });
    expect(pub1.status).toBe('saved');

    // 2. Store-level defaults forwarded when options limits are undefined
    const { manifest: m2 } = setupSpoolArtifact('rep-limits-2');
    const pub2 = await storeWithLimits.publishPrepared(scope, m2, spoolDir, {
      reportId: 'rep-limits-2'
    });
    expect(pub2.status).toBe('saved');

    // 3. Reject invalid (zero or NaN) per-operation limits without fallback
    const { manifest: m3 } = setupSpoolArtifact('rep-limits-3');
    const priorFile = path.join(notesDir, scope.id, '.keeper-reports', 'latest.json');
    const priorBytes = fs.readFileSync(priorFile);
    await expect(storeWithLimits.publishPrepared(scope, m3, spoolDir, {
      reportId: 'rep-limits-3', maxEncodedBytes: m3.artifact.size - 1
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_TOO_LARGE' });
    await expect(storeWithLimits.publishPrepared(scope, m3, spoolDir, {
      reportId: 'rep-limits-3', maxDecodedBytes: m3.wire.size - 1
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_TOO_LARGE' });
    expect(fs.readFileSync(priorFile)).toEqual(priorBytes);
    const constrainedStore = createReportLatestStore({ fs, path, notesDir, maxEncodedBytes: 1 });
    await expect(constrainedStore.publishPrepared(scope, m3, spoolDir, { reportId: 'rep-limits-3' }))
      .rejects.toMatchObject({ code: 'REPORT_SAVE_TOO_LARGE' });
    await constrainedStore.publishPrepared(scope, m3, spoolDir, {
      reportId: 'rep-limits-3', maxEncodedBytes: m3.artifact.size + 1, maxDecodedBytes: m3.wire.size + 1
    });
    expect(storeWithLimits.read(scope).report_id).toBe('rep-limits-3');
    await expect(
      storeWithLimits.publishPrepared(scope, m3, spoolDir, {
        reportId: 'rep-limits-3',
        maxEncodedBytes: 0
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });

    await expect(
      storeWithLimits.publishPrepared(scope, m3, spoolDir, {
        reportId: 'rep-limits-3',
        maxDecodedBytes: NaN
      })
    ).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
  });

  test('beforeCommit callback is invoked synchronously and throws preserve prior destination bytes', async () => {
    const store = createReportLatestStore({ fs, path, notesDir });

    // Establish prior saved report
    const { manifest: initialManifest, envelope: initialEnvelope } = setupSpoolArtifact('rep-initial');
    await store.publishPrepared(scope, initialManifest, spoolDir, { reportId: 'rep-initial' });
    const initialRead = store.read(scope);
    expect(initialRead.report_id).toBe('rep-initial');

    // 1. Successful sync beforeCommit callback
    let syncCalled = false;
    const { manifest: mSuccess } = setupSpoolArtifact('rep-success');
    await store.publishPrepared(scope, mSuccess, spoolDir, {
      reportId: 'rep-success',
      beforeCommit: () => {
        syncCalled = true;
        expect(store.read(scope).report_id).toBe('rep-initial');
      }
    });
    expect(syncCalled).toBe(true);
    expect(store.read(scope).report_id).toBe('rep-success');
    const priorFile = path.join(notesDir, scope.id, '.keeper-reports', 'latest.json');
    const priorBytes = fs.readFileSync(priorFile);

    // 2. Throwing beforeCommit callback aborts and preserves prior bytes
    const { manifest: mFail } = setupSpoolArtifact('rep-failed');
    await expect(
      store.publishPrepared(scope, mFail, spoolDir, {
        reportId: 'rep-failed',
        beforeCommit: () => {
          throw Object.assign(new Error('Restore fence active'), { code: 'REPORT_RESTORE_BLOCKED' });
        }
      })
    ).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });

    // Prior bytes preserved exactly
    const afterAbortRead = store.read(scope);
    expect(afterAbortRead.report_id).toBe('rep-success');
    expect(afterAbortRead.report.markdown).toBe(initialEnvelope.report.markdown);
    expect(fs.readFileSync(priorFile)).toEqual(priorBytes);
  });

  test('rejects invalid scope before calling publisher', async () => {
    const store = createReportLatestStore({ fs, path, notesDir });
    const { manifest } = setupSpoolArtifact('rep-scope-err');

    await expect(
      store.publishPrepared({ id: '../traversal', kind: 'enclosure' }, manifest, spoolDir)
    ).rejects.toMatchObject({ code: 'REPORT_SCOPE_INVALID' });

    await expect(
      store.publishPrepared({ id: 'valid-id', kind: 'invalid-kind' }, manifest, spoolDir)
    ).rejects.toMatchObject({ code: 'REPORT_SCOPE_INVALID' });
  });
});

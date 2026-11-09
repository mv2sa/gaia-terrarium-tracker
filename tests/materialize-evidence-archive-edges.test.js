'use strict';

const fs = require('fs');
const path = require('path');
const {
  materializeRestoration,
  runPreviewValidation
} = require('../lib/backup-recovery/materialize');
const { normalizeRecoveryLimits } = require('../lib/backup-recovery/resources');
const { createMinimalCaptureFixture } = require('./helpers/backup-recovery-minimal-fixture');
const {
  LIMITS_INPUT,
  createSandbox,
  createTestApplyContextFactory,
  runPreviewHelper,
  makeMaterializeArgs,
  runEdgePreview
} = require('./helpers/backup-recovery-job-faults');
const { writeRestoreJobRecord, restoreJobPaths } = require('../lib/restore-jobs');
const { TARGET_LEDGER_FILENAME } = require('../lib/sensor-recovery-paths');

const tempRoots = [];
afterEach(() => tempRoots.splice(0).forEach(r => fs.rmSync(r, { recursive: true, force: true })));

jest.setTimeout(60000);

describe('restore materialization evidence tampering, DLA failure, output closures, and archive cleanup', () => {
  // 1. Evidence tampering on resume: interrupt first to get evidence files written
  test('validates evidence tampering on resume after interrupted materialization', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const { factory } = createTestApplyContextFactory();

    const tm = await runEdgePreview(fixture, base, 'tamper', limits);
    const tmJobId = '33333333-4444-4555-8666-777777777777';
    let stopAtContinuity = true;
    const checkStop = phase => {
      tm.op.check();
      if (stopAtContinuity && phase === 'before-continuity-mutation') {
        stopAtContinuity = false;
        throw Object.assign(new Error('stop at continuity'), { code: 'ABORT_ERR' });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, tm.dest, tm.prev, tm.store, tm.op, tm.prot, factory, {
      jobId: tmJobId, check: checkStop
    }))).rejects.toThrow('stop at continuity');

    const evidenceFile = path.join(tm.dest, 'evergreen-installation-state', 'recovery-evidence', 'backup-manifest.json');
    fs.writeFileSync(evidenceFile, 'tampered-evidence-bytes', { mode: 0o600 });
    await expect(materializeRestoration(makeMaterializeArgs(fixture, tm.dest, tm.prev, tm.store, tm.op, tm.prot, factory, {
      jobId: tmJobId
    }))).rejects.toMatchObject({ code: 'RESTORE_EVIDENCE_MISMATCH' });
    tm.op.cleanup();
  });

  // 2. Output closure: rogue entry in installation-state
  test('validates output closure with rogue entry in installation-state', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const { factory } = createTestApplyContextFactory();

    const cl = await runEdgePreview(fixture, base, 'closure', limits);
    const addRogueStateCheck = phase => {
      cl.op.check();
      if (phase === 'before-category-publish') {
        fs.writeFileSync(path.join(cl.dest, 'evergreen-installation-state', 'rogue.json'), '{}', { mode: 0o600 });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, cl.dest, cl.prev, cl.store, cl.op, cl.prot, factory, {
      check: addRogueStateCheck
    }))).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH' });
    cl.op.cleanup();
  });

  // 3. Sensor-history contains unowned recovery entry on ensureOutputRoots (resumed job)
  test('validates resumed job rejection when sensor-history contains unowned recovery entry on ensureOutputRoots', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const { factory } = createTestApplyContextFactory();

    const hi = await runEdgePreview(fixture, base, 'history', limits);
    const resumeHistoryJobId = 'bbbbbbbb-2222-4ccc-8ddd-eeeeeeeeeeee';
    const resumeHistoryPaths = restoreJobPaths(hi.store, resumeHistoryJobId);
    writeRestoreJobRecord(resumeHistoryPaths.recordPath, { id: resumeHistoryJobId, createdAt: Date.now(), status: 'interrupted' });
    const rogueHistoryDir = path.join(hi.dest, 'sensor-history');
    fs.mkdirSync(rogueHistoryDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(rogueHistoryDir, 'unowned-recovery-entry'), { mode: 0o700 });
    await expect(materializeRestoration(makeMaterializeArgs(fixture, hi.dest, hi.prev, hi.store, hi.op, hi.prot, factory, {
      jobId: resumeHistoryJobId
    }))).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CONFLICT' });
    hi.op.cleanup();
  });

  // 4. Output closure: sensor-history contains extra entry at closure verification
  test('validates output closure when sensor-history contains extra entry at closure verification', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const { factory } = createTestApplyContextFactory();

    const ch = await runEdgePreview(fixture, base, 'cl-hist', limits);
    const addRogueHistoryCheck = phase => {
      ch.op.check();
      if (phase === 'before-category-publish') {
        fs.mkdirSync(path.join(ch.dest, 'sensor-history', 'extra-rogue'), { recursive: true, mode: 0o700 });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, ch.dest, ch.prev, ch.store, ch.op, ch.prot, factory, {
      check: addRogueHistoryCheck
    }))).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH' });
    ch.op.cleanup();
  });

  // 5. Output closure: recovery-evidence contains rogue entry
  test('validates output closure when recovery-evidence contains rogue entry', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const { factory } = createTestApplyContextFactory();

    const ce = await runEdgePreview(fixture, base, 'cl-ev', limits);
    const addRogueEvCheck = phase => {
      ce.op.check();
      if (phase === 'before-category-publish') {
        fs.writeFileSync(path.join(ce.dest, 'evergreen-installation-state', 'recovery-evidence', 'rogue.json'), '{}', { mode: 0o600 });
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, ce.dest, ce.prev, ce.store, ce.op, ce.prot, factory, {
      check: addRogueEvCheck
    }))).rejects.toMatchObject({ code: 'RESTORE_OUTPUT_CLOSURE_MISMATCH' });
    ce.op.cleanup();
  });

  // 6. Managed DLA ledger inspection failure (RESTORE_DLA_RESULT_INVALID - line 656)
  test('validates managed DLA ledger inspection failure with inaccessible ledger', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);
    const { factory } = createTestApplyContextFactory();

    const dl = await runEdgePreview(fixture, base, 'dla-inacc', limits);
    let ledgerLstats = 0;
    const fsDlaInaccessible = {
      ...fs,
      lstatSync: (target, opts) => {
        if (typeof target === 'string' && target.endsWith(TARGET_LEDGER_FILENAME)) {
          ledgerLstats++;
          if (ledgerLstats === 34) {
            const err = new Error('permission denied');
            err.code = 'EACCES';
            throw err;
          }
        }
        return fs.lstatSync(target, opts);
      }
    };
    await expect(materializeRestoration(makeMaterializeArgs(fixture, dl.dest, dl.prev, dl.store, dl.op, dl.prot, factory, {
      fsImpl: fsDlaInaccessible
    }))).rejects.toMatchObject({ code: 'RESTORE_DLA_RESULT_INVALID' });
    dl.op.cleanup();
  });

  // 7. Preview failure while zip exists does not release non-existent zip (branch 163 arm 1)
  test('validates preview failure while zip exists does not release non-existent zip', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);

    const pf = await runEdgePreview(fixture, base, 'prevfail', limits);
    fs.writeFileSync(path.join(pf.op.dir, 'preview-notes'), 'blocking-file', { mode: 0o400 });
    await expect(runPreviewValidation({
      point: fixture.point, extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      destinationRoot: pf.dest, limits, protectedPaths: pf.prot, operationContext: pf.op,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection
    })).rejects.toBeDefined();
    pf.op.cleanup();
  });

  // 8. Preview failure before zip exists releases zip reservation (Stmt 549 & branch 163 arm 0)
  test('validates preview failure before zip exists releases zip reservation', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);

    const pz = await runEdgePreview(fixture, base, 'prev-zip-rel', limits);
    const checkZipFailInPreview = phase => {
      pz.op.check();
      if (phase === 'zip-chunk') throw new Error('fail during portable zip build in preview');
    };
    await expect(runPreviewValidation({
      point: fixture.point, extractedAppDir: fixture.appStagingDir, extractedMediaDir: fixture.mediaStagingDir,
      destinationRoot: pz.dest, limits, protectedPaths: pz.prot, operationContext: pz.op,
      appInspection: fixture.appInspection, mediaInspection: fixture.mediaInspection,
      check: checkZipFailInPreview
    })).rejects.toThrow('fail during portable zip build in preview');
    pz.op.cleanup();
  });

  // 9. removeArchiveFile unsafe mode (RESTORE_ARCHIVE_UNSAFE)
  test('validates removeArchiveFile unsafe mode failure', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);

    const ru = await runEdgePreview(fixture, base, 'rem-unsafe', limits);
    let previewZipLstat = 0;
    const fsUnsafeZip = {
      ...fs,
      lstatSync: (target, opts) => {
        const real = fs.lstatSync(target, opts);
        if (typeof target === 'string' && target.endsWith('restore-preview.zip')) {
          previewZipLstat++;
          if (previewZipLstat === 1) {
            return new Proxy(real, {
              get(t, prop) {
                if (prop === 'mode') return 0o100644n;
                const val = Reflect.get(t, prop);
                return typeof val === 'function' ? val.bind(t) : val;
              }
            });
          }
        }
        return real;
      }
    };
    await expect(runPreviewHelper(fixture, ru.dest, ru.op, ru.prot, { fsImpl: fsUnsafeZip }))
      .rejects.toMatchObject({ code: 'RESTORE_ARCHIVE_UNSAFE' });
    ru.op.cleanup();
  });

  // 10. removeArchiveFile changed before cleanup (RESTORE_ARCHIVE_CHANGED)
  test('validates removeArchiveFile changed before cleanup failure', async () => {
    const base = createSandbox(tempRoots);
    const fixture = await createMinimalCaptureFixture(base, LIMITS_INPUT);
    const limits = normalizeRecoveryLimits(LIMITS_INPUT);

    const rc = await runEdgePreview(fixture, base, 'rem-chg', limits);
    let previewZipLstats2 = 0;
    const fsChgZip = {
      ...fs,
      lstatSync: (target, opts) => {
        const real = fs.lstatSync(target, opts);
        if (typeof target === 'string' && target.endsWith('restore-preview.zip')) {
          previewZipLstats2++;
          if (previewZipLstats2 === 4) {
            return new Proxy(real, {
              get(t, prop) {
                if (prop === 'ino') return 999999999n;
                const val = Reflect.get(t, prop);
                return typeof val === 'function' ? val.bind(t) : val;
              }
            });
          }
        }
        return real;
      }
    };
    await expect(runPreviewHelper(fixture, rc.dest, rc.op, rc.prot, { fsImpl: fsChgZip }))
      .rejects.toMatchObject({ code: 'RESTORE_ARCHIVE_CHANGED' });
    rc.op.cleanup();
  });
});

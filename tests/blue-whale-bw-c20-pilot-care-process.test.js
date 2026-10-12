'use strict';

// BW-C20 Phase 2B care process vertical. PART C drives the existing 3-phase
// worker (p1/p2/p3) with a real care-enabled component lifecycle; PART D injects
// real native process faults at actual boundaries and asserts the exact byte
// residue plus that a dead process cannot finish an uncertain append. No owner,
// witness, receipt or native writer is fabricated.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { careBody, UUID, createCareHistoryStore, scopeKeyFor } = require('./helpers/bw-c20-care-fixtures');

const worker = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');
const TID = 'forest-1';

function spawnWorker(phase, configFile, root) {
  return spawnSync(process.execPath, [worker, phase, configFile], {
    cwd: root,
    encoding: 'utf8',
    timeout: 240000,
    env: {
      PATH: process.env.PATH, NODE_PATH: process.env.NODE_PATH, TMPDIR: process.env.TMPDIR, NODE_ENV: 'test'
    }
  });
}

describe('BW-C20 Phase 2B care process vertical', () => {
  let root;
  afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

  test('PART C: p1/p2/p3 care-enabled worker runs a C1 native record, a cold C2 correction+replay and an idle C3', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-proc-'));
    fs.chmodSync(root, 0o700);
    const config = {
      care: true, terrariumId: TID, authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'), simulated: true
    };
    const cfg = phase => { const f = path.join(root, `${phase}.json`); fs.writeFileSync(f, JSON.stringify(config), { mode: 0o600 }); return f; };

    const p1 = spawnWorker('p1', cfg('p1'), root);
    expect(p1.status).toBe(0);
    const first = JSON.parse(p1.stdout.trim().split('\n').pop());
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.denyPaths = [path.join(config.dbDir, 'sensor-authority.db'), path.join(config.filesRoot, 'N'),
      path.join(config.filesRoot, 'T'), path.join(config.filesRoot, 'R'), path.join(config.filesRoot, 'pilot-journal'),
      config.authorityRoot, config.stagingRoot];

    const pubsPath = path.join(config.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
    const c1Pubs = fs.readFileSync(pubsPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const c1Care = c1Pubs.filter(p => p.kind === 'care_append');
    expect(c1Care).toHaveLength(1);
    expect(c1Care[0].root).toBe('N');
    expect(c1Care[0].path).toBe(`${TID}/care/resident-weights.jsonl`);
    expect(BigInt(c1Care[0].sourceRange.to)).toBeGreaterThan(BigInt(c1Care[0].sourceRange.from));

    const p2 = spawnWorker('p2', cfg('p2'), root);
    if (p2.status !== 0) throw new Error(`care P2 failed: ${p2.stderr}`);
    const second = JSON.parse(p2.stdout.trim().split('\n').pop());
    expect(second.comparisonResult.typedBytesMatched).toBe(true);
    expect(second.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);

    const ledger = fs.readFileSync(path.join(config.filesRoot, 'N', TID, 'care', 'resident-weights.jsonl'), 'utf8')
      .trim().split('\n').map(l => JSON.parse(l));
    expect(ledger.some(e => e.record_id.endsWith('c002') && e.corrects && e.corrects.endsWith('c000'))).toBe(true);
    const allPubs = fs.readFileSync(pubsPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    // The replay wrote no additional care publication.
    expect(allPubs.filter(p => p.kind === 'care_append' && p.transactionId.endsWith('c002'))).toHaveLength(1);

    config.expectedBaseSha256 = second.c2CutSha256;
    const p3 = spawnWorker('p3', cfg('p3'), root);
    if (p3.status !== 0) throw new Error(`care P3 failed: ${p3.stderr}`);
    expect(JSON.parse(p3.stdout.trim().split('\n').pop()).isIdle).toBe(true);
  }, 300000);

  test.each(['after_prepared', 'short_write', 'before_file_sync', 'after_file_sync', 'before_parent_sync',
    'after_parent_sync', 'after_settle_before_publication', 'after_publication_before_current'])(
    'PART D: a real native process fault at %s leaves exact residue and a dead process cannot finish',
    (point) => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-fault-'));
      fs.chmodSync(root, 0o700);
      const config = {
        care: true, terrariumId: TID, authorityRoot: path.join(root, 'authority'),
        dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
        controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'), simulated: true
      };
      const cfg = phase => { const f = path.join(root, `${phase}.json`); fs.writeFileSync(f, JSON.stringify(config), { mode: 0o600 }); return f; };

      const p1 = spawnWorker('p1', cfg('p1'), root);
      if (p1.status !== 0) throw new Error(`care P1 failed: ${p1.stderr}`);
      config.trustedPin = JSON.parse(p1.stdout.trim().split('\n').pop()).trustedPin;

      const ledgerPath = path.join(config.filesRoot, 'N', TID, 'care', 'resident-weights.jsonl');
      const c1Bytes = fs.readFileSync(ledgerPath);
      const baselineOwnerPath = path.join(config.filesRoot, 'N', TID,
        'enclosure_baseline.json.mutation-lock', 'owner.json');
      const publisherOwnerPath = path.join(config.filesRoot, 'pilot-journal', '.publisher.lock');

      const faultConfig = {
        authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, terrariumId: TID,
        residentId: `resident-${TID}-active`, careFaultPoint: point,
        body: careBody({ operationId: UUID(400), contextEpoch: '0'.repeat(64), value: '520', date: '2026-10-03' })
      };
      const faultFile = path.join(root, `fault-${point}.json`);
      fs.writeFileSync(faultFile, JSON.stringify(faultConfig), { mode: 0o600 });
      const res = spawnWorker('care-fault', faultFile, root);

      expect(res.status).toBe(42);
      const crashed = JSON.parse(res.stdout.trim().split('\n').pop());
      expect(crashed.isDead).toBe(true);
      expect(crashed.point).toBe(point);
      expect(crashed.pid).toBeGreaterThan(0);
      expect(() => process.kill(crashed.pid, 0)).toThrow();
      if (point === 'short_write') {
        expect(crashed.bytesWritten).toBeGreaterThan(0);
        expect(crashed.bytesWritten).toBeLessThan(crashed.requested);
        expect(crashed.metrics.writeSyncBytes).toBe(crashed.bytesWritten);
        expect(crashed.metrics.writeBytes).toBe(crashed.bytesWritten);
        expect(crashed.metrics.nativeBufferBytes).toBeGreaterThan(crashed.bytesWritten);
      }
      if (point === 'before_file_sync') {
        expect(crashed.metrics.fileFsyncCount).toBe(0);
        expect(crashed.metrics.parentFsyncCount).toBe(0);
      }
      if (point === 'after_file_sync') {
        expect(crashed.metrics.fileFsyncCount).toBe(1);
        expect(crashed.metrics.parentFsyncCount).toBe(0);
      }
      if (point === 'before_parent_sync') {
        expect(crashed.metrics.fileFsyncCount).toBe(1);
        expect(crashed.metrics.parentFsyncCount).toBe(0);
      }
      if (point === 'after_parent_sync') {
        expect(crashed.metrics.fileFsyncCount).toBe(1);
        expect(crashed.metrics.parentFsyncCount).toBe(1);
      }

      // Exact byte residue: the C1 bytes are a preserved prefix, and for a completed
      // native write the residue is EXACTLY the C1 bytes plus the protected suffix.
      const after = fs.readFileSync(ledgerPath);
      const baselineOwnerBefore = fs.readFileSync(baselineOwnerPath);
      const publisherOwnerBefore = fs.readFileSync(publisherOwnerPath);
      expect(after.subarray(0, c1Bytes.length).equals(c1Bytes)).toBe(true);
      const store = createCareHistoryStore({ root: path.join(config.authorityRoot, 'care-history') });
      const scopeKey = scopeKeyFor(TID, ledgerPath);
      const chain = store.verifyChain({ scopeKey });
      // C1 wrote one care suffix; the fault wrote a second protected suffix.
      expect(chain.suffixCount).toBe(2);
      if (point === 'after_prepared') {
        expect(after.length).toBe(c1Bytes.length); // protected suffix exists but is unpublished
      } else {
        const suffixes = store.readAll({ scopeKey }).suffixes;
        const faultSuffix = suffixes[suffixes.length - 1].bytes;
        if (point === 'short_write') {
          const partial = after.subarray(c1Bytes.length);
          expect(partial.length).toBeGreaterThan(0);
          expect(partial.length).toBeLessThan(faultSuffix.length);
          expect(partial.equals(faultSuffix.subarray(0, partial.length))).toBe(true);
        } else {
          expect(after.equals(Buffer.concat([c1Bytes, faultSuffix]))).toBe(true);
        }
      }

      // A dead process cannot finish an uncertain append: cold bootstrap refuses.
      const inspectConfig = { authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, terrariumId: TID };
      const inspectFile = path.join(root, `inspect-${point}.json`);
      fs.writeFileSync(inspectFile, JSON.stringify(inspectConfig), { mode: 0o600 });
      const inspect = spawnWorker('care-inspect', inspectFile, root);
      if (inspect.status !== 0) throw new Error(`care inspect failed: ${inspect.stderr}`);
      const state = JSON.parse(inspect.stdout.trim().split('\n').pop());
      expect(state).toMatchObject({
        blockedCode: 'CARE_CUSTODY_REFUSED',
        blockedReason: 'PENDING_UNCERTAIN_APPEND'
      });
      expect(Buffer.compare(fs.readFileSync(ledgerPath), after)).toBe(0);
      expect(fs.readFileSync(baselineOwnerPath).equals(baselineOwnerBefore)).toBe(true);
      expect(fs.readFileSync(publisherOwnerPath).equals(publisherOwnerBefore)).toBe(true);
    }, 180000);

  test('PART B: a source-ahead care ledger makes a cold consumer refuse before effects', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-ahead-'));
    fs.chmodSync(root, 0o700);
    const config = {
      care: true, terrariumId: TID, authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'), simulated: true
    };
    const cfg = phase => { const f = path.join(root, `${phase}.json`); fs.writeFileSync(f, JSON.stringify(config), { mode: 0o600 }); return f; };
    const p1 = spawnWorker('p1', cfg('p1'), root);
    if (p1.status !== 0) throw new Error(`care P1 failed: ${p1.stderr}`);
    config.trustedPin = JSON.parse(p1.stdout.trim().split('\n').pop()).trustedPin;

    const ledgerPath = path.join(config.filesRoot, 'N', TID, 'care', 'resident-weights.jsonl');
    const ahead = fs.readFileSync(ledgerPath);
    fs.appendFileSync(ledgerPath, '{"foreign":"ahead"}\n');
    const tampered = fs.readFileSync(ledgerPath);

    const inspectFile = path.join(root, 'inspect-ahead.json');
    fs.writeFileSync(inspectFile, JSON.stringify({ authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, terrariumId: TID }), { mode: 0o600 });
    const inspect = spawnWorker('care-inspect', inspectFile, root);
    if (inspect.status !== 0) throw new Error(`care inspect failed: ${inspect.stderr}`);
    const state = JSON.parse(inspect.stdout.trim().split('\n').pop());
    expect(state).toMatchObject({
      blockedCode: 'CARE_AUTHORITY_REFUSED',
      blockedReason: 'HISTORY_SOURCE_SIZE_MISMATCH'
    });
    // The tampered source is preserved verbatim (no repair, no truncation).
    expect(Buffer.compare(fs.readFileSync(ledgerPath), tampered)).toBe(0);
    expect(ahead.length).toBeLessThan(tampered.length);
  }, 180000);

  test('PART D: a before-prepare crash leaves no append and cold refuses its stale baseline owner', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-fault-'));
    fs.chmodSync(root, 0o700);
    const config = {
      care: true, terrariumId: TID, authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'), simulated: true
    };
    const cfg = phase => { const f = path.join(root, `${phase}.json`); fs.writeFileSync(f, JSON.stringify(config), { mode: 0o600 }); return f; };
    const p1 = spawnWorker('p1', cfg('p1'), root);
    if (p1.status !== 0) throw new Error(`care P1 failed: ${p1.stderr}`);
    config.trustedPin = JSON.parse(p1.stdout.trim().split('\n').pop()).trustedPin;
    const ledgerPath = path.join(config.filesRoot, 'N', TID, 'care', 'resident-weights.jsonl');
    const c1Bytes = fs.readFileSync(ledgerPath);

    const faultFile = path.join(root, 'fault-before_prepare.json');
    fs.writeFileSync(faultFile, JSON.stringify({
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, terrariumId: TID,
      residentId: `resident-${TID}-active`, careFaultPoint: 'before_prepare',
      body: careBody({ operationId: UUID(410), contextEpoch: '0'.repeat(64), value: '520', date: '2026-10-03' })
    }), { mode: 0o600 });
    const res = spawnWorker('care-fault', faultFile, root);
    expect(res.status).toBe(42);
    expect(JSON.parse(res.stdout.trim().split('\n').pop()).point).toBe('before_prepare');

    // No native effect: the source is unchanged, no protected suffix was written.
    expect(Buffer.compare(fs.readFileSync(ledgerPath), c1Bytes)).toBe(0);
    const store = createCareHistoryStore({ root: path.join(config.authorityRoot, 'care-history') });
    expect(store.verifyChain({ scopeKey: scopeKeyFor(TID, ledgerPath) }).suffixCount).toBe(1);
    const authorityDb = new Database(path.join(config.authorityRoot, 'authority.db'), { fileMustExist: true, readonly: true });
    try {
      expect(authorityDb.prepare('SELECT value FROM authority_meta WHERE key=?').get('care-custody-pending-v1')).toBeUndefined();
    } finally { authorityDb.close(); }
    const inspectFile = path.join(root, 'inspect-before_prepare.json');
    fs.writeFileSync(inspectFile, JSON.stringify({ authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, terrariumId: TID }), { mode: 0o600 });
    const inspect = spawnWorker('care-inspect', inspectFile, root);
    if (inspect.status !== 0) throw new Error(`care inspect failed: ${inspect.stderr}`);
    const state = JSON.parse(inspect.stdout.trim().split('\n').pop());
    // The source has no appended bytes or new history suffix. The exited process
    // left its real baseline lock directory, so a cold file walk can refuse that
    // residue without misclassifying it as a care append/pending record.
    expect(state).toMatchObject({
      blockedCode: 'CARE_READ_ADMISSION_REFUSED',
      blockedReason: 'BASELINE_LOCK_BUSY'
    });
  }, 180000);

  test('PART D: pre-seal crash leaves a completed but unsealed care tail and cold refuses it', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-care-preseal-'));
    fs.chmodSync(root, 0o700);
    const config = {
      care: true, terrariumId: TID, authorityRoot: path.join(root, 'authority'),
      dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
      controlRoot: path.join(root, 'control'), comparisonRoot: path.join(root, 'comparison'), simulated: true
    };
    const cfg = phase => { const f = path.join(root, `${phase}.json`); fs.writeFileSync(f, JSON.stringify(config), { mode: 0o600 }); return f; };
    const p1 = spawnWorker('p1', cfg('p1'), root);
    if (p1.status !== 0) throw new Error(`care P1 failed: ${p1.stderr}`);
    const first = JSON.parse(p1.stdout.trim().split('\n').pop());
    config.trustedPin = first.trustedPin;
    config.expectedBaseSha256 = first.c1CutSha256;
    config.careFaultPoint = 'pre_seal';
    const ledgerPath = path.join(config.filesRoot, 'N', TID, 'care', 'resident-weights.jsonl');
    const c1Bytes = fs.readFileSync(ledgerPath);
    const p2 = spawnWorker('p2', cfg('p2'), root);
    expect(p2.status).toBe(42);
    const crashed = JSON.parse(p2.stdout.trim().split('\n').pop());
    expect(crashed.point).toBe('pre_seal');
    expect(() => process.kill(crashed.pid, 0)).toThrow();

    // Cold stage/bootstrap refuses the already-published but not-yet-sealed tail;
    // care source/history/publication bytes are preserved exactly.
    const before = fs.readFileSync(ledgerPath);
    expect(before.subarray(0, c1Bytes.length).equals(c1Bytes)).toBe(true);
    const history = createCareHistoryStore({ root: path.join(config.authorityRoot, 'care-history') });
    const chain = history.verifyChain({ scopeKey: scopeKeyFor(TID, ledgerPath) });
    expect(chain.bytes.equals(before)).toBe(true);
    const inspectFile = path.join(root, 'inspect-preseal.json');
    fs.writeFileSync(inspectFile, JSON.stringify({ authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, terrariumId: TID }), { mode: 0o600 });
    const inspect = spawnWorker('care-inspect', inspectFile, root);
    if (inspect.status !== 0) throw new Error(`pre-seal cold inspection failed: ${inspect.stderr}`);
    const state = JSON.parse(inspect.stdout.trim().split('\n').pop());
    expect(state).toMatchObject({
      blockedCode: 'CARE_AUTHORITY_REFUSED',
      blockedReason: 'PUBLICATION_TIP_AHEAD_OF_SEALED_CUT'
    });
    expect(Buffer.compare(fs.readFileSync(ledgerPath), before)).toBe(0);
  }, 240000);
});

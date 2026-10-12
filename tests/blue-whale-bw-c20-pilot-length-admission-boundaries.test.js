'use strict';

// Consolidated Gate 2 admission regressions for source transactions, genuine
// native operation-ID ownership, signed inventory bytes, and every ledger pair.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { createEnrolledLengthFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-fixtures');
const { createCareHistoryStore } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-history');
const { computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { validateBoundSource } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-source');
const { createCostProfileService } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-cost-fixtures');
const { setCareProtocolTestFault } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-authority-protocol');

const TID = 'length-admission';
const id = suffix => `00000000-0000-4000-8000-00000000${suffix}`;
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const collision = expect.objectContaining({ code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_OPERATION_ID_CONFLICT' });

describe('BW-C20 v8 mixed-care admission boundaries', () => {
  let scratchRoot;
  let fixture;

  async function makeFixture(prefix = 'bw-length-admission-') {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(scratchRoot, 0o700);
    fixture = await createEnrolledLengthFixture({ scratchRoot, terrariumId: TID });
    return fixture;
  }

  function paths(fx = fixture) {
    return {
      weight: fx.weightPath,
      length: fx.lengthPath,
      baselineLock: path.join(fx.fileFixture.roots.N, fx.terrariumId,
        'enclosure_baseline.json.mutation-lock'),
      publication: path.join(fx.fileFixture.journalRoot, 'publications', 'publications.jsonl'),
      intents: path.join(fx.fileFixture.journalRoot, 'intents')
    };
  }

  function historySnapshot(fx, sourcePath) {
    const scopeKey = `${fx.terrariumId}__${sha256(Buffer.from(sourcePath, 'utf8'))}`;
    const value = createCareHistoryStore({ root: path.join(fx.authorityRoot, 'care-history') }).readAll({ scopeKey });
    return { suffixCount: value.suffixes.length,
      bytes: Buffer.concat([value.initial.bytes, ...value.suffixes.map(item => item.bytes)]) };
  }

  function treeSnapshot(directory) {
    const result = {};
    const walk = (current, relative = '') => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const key = relative ? `${relative}/${entry.name}` : entry.name;
        const full = path.join(current, entry.name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) result[key] = { symlink: fs.readlinkSync(full) };
        else if (entry.isDirectory()) { result[`${key}/`] = 'directory'; walk(full, key); }
        else if (entry.isFile()) result[key] = fs.readFileSync(full);
      }
    };
    walk(directory);
    return result;
  }

  function snapshot(fx = fixture) {
    const p = paths(fx);
    const cohort = fx.source.fileCohort;
    return {
      weight: fs.readFileSync(p.weight), length: fs.readFileSync(p.length),
      weightHistory: historySnapshot(fx, p.weight), lengthHistory: historySnapshot(fx, p.length),
      current: cohort.careCustody()?.current ?? null, pending: cohort.careCustody()?.pending ?? null,
      cursor: cohort.cursor(), head: fx.authority.readHead(),
      publications: fs.existsSync(p.publication) ? fs.readFileSync(p.publication) : Buffer.alloc(0),
      intents: treeSnapshot(p.intents), filesN: treeSnapshot(fx.fileFixture.roots.N),
      filesR: treeSnapshot(fx.fileFixture.roots.R)
    };
  }

  function expectUnchanged(before, after) { expect(after).toEqual(before); }

  function request(fx, family, operationId = id('c710')) {
    const context_epoch = fx.fileFixture.registry.contexts[fx.terrariumId];
    return family === 'length'
      ? { workflow: 'length_record', terrariumId: fx.terrariumId, residentId: fx.residentActive, recordId: null,
        body: { operation_id: operationId, context_epoch, measurement_type: 'svl', measurement_label: null,
          source_value: '122.25', source_unit: 'mm', measured_date: '2026-10-03' } }
      : { workflow: 'weight_record', terrariumId: fx.terrariumId, residentId: fx.residentActive, recordId: null,
        body: { operation_id: operationId, context_epoch, source_value: '525', source_unit: 'g',
          measured_date: '2026-10-03' } };
  }

  afterEach(() => {
    jest.restoreAllMocks();
    try { fixture?.cleanup(); } catch (_) {}
    if (scratchRoot && fs.existsSync(scratchRoot)) fs.rmSync(scratchRoot, { recursive: true, force: true });
    fixture = null;
    scratchRoot = null;
  });

  test.each(['weight', 'length'])('a source BEGIN before native FIFO reservation (%s writer) refuses before baseline acquisition', async family => {
    const fx = await makeFixture();
    const cohort = fx.source.fileCohort;
    const before = snapshot(fx);
    const baselineLock = paths(fx).baselineLock;
    const eventsBefore = structuredClone(cohort.costs.careCustody.lockEvents);
    const acquisitionsDuringTransaction = [];
    const nativeMkdir = fs.mkdirSync;
    const spy = jest.spyOn(fs, 'mkdirSync').mockImplementation((target, ...args) => {
      if (path.resolve(String(target)) === baselineLock && fx.dbFixture.db.inTransaction) {
        acquisitionsDuringTransaction.push(String(target));
      }
      return nativeMkdir(target, ...args);
    });
    fx.dbFixture.db.exec('BEGIN IMMEDIATE');
    try {
      await expect(cohort.appendCare(request(fx, family))).rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(acquisitionsDuringTransaction).toEqual([]);
      expect(cohort.costs.careCustody.lockEvents).toEqual(eventsBefore);
      expect(fs.existsSync(baselineLock)).toBe(false);
      expectUnchanged(before, snapshot(fx));
      expect(fx.dbFixture.db.inTransaction).toBe(true);
    } finally {
      spy.mockRestore();
      if (fx.dbFixture.db.inTransaction) fx.dbFixture.db.exec('ROLLBACK');
    }
  });

  test('an active authority BEGIN is detected through the private transaction boundary without exposing its DB handle', async () => {
    const fx = await makeFixture();
    const cohort = fx.source.fileCohort;
    const before = snapshot(fx);
    const baselineLock = paths(fx).baselineLock;
    const eventsBefore = structuredClone(cohort.costs.careCustody.lockEvents);
    setCareProtocolTestFault(point => point === 'before_source_transaction_guard'
      ? 'open-authority-transaction-for-guard-test' : undefined);
    try {
      await expect(cohort.appendCare(request(fx, 'length', id('c716'))))
        .rejects.toMatchObject({ code: 'AUTHORITY_TRANSACTION_ACTIVE' });
      expect(fs.existsSync(baselineLock)).toBe(false);
      expect(cohort.costs.careCustody.lockEvents).toEqual(eventsBefore);
      expectUnchanged(before, snapshot(fx));
    } finally { setCareProtocolTestFault(null); }
  });

  test('a source BEGIN after synchronous FIFO reservation refuses before the first baseline attempt', async () => {
    const fx = await makeFixture();
    const cohort = fx.source.fileCohort;
    const before = snapshot(fx);
    const baselineLock = paths(fx).baselineLock;
    const eventsBefore = structuredClone(cohort.costs.careCustody.lockEvents);
    const attemptsDuringTransaction = [];
    const nativeMkdir = fs.mkdirSync;
    const spy = jest.spyOn(fs, 'mkdirSync').mockImplementation((target, ...args) => {
      if (path.resolve(String(target)) === baselineLock && fx.dbFixture.db.inTransaction) {
        attemptsDuringTransaction.push(String(target));
      }
      return nativeMkdir(target, ...args);
    });
    const operation = cohort.appendCare(request(fx, 'length', id('c711')));
    expect(cohort.isQuiescent()).toBe(false);
    fx.dbFixture.db.exec('BEGIN IMMEDIATE');
    try {
      await expect(operation).rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(attemptsDuringTransaction).toEqual([]);
      expect(cohort.costs.careCustody.lockEvents).toEqual(eventsBefore);
      expect(fs.existsSync(baselineLock)).toBe(false);
      expectUnchanged(before, snapshot(fx));
    } finally {
      spy.mockRestore();
      if (fx.dbFixture.db.inTransaction) fx.dbFixture.db.exec('ROLLBACK');
    }
  });

  test('a source BEGIN while baseline acquisition retries refuses before the next filesystem attempt', async () => {
    const fx = await makeFixture();
    const cohort = fx.source.fileCohort;
    const baselineLock = paths(fx).baselineLock;
    let release;
    let acquired;
    const ready = new Promise(resolve => { acquired = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const holder = withFileMutationLock(baselineLock, async () => { acquired(); await held; }, { fsImpl: fs });
    await ready;
    const ownerBefore = fs.readFileSync(path.join(baselineLock, 'owner.json'));
    const before = snapshot(fx);
    const eventsBefore = structuredClone(cohort.costs.careCustody.lockEvents);
    const attemptsDuringTransaction = [];
    const nativeLstat = fs.lstatSync;
    const spy = jest.spyOn(fs, 'lstatSync').mockImplementation((target, ...args) => {
      if (path.resolve(String(target)) === baselineLock && fx.dbFixture.db.inTransaction) {
        attemptsDuringTransaction.push(String(target));
      }
      return nativeLstat(target, ...args);
    });
    const operation = cohort.appendCare(request(fx, 'length', id('c712')));
    await new Promise(resolve => setTimeout(resolve, 75));
    fx.dbFixture.db.exec('BEGIN IMMEDIATE');
    try {
      await expect(operation).rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(attemptsDuringTransaction).toEqual([]);
      expect(fs.readFileSync(path.join(baselineLock, 'owner.json'))).toEqual(ownerBefore);
      expect(cohort.costs.careCustody.lockEvents).toEqual(eventsBefore);
      expectUnchanged(before, snapshot(fx));
    } finally {
      spy.mockRestore();
      if (fx.dbFixture.db.inTransaction) fx.dbFixture.db.exec('ROLLBACK');
      release();
      await holder;
    }
  });

  test('a source BEGIN injected after awaited lifecycle/anchor work refuses before PREPARED or native write', async () => {
    const fx = await makeFixture();
    const cohort = fx.source.fileCohort;
    const before = snapshot(fx);
    let began = false;
    const writesDuringTransaction = [];
    const nativeWrite = fs.writeSync;
    const writeSpy = jest.spyOn(fs, 'writeSync').mockImplementation((...args) => {
      if (fx.dbFixture.db.inTransaction) writesDuringTransaction.push(String(args[0]));
      return nativeWrite(...args);
    });
    require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care').setCareTestFault(point => {
      if (point === 'before_prepare' && !began) {
        began = true;
        fx.dbFixture.db.exec('BEGIN IMMEDIATE');
      }
    });
    try {
      await expect(cohort.appendCare(request(fx, 'length', id('c713'))))
        .rejects.toMatchObject({ code: 'SOURCE_TRANSACTION_ACTIVE' });
      expect(began).toBe(true);
      expect(writesDuringTransaction).toEqual([]);
      expect(cohort.careCustody().pending).toBeNull();
      expect(fs.existsSync(paths(fx).baselineLock)).toBe(false);
      expectUnchanged(before, snapshot(fx));
    } finally {
      require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-care').setCareTestFault(null);
      writeSpy.mockRestore();
      if (fx.dbFixture.db.inTransaction) fx.dbFixture.db.exec('ROLLBACK');
    }
  });

  test.each([
    ['length', 'missing'], ['weight', 'missing'], ['length', 'same-count alternative'], ['weight', 'same-count alternative']
  ])('nonselected %s retained pair %s blocks writer, stage, and capture before all output effects', async (damagedFamily, mode) => {
    const fx = await makeFixture();
    const cohort = fx.source.fileCohort;
    const authorityDb = new Database(path.join(fx.authorityRoot, 'authority.db'), { readonly: true, fileMustExist: true });
    let allocation;
    try {
      const row = authorityDb.prepare('SELECT allocation_record_json FROM authority_enrollments WHERE terrarium_id=?').get(TID);
      allocation = JSON.parse(row.allocation_record_json).care.find(item =>
        item.relPath === `${TID}/care/resident-${damagedFamily === 'weight' ? 'weights' : 'lengths'}.jsonl`);
    } finally { authorityDb.close(); }
    expect(allocation).toBeTruthy();

    const before = snapshot(fx);
    const moved = `${allocation.linkPath}.original-anchor`;
    const decoy = `${allocation.linkPath}.same-count-decoy`;
    fs.renameSync(allocation.linkPath, moved);
    if (mode === 'same-count alternative') {
      fs.writeFileSync(decoy, Buffer.from('untrusted alternate allocation\n'), { mode: 0o600, flag: 'wx' });
      fs.linkSync(decoy, allocation.linkPath);
      expect(fs.lstatSync(allocation.sourcePath).nlink).toBe(2);
      expect(fs.lstatSync(allocation.linkPath).nlink).toBe(2);
      expect(fs.lstatSync(allocation.linkPath).ino).not.toBe(fs.lstatSync(allocation.sourcePath).ino);
    }
    const writerFamily = damagedFamily === 'length' ? 'weight' : 'length';
    const writerRequest = request(fx, writerFamily, id(writerFamily === 'weight' ? 'c714' : 'c715'));
    const allocationReason = mode === 'missing' ? 'ALLOCATION_PAIR_MISSING' : 'ALLOCATION_LINK_INODE_MISMATCH';
    const stageRoot = path.join(scratchRoot, `blocked-${damagedFamily}-${mode}-stage`);
    const captureRoot = path.join(scratchRoot, `blocked-${damagedFamily}-${mode}-capture`);
    try {
      await expect(cohort.appendCare(writerRequest)).rejects.toMatchObject({
        code: 'CARE_AUTHORITY_REFUSED', reason: 'SOURCE_PAIR_UNSAFE', allocationReason
      });
      await expect(cohort.stageCareDelta({ dbContext: fx.dbContext, fileContext: fx.fileContext,
        source: fx.source, parentVerifiedCut: null, ownedStagingRoot: stageRoot,
        verifiedSeed: fx.seedRef, authority: fx.authority })).rejects.toMatchObject({
        code: 'CARE_AUTHORITY_REFUSED', reason: 'SOURCE_PAIR_UNSAFE', allocationReason
      });
      await expect(cohort.captureCareSeed({ db: fx.dbFixture.db, dbContext: fx.dbContext,
        fileContext: fx.fileContext, source: fx.source, stagingRoot: captureRoot })).rejects.toMatchObject({
        code: 'CARE_AUTHORITY_REFUSED', reason: 'SOURCE_PAIR_UNSAFE', allocationReason
      });
      expect(fs.existsSync(stageRoot)).toBe(false);
      expect(fs.existsSync(captureRoot)).toBe(false);
      expectUnchanged(before, snapshot(fx));
    } finally {
      if (fs.existsSync(allocation.linkPath)) fs.unlinkSync(allocation.linkPath);
      fs.renameSync(moved, allocation.linkPath);
      if (fs.existsSync(decoy)) fs.unlinkSync(decoy);
    }
  });

  test('the signed care inventory binds shared append-core bytes for v7 and v8 and rejects an old signed v8 enrollment under a changed read model', async () => {
    const v7 = computeSourceContractBindings({ careEnabled: true });
    const v8 = computeSourceContractBindings({ careEnabled: true, lengthEnabled: true });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-length-core-inventory-'));
    fs.chmodSync(root, 0o700);
    fixture = await createEnrolledLengthFixture({ scratchRoot: root, terrariumId: TID });
    const cohort = fixture.source.fileCohort;
    const cutRoot = path.join(root, 'signed-core-inventory-c1');
    const candidate = await cohort.stageCareDelta({ dbContext: fixture.dbContext, fileContext: fixture.fileContext,
      source: fixture.source, parentVerifiedCut: null, ownedStagingRoot: cutRoot,
      verifiedSeed: fixture.seedRef, authority: fixture.authority });
    const verifiedCut = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
      .verifyComponentDelta({ candidate, parentVerifiedCut: null, stagingRoot: cutRoot });
    await cohort.commitCareHandoff({ authority: fixture.authority, enrollment: fixture.enrollment, verifiedCut,
      source: fixture.source, stagingRoot: cutRoot, expectedHead: null });
    const signed = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .readAuthenticatedProof({ authority: fixture.authority, expectedTerrariumId: TID }).signedEnrollment.payload;
    expect(signed.careContractDigest).toBe(v8.careContractDigest);
    const before = snapshot(fixture);
    const corePath = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-care-append-wire-core.js');
    const realCoreBytes = fs.readFileSync(corePath);
    let changedReads = 0;
    const realRead = fs.readFileSync;
    const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      const value = realRead(file, ...args);
      if (typeof file !== 'string' || path.resolve(file) !== corePath || !Buffer.isBuffer(value)) return value;
      changedReads += 1;
      const changed = Buffer.from(value);
      changed[0] ^= 1;
      return changed;
    });
    try {
      const changedV7 = computeSourceContractBindings({ careEnabled: true });
      const changedV8 = computeSourceContractBindings({ careEnabled: true, lengthEnabled: true });
      expect(changedV7.careContractDigest).not.toBe(v7.careContractDigest);
      expect(changedV8.careContractDigest).not.toBe(v8.careContractDigest);
      expect(changedReads).toBeGreaterThanOrEqual(2);
      expect(() => validateBoundSource({ source: fixture.source, enrollment: signed }))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    } finally { spy.mockRestore(); }
    expect(fs.readFileSync(corePath)).toEqual(realCoreBytes);
    expectUnchanged(before, snapshot(fixture));
  });
});

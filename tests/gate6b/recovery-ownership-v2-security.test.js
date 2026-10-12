'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  TARGET_ALLOCATION_FILENAME,
  TARGET_ALLOCATION_ANCHOR_FILENAME,
  allocateRecoveryPartial,
  cleanTransientPartial,
  publishRecoveryTarget,
  resolveRecoveryTarget,
  validateRetainedRecoveryPartial,
  withRecoveryTargetMutation,
  runRecoveryExternal,
  assertRecoveryValidationLease
} = require('../../lib/sensor-recovery-paths');
const pathPin = require('../../lib/sensor-recovery-paths-pin');
const { openDla } = require('../../lib/sensor-authority-dla/open');
const { openDlaReadOnly } = require('../../lib/sensor-authority-dla/schema');

const RECOVERY_ID = '9'.repeat(32);
const JOB_ID = '11111111-2222-4333-8444-555566667777';
const ARCHIVE_SHA = 'a'.repeat(64);
const TOKEN = 'gate6b-v2-security-token';

describe('Gate6b recovery ownership v2 security boundaries', () => {
  let base;
  let options;

  beforeEach(() => {
    const scratch = fs.realpathSync(os.tmpdir());
    base = fs.mkdtempSync(path.join(scratch, 'bw07-gate6b-v2-security-'));
    fs.chmodSync(base, 0o700);
    for (const name of ['recovery', 'authority', 'notes', 'auth']) fs.mkdirSync(path.join(base, name), { mode: 0o700 });
    options = {
      recoveryRoot: path.join(base, 'recovery'), recoveryId: RECOVERY_ID, jobId: JOB_ID,
      archiveSha256: ARCHIVE_SHA,
      protectedRoots: {
        authorityDir: path.join(base, 'authority'), notesDir: path.join(base, 'notes'), authDir: path.join(base, 'auth')
      }
    };
  });

  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  function bind() { return resolveRecoveryTarget(options); }
  function anchor(target) { return path.join(target.targetDir, TARGET_ALLOCATION_ANCHOR_FILENAME); }
  function sidecar(target) { return path.join(target.targetDir, TARGET_ALLOCATION_FILENAME); }
  function bytes(file) { return fs.readFileSync(file); }
  function validProof(_filePath, binding) { return { valid: true, ...binding }; }

  function makeFinalOnly(target, content = 'final-only bytes') {
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content });
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(anchor(target));
    fs.unlinkSync(sidecar(target));
  }

  test('a pre-resolved handle reconciles publication interrupted through another handle', async () => {
    const first = bind();
    const publisher = bind();
    const allocation = allocateRecoveryPartial({ target: publisher, allocationToken: TOKEN, content: 'durable original bytes' });
    await expect(publishRecoveryTarget({ target: publisher, allocationToken: allocation.allocationToken,
      validatePartial: validProof, step: name => {
        if (name === 'after-link') throw new Error('injected interruption after linking');
      } })).rejects.toThrow();
    expect(fs.statSync(first.dbPath).nlink).toBe(3);
    const openDescriptors = new Set();
    const fsImpl = { ...fs,
      openSync: (...args) => { const fd = fs.openSync(...args); openDescriptors.add(fd); return fd; },
      closeSync: fd => { openDescriptors.delete(fd); return fs.closeSync(fd); }
    };
    const result = await publishRecoveryTarget({ target: first, allocationToken: TOKEN, validateExisting: validProof, fs: fsImpl });
    expect(result.status).toBe('verified_existing');
    expect(bytes(first.dbPath).toString()).toBe('durable original bytes');
    expect(fs.statSync(first.dbPath).nlink).toBe(1);
    for (const file of [first.partialPath, anchor(first), sidecar(first)]) expect(fs.existsSync(file)).toBe(false);
    expect(openDescriptors.size).toBe(0);
    expect((await publishRecoveryTarget({ target: first, validateExisting: validProof, fs: fsImpl })).status).toBe('verified_existing');
    expect(openDescriptors.size).toBe(0);
  });

  test('validator, hook, and chunk callbacks inherit no mutation authority; expired continuations cannot borrow the next owner', async () => {
    const target = bind();
    const secondHandle = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained' });
    const blocked = [];
    await validateRetainedRecoveryPartial({
      target,
      validator: async () => {
        for (const attempt of [
          () => cleanTransientPartial({ target: secondHandle, allocationToken: TOKEN }),
          () => allocateRecoveryPartial({ target: secondHandle, allocationToken: TOKEN }),
          () => publishRecoveryTarget({ target: secondHandle, validatePartial: validProof })
        ]) {
          try { await attempt(); } catch (err) { blocked.push(err.code); }
        }
        return { valid: true, recoveryId: target.recoveryId, jobId: target.jobId, archiveSha256: target.archiveSha256, allocationToken: TOKEN };
      }
    });
    expect(blocked).toEqual(Array(3).fill('SENSOR_RECOVERY_TARGET_DIVERGENT'));

    const chunkBlocked = await withRecoveryTargetMutation({ target, operation: async () => runRecoveryExternal(async () => {
      try { await cleanTransientPartial({ target: secondHandle, allocationToken: TOKEN }); }
      catch (err) { return err.code; }
      return 'unexpectedly-ran';
    }) });
    expect(chunkBlocked).toBe('SENSOR_RECOVERY_TARGET_DIVERGENT');

    options = { ...options, recoveryId: '7'.repeat(32) };
    const hookTarget = bind();
    const hookAlloc = allocateRecoveryPartial({ target: hookTarget, allocationToken: TOKEN, content: 'hook callback' });
    const hookBlocked = [];
    await publishRecoveryTarget({
      target: hookTarget, allocationToken: hookAlloc.allocationToken, validatePartial: validProof,
      step: () => {
        try { cleanTransientPartial({ target: bind(), allocationToken: TOKEN }); }
        catch (err) { hookBlocked.push(err.code); }
      }
    });
    expect(hookBlocked.length).toBeGreaterThan(0);
    expect(hookBlocked.every(code => code === 'SENSOR_RECOVERY_TARGET_DIVERGENT')).toBe(true);

    let unblockChild;
    let childStarted;
    const childReady = new Promise(resolve => { childStarted = resolve; });
    let childResult;
    let childDone;
    const done = new Promise(resolve => { childDone = resolve; });
    await withRecoveryTargetMutation({ target, operation: async () => {
      setImmediate(async () => {
        childStarted();
        await new Promise(resolve => { unblockChild = resolve; });
        try { await withRecoveryTargetMutation({ target, operation: async () => 'stale-owner-ran' }); }
        catch (err) { childResult = err.code; }
        childDone();
      });
    } });
    await childReady;
    let releaseNext;
    let enteredNext;
    const entered = new Promise(resolve => { enteredNext = resolve; });
    const nextOwner = withRecoveryTargetMutation({ target, operation: async () => {
      enteredNext();
      await new Promise(resolve => { releaseNext = resolve; });
    } });
    await entered;
    unblockChild();
    await done;
    expect(childResult).toBe('SENSOR_RECOVERY_TARGET_DIVERGENT');
    releaseNext();
    await nextOwner;
  });

  test('validation lease issuer is private and arbitrary hardlink leases fail before SQLite construction', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'not sqlite' });
    expect(pathPin.issueValidationLease).toBeUndefined();
    expect(pathPin.revokeValidationLease).toBeUndefined();
    let constructed = false;
    expect(() => openDla({
      dbPath: target.partialPath,
      recoveryLease: Object.freeze({}),
      recoveryBinding: { recoveryId: RECOVERY_ID, jobId: JOB_ID, archiveSha256: ARCHIVE_SHA, allocationToken: TOKEN },
      Database: function Database() { constructed = true; }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(constructed).toBe(false);
    expect(() => assertRecoveryValidationLease({}, target.partialPath, {}, fs)).toThrow();
  });

  test('lease pins metadata identity and data across the callback and closes every descriptor on error', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained bytes' });
    const opened = new Set();
    const trackedFs = {
      ...fs,
      openSync: (name, flags, mode) => {
        const fd = fs.openSync(name, flags, mode);
        opened.add(fd);
        return fd;
      },
      closeSync: fd => { opened.delete(fd); return fs.closeSync(fd); }
    };
    await expect(validateRetainedRecoveryPartial({
      target, fs: trackedFs,
      validator: async (_file, binding, lease) => {
        expect(assertRecoveryValidationLease(lease, target.partialPath, binding, trackedFs)).toBe(true);
        let constructorNestedCode;
        expect(() => openDla({
          dbPath: target.partialPath, fs: trackedFs, recoveryLease: lease, recoveryBinding: binding,
          Database: function Database() {
            try { cleanTransientPartial({ target: bind(), allocationToken: TOKEN }); }
            catch (err) { constructorNestedCode = err.code; }
            throw Object.assign(new Error('incomplete'), { code: 'SQLITE_NOTADB' });
          }
        })).toThrow(expect.objectContaining({ code: 'SQLITE_NOTADB' }));
        expect(constructorNestedCode).toBe('SENSOR_RECOVERY_TARGET_DIVERGENT');
        const old = sidecar(target);
        const parked = `${old}.held`;
        fs.renameSync(old, parked);
        fs.writeFileSync(old, 'foreign-sidecar', { mode: 0o600, flag: 'wx' });
        return { valid: true, ...binding };
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_STORAGE_INSECURE' });
    expect(opened.size).toBe(0);
    expect(bytes(sidecar(target)).toString()).toBe('foreign-sidecar');
    expect(fs.existsSync(`${sidecar(target)}.held`)).toBe(true);
    expect(bytes(target.partialPath).toString()).toBe('retained bytes');
    expect(fs.existsSync(anchor(target))).toBe(true);
  });

  test('lease detects sidecar inode ABA even when the original name and bytes are restored', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retained' });
    const before = bytes(sidecar(target));
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: async (_file, binding) => {
        const original = sidecar(target);
        const parked = `${original}.parked`;
        const replacement = `${original}.replacement`;
        fs.renameSync(original, parked);
        fs.writeFileSync(replacement, before, { mode: 0o600, flag: 'wx' });
        fs.renameSync(replacement, original);
        fs.renameSync(parked, replacement);
        fs.renameSync(replacement, original);
        return { valid: true, ...binding };
      }
    })).rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(bytes(sidecar(target))).toEqual(before);
    expect(bytes(target.partialPath).toString()).toBe('retained');
    expect(fs.existsSync(anchor(target))).toBe(true);
  });

  test('validation lease detects ledger replacement and preserves the foreign metadata file', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'ledger-bound data' });
    const ledger = path.join(target.targetDir, 'target-binding.json');
    const parked = `${ledger}.parked`;
    const originalBytes = bytes(ledger);
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: async (_file, binding) => {
        fs.renameSync(ledger, parked);
        fs.writeFileSync(ledger, 'foreign ledger bytes', { mode: 0o600, flag: 'wx' });
        return { valid: true, ...binding };
      }
    })).rejects.toMatchObject({ code: expect.stringMatching(/^SENSOR_RECOVERY_/) });
    expect(bytes(ledger).toString()).toBe('foreign ledger bytes');
    expect(bytes(parked)).toEqual(originalBytes);
    expect(bytes(target.partialPath).toString()).toBe('ledger-bound data');
  });

  test('validation lease pins the real target directory against path replacement', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'directory-bound data' });
    const parked = `${target.targetDir}.parked`;
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: async (_file, binding) => {
        fs.renameSync(target.targetDir, parked);
        fs.mkdirSync(target.targetDir, { mode: 0o700 });
        return { valid: true, ...binding };
      }
    })).rejects.toMatchObject({ code: expect.stringMatching(/^SENSOR_RECOVERY_/) });
    expect(bytes(path.join(parked, path.basename(target.partialPath))).toString()).toBe('directory-bound data');
    expect(bytes(path.join(parked, path.basename(anchor(target)))).length).toBeGreaterThan(0);
    expect(fs.statSync(target.targetDir).isDirectory()).toBe(true);
  });

  test('pin close failure still releases the target owner after all descriptors are closed', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'close-failure retained data' });
    const opened = new Set();
    const openedNames = new Map();
    let failOnce = true;
    const closeFaultFs = {
      ...fs,
      openSync: (name, flags, mode) => {
        const fd = fs.openSync(name, flags, mode);
        opened.add(fd);
        openedNames.set(fd, name);
        return fd;
      },
      closeSync: fd => {
        opened.delete(fd);
        const name = openedNames.get(fd);
        openedNames.delete(fd);
        const result = fs.closeSync(fd);
        if (failOnce && name === target.partialPath) { failOnce = false; const err = new Error('close failed after cleanup'); err.code = 'EIO'; throw err; }
        return result;
      }
    };
    await expect(validateRetainedRecoveryPartial({ target, fs: closeFaultFs, validator: validProof }))
      .rejects.toMatchObject({ code: 'EIO' });
    expect(opened.size).toBe(0);
    await expect(withRecoveryTargetMutation({ target, operation: async () => 'released-after-close-error' }))
      .resolves.toBe('released-after-close-error');
  });

  test.each(['EACCES', 'EIO', 'SQLITE_IOERR', 'SQLITE_BUSY'])('retained %s failure is not treated as invalid data or cleaned', async code => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'keep on storage uncertainty' });
    const before = [target.partialPath, anchor(target), sidecar(target)].map(bytes);
    const error = Object.assign(new Error('controlled validation failure'), { code, name: code.startsWith('SQLITE_') ? 'SqliteError' : 'Error' });
    await expect(validateRetainedRecoveryPartial({ target, validator: async () => { throw error; } })).rejects.toBe(error);
    expect([target.partialPath, anchor(target), sidecar(target)].map(bytes)).toEqual(before);
    await expect(withRecoveryTargetMutation({ target, operation: async () => 'owner released' })).resolves.toBe('owner released');
  });

  test('cleanup rechecks pinned anchor after each directory barrier and preserves a foreign replacement', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned bytes' });
    const heldAnchor = path.join(target.targetDir, 'held-original-anchor');
    let replaced = false;
    const faultFs = {
      ...fs,
      fsyncSync(fd) {
        const stat = fs.fstatSync(fd);
        const result = fs.fsyncSync(fd);
        if (stat.isDirectory() && stat.ino === fs.lstatSync(target.targetDir).ino && !replaced) {
          replaced = true;
          fs.renameSync(anchor(target), heldAnchor);
          fs.writeFileSync(anchor(target), 'foreign anchor bytes', { mode: 0o600, flag: 'wx' });
        }
        return result;
      }
    };
    expect(() => cleanTransientPartial({ target, allocationToken: TOKEN, fs: faultFs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(bytes(anchor(target)).toString()).toBe('foreign anchor bytes');
    expect(fs.existsSync(heldAnchor)).toBe(true);
    expect(fs.existsSync(sidecar(target))).toBe(true);
    expect(fs.existsSync(target.partialPath)).toBe(false);
  });

  test.each([TARGET_ALLOCATION_ANCHOR_FILENAME, 'partial-name'])('metadata-only cleanup preserves a foreign %s created at the absence barrier', foreignName => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(anchor(target));
    const current = bind();
    const foreignPath = foreignName === 'partial-name' ? current.partialPath : anchor(current);
    let inserted = false;
    const faultFs = {
      ...fs,
      fsyncSync(fd) {
        const stat = fs.fstatSync(fd);
        const result = fs.fsyncSync(fd);
        if (stat.isDirectory() && stat.ino === fs.lstatSync(current.targetDir).ino && !inserted) {
          inserted = true;
          fs.writeFileSync(foreignPath, 'foreign residue', { mode: 0o600, flag: 'wx' });
        }
        return result;
      }
    };
    expect(() => cleanTransientPartial({ target: current, allocationToken: TOKEN, fs: faultFs }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(bytes(foreignPath).toString()).toBe('foreign residue');
    expect(fs.existsSync(sidecar(current))).toBe(true);
  });

  test('cached sidecar-only classification rereads all partial, anchor, and final names before cleanup', () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'metadata-only original' });
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(anchor(target));
    const metadataOnly = bind();
    fs.writeFileSync(anchor(metadataOnly), 'foreign preflight anchor', { mode: 0o600, flag: 'wx' });
    const sidecarBefore = bytes(sidecar(metadataOnly));
    expect(() => cleanTransientPartial({ target: metadataOnly, allocationToken: TOKEN }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' }));
    expect(bytes(anchor(metadataOnly)).toString()).toBe('foreign preflight anchor');
    expect(bytes(sidecar(metadataOnly))).toEqual(sidecarBefore);
    expect(fs.existsSync(metadataOnly.partialPath)).toBe(false);
    expect(fs.existsSync(metadataOnly.dbPath)).toBe(false);
  });

  test('resume barriers precede cleanup unlinks and a failed first barrier retains every published name', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'published bytes' });
    const killed = spawnSync(process.execPath, ['-e',
      "const fs=require('fs'); fs.linkSync(process.argv[1], process.argv[2]); process.kill(process.pid, 'SIGKILL');",
      target.partialPath, target.dbPath], { encoding: 'utf8' });
    expect(killed.signal).toBe('SIGKILL');
    const resumed = bind();
    const events = [];
    let failBarrier = true;
    const faultFs = {
      ...fs,
      fsyncSync(fd) {
        const stat = fs.fstatSync(fd);
        if (stat.isDirectory() && stat.ino === fs.lstatSync(target.targetDir).ino) {
          events.push('directory-fsync');
          if (failBarrier) { failBarrier = false; const err = new Error('controlled directory failure'); err.code = 'EIO'; throw err; }
        }
        return fs.fsyncSync(fd);
      },
      unlinkSync(name) { events.push(`unlink:${name}`); return fs.unlinkSync(name); }
    };
    await expect(publishRecoveryTarget({ target: resumed, allocationToken: TOKEN, validateExisting: validProof, fs: faultFs }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_FSYNC_UNCERTAIN' });
    expect(fs.existsSync(resumed.dbPath)).toBe(true);
    expect(fs.existsSync(resumed.partialPath)).toBe(true);
    expect(fs.existsSync(anchor(resumed))).toBe(true);
    expect(fs.existsSync(sidecar(resumed))).toBe(true);
    events.length = 0;
    await publishRecoveryTarget({ target: resumed, allocationToken: TOKEN, validateExisting: validProof, fs: {
      ...fs,
      fsyncSync(fd) {
        const stat = fs.fstatSync(fd);
        if (stat.isDirectory() && stat.ino === fs.lstatSync(resumed.targetDir).ino) events.push('directory-fsync');
        return fs.fsyncSync(fd);
      },
      unlinkSync(name) { events.push(`unlink:${name}`); return fs.unlinkSync(name); }
    } });
    const firstUnlink = events.findIndex(event => event.startsWith('unlink:'));
    expect(events.slice(0, firstUnlink)).toContain('directory-fsync');
    expect(fs.lstatSync(target.dbPath).nlink).toBe(1);
  });

  test('foreign anchor and extra hardlink topologies fail before positive validation and preserve every byte', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'owned' });
    fs.linkSync(target.partialPath, target.dbPath);
    fs.unlinkSync(target.partialPath);
    fs.unlinkSync(anchor(target));
    const resumed = bind();
    fs.writeFileSync(anchor(resumed), 'foreign anchor', { mode: 0o600, flag: 'wx' });
    const validateForeign = jest.fn(validProof);
    await expect(publishRecoveryTarget({ target: resumed, validateExisting: validateForeign }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validateForeign).not.toHaveBeenCalled();
    expect(bytes(anchor(resumed)).toString()).toBe('foreign anchor');
    expect(bytes(resumed.dbPath).toString()).toBe('owned');
    expect(fs.existsSync(sidecar(resumed))).toBe(true);

    options = { ...options, recoveryId: '8'.repeat(32) };
    const linked = bind();
    allocateRecoveryPartial({ target: linked, allocationToken: TOKEN, content: 'link-owned' });
    fs.linkSync(linked.partialPath, linked.dbPath);
    const extra = path.join(linked.targetDir, 'unexpected-hardlink');
    fs.linkSync(linked.dbPath, extra);
    const validateExtra = jest.fn(validProof);
    await expect(publishRecoveryTarget({ target: linked, validateExisting: validateExtra }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validateExtra).not.toHaveBeenCalled();
    expect(bytes(extra).toString()).toBe('link-owned');
    expect(fs.existsSync(linked.partialPath)).toBe(true);
    expect(fs.existsSync(anchor(linked))).toBe(true);
    expect(fs.existsSync(sidecar(linked))).toBe(true);
  });

  test('final-only validation is callback-neutral and requires final-only topology again before verified status', async () => {
    const target = bind();
    makeFinalOnly(target);
    const secondHandle = bind();
    const blocked = [];
    const result = await publishRecoveryTarget({
      target,
      validateExisting: async (_filePath, binding) => {
        expect(Object.keys(binding).sort()).toEqual(['archiveSha256', 'jobId', 'recoveryId']);
        const attempts = [
          () => withRecoveryTargetMutation({ target: secondHandle, operation: async () => 'must-not-run' }),
          () => cleanTransientPartial({ target: secondHandle, allocationToken: TOKEN }),
          () => allocateRecoveryPartial({ target: secondHandle, allocationToken: TOKEN }),
          () => publishRecoveryTarget({ target: secondHandle, validateExisting: validProof })
        ];
        for (const attempt of attempts) {
          try { await attempt(); } catch (err) { blocked.push(err.code); }
        }
        return { valid: true, ...binding };
      }
    });
    expect(blocked).toEqual(Array(4).fill('SENSOR_RECOVERY_TARGET_DIVERGENT'));
    expect(result.status).toBe('verified_existing');
    expect(fs.lstatSync(target.dbPath).nlink).toBe(1);
  });

  test('final-only validator continuation cannot borrow a later target owner', async () => {
    const target = bind();
    makeFinalOnly(target);
    const secondHandle = bind();
    let unblock;
    let signalStarted;
    const started = new Promise(resolve => { signalStarted = resolve; });
    let finishChild;
    const childFinished = new Promise(resolve => { finishChild = resolve; });
    let childCode;
    await publishRecoveryTarget({ target, validateExisting: async (_filePath, binding) => {
      setImmediate(async () => {
        signalStarted();
        await new Promise(resolve => { unblock = resolve; });
        try { await withRecoveryTargetMutation({ target: secondHandle, operation: async () => 'borrowed' }); }
        catch (err) { childCode = err.code; }
        finishChild();
      });
      return { valid: true, ...binding };
    } });
    await started;
    let releaseOwner;
    let signalOwner;
    const ownerEntered = new Promise(resolve => { signalOwner = resolve; });
    const activeOwner = withRecoveryTargetMutation({ target, operation: async () => {
      signalOwner();
      await new Promise(resolve => { releaseOwner = resolve; });
    } });
    await ownerEntered;
    unblock();
    await childFinished;
    expect(childCode).toBe('SENSOR_RECOVERY_TARGET_DIVERGENT');
    releaseOwner();
    await activeOwner;
  });

  test.each(['anchor', 'legacy sidecar'])('final-only validator cannot publish after a foreign %s appears', async residue => {
    const target = bind();
    makeFinalOnly(target);
    const foreignPath = residue === 'anchor' ? anchor(target) : sidecar(target);
    const foreignBytes = residue === 'anchor' ? Buffer.from('foreign anchor bytes') : Buffer.from(JSON.stringify({
      contract_version: 'sensor-recovery-partial-allocation-v1', allocation_token: TOKEN
    }));
    const original = bytes(target.dbPath);
    const validator = jest.fn(async (_filePath, binding) => {
      fs.writeFileSync(foreignPath, foreignBytes, { mode: 0o600, flag: 'wx' });
      return { valid: true, ...binding };
    });
    await expect(publishRecoveryTarget({ target, validateExisting: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).toHaveBeenCalledTimes(1);
    expect(bytes(foreignPath)).toEqual(foreignBytes);
    expect(bytes(target.dbPath)).toEqual(original);
    expect(fs.lstatSync(target.dbPath).nlink).toBe(1);
  });

  test('same-handle final-only retries dispatch from current names after metadata-unlink and root barriers fail', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'retry-retained bytes' });
    const validatorCounts = { partial: 0, existing: 0 };
    const partialValidator = async (_filePath, binding) => {
      validatorCounts.partial += 1;
      return { valid: true, ...binding };
    };
    const sidecarSyncFs = {
      ...fs,
      fsyncSync(fd) {
        const stat = fs.fstatSync(fd);
        const result = fs.fsyncSync(fd);
        if (stat.isDirectory() && stat.ino === fs.lstatSync(target.targetDir).ino && !fs.existsSync(sidecar(target))) {
          const err = new Error('sidecar directory barrier failed'); err.code = 'EIO'; throw err;
        }
        return result;
      }
    };
    await expect(publishRecoveryTarget({ target, allocationToken: TOKEN, validatePartial: partialValidator, fs: sidecarSyncFs }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_FSYNC_UNCERTAIN' });
    expect(fs.existsSync(sidecar(target))).toBe(false);
    expect(fs.lstatSync(target.dbPath).nlink).toBe(1);

    const validateExisting = async (_filePath, binding) => {
      validatorCounts.existing += 1;
      expect(Object.keys(binding).sort()).toEqual(['archiveSha256', 'jobId', 'recoveryId']);
      return { valid: true, ...binding };
    };
    const rootSyncFs = {
      ...fs,
      fsyncSync(fd) {
        const stat = fs.fstatSync(fd);
        const result = fs.fsyncSync(fd);
        if (stat.isDirectory() && stat.ino === fs.lstatSync(path.join(base, 'recovery')).ino) {
          const err = new Error('root directory barrier failed'); err.code = 'EIO'; throw err;
        }
        return result;
      }
    };
    await expect(publishRecoveryTarget({ target, validateExisting, fs: rootSyncFs }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_FSYNC_UNCERTAIN' });
    expect(fs.lstatSync(target.dbPath).nlink).toBe(1);
    await expect(publishRecoveryTarget({ target, validateExisting })).resolves.toMatchObject({ status: 'verified_existing' });
    expect(validatorCounts).toEqual({ partial: 1, existing: 2 });
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe('retry-retained bytes');
  });

  test.each([
    ['F+P+A+S nlink 3', 'all'],
    ['F+A+S nlink 2', 'anchor'],
    ['F+S nlink 1', 'final']
  ])('positive lease accepts same-inode SQLite writes at %s and fsyncs data before unlink', async (_label, topologyKind) => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'before validation' });
    fs.linkSync(target.partialPath, target.dbPath);
    if (topologyKind !== 'all') fs.unlinkSync(target.partialPath);
    if (topologyKind === 'final') fs.unlinkSync(anchor(target));
    const expectedLinks = fs.lstatSync(target.dbPath).nlink;
    expect(expectedLinks).toBe(topologyKind === 'all' ? 3 : topologyKind === 'anchor' ? 2 : 1);
    const events = [];
    const dataIno = fs.lstatSync(target.dbPath).ino;
    const instrumentedFs = {
      ...fs,
      fsyncSync(fd) {
        const stat = fs.fstatSync(fd);
        if (stat.ino === dataIno && stat.isFile()) events.push('data-fsync');
        return fs.fsyncSync(fd);
      },
      unlinkSync(name) { events.push(`unlink:${name}`); return fs.unlinkSync(name); }
    };
    const result = await publishRecoveryTarget({
      target, validateExisting: async (filePath, binding, lease) => {
        expect(assertRecoveryValidationLease(lease, filePath, binding, instrumentedFs)).toBe(true);
        fs.writeFileSync(filePath, `trusted in-place rewrite ${topologyKind}`);
        return { valid: true, ...binding };
      }, fs: instrumentedFs
    });
    expect(result.status).toBe('verified_existing');
    const firstUnlink = events.findIndex(event => event.startsWith('unlink:'));
    expect(firstUnlink).toBeGreaterThanOrEqual(0);
    expect(events.slice(0, firstUnlink)).toContain('data-fsync');
    expect(fs.readFileSync(target.dbPath, 'utf8')).toBe(`trusted in-place rewrite ${topologyKind}`);
    expect(fs.lstatSync(target.dbPath).nlink).toBe(1);
  });

  test.each(['data', 'anchor'])('positive validator cannot replace the pinned %s name', async replacedName => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'identity protected' });
    fs.linkSync(target.partialPath, target.dbPath);
    const original = path.join(target.targetDir, `held-${replacedName}`);
    const replacedPath = replacedName === 'data' ? target.dbPath : anchor(target);
    await expect(publishRecoveryTarget({
      target,
      validateExisting: async (_filePath, binding) => {
        fs.renameSync(replacedPath, original);
        fs.writeFileSync(replacedPath, `foreign ${replacedName}`, { mode: 0o600, flag: 'wx' });
        return { valid: true, ...binding };
      }
    })).rejects.toMatchObject({ code: expect.stringMatching(/^SENSOR_RECOVERY_/) });
    expect(bytes(replacedPath).toString()).toBe(`foreign ${replacedName}`);
    expect(fs.existsSync(original)).toBe(true);
    expect(fs.existsSync(sidecar(target))).toBe(true);
  });

  test.each([
    ['legacy version', value => { value.contract_version = 'sensor-recovery-partial-allocation-v1'; }],
    ['unknown version', value => { value.contract_version = 'sensor-recovery-partial-allocation-v3'; }],
    ['changed token', value => { value.allocation_token = 'other-token'; }],
    ['anchor filename', value => { value.anchor_filename = 'attacker-selected-anchor'; }]
  ])('warm allocation metadata rejects a current %s before validation', async (_label, rewrite) => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'keep warm metadata' });
    const before = JSON.parse(bytes(sidecar(target)).toString());
    const changed = { ...before };
    rewrite(changed);
    fs.writeFileSync(sidecar(target), JSON.stringify(changed), { mode: 0o600 });
    const modifiedBytes = bytes(sidecar(target));
    const validator = jest.fn(validProof);
    await expect(publishRecoveryTarget({ target, allocationToken: TOKEN, validatePartial: validator }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^SENSOR_RECOVERY_/) });
    expect(validator).not.toHaveBeenCalled();
    expect(bytes(sidecar(target))).toEqual(modifiedBytes);
    expect(bytes(target.partialPath).toString()).toBe('keep warm metadata');
    expect(fs.existsSync(anchor(target))).toBe(true);
  });

  test('warm sidecar ABA before pinning fails against its retained seal and preserves bytes', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'keep ABA metadata' });
    const original = bytes(sidecar(target));
    const parked = `${sidecar(target)}.parked`;
    fs.renameSync(sidecar(target), parked);
    fs.renameSync(parked, sidecar(target));
    const validator = jest.fn(validProof);
    await expect(publishRecoveryTarget({ target, allocationToken: TOKEN, validatePartial: validator }))
      .rejects.toMatchObject({ code: 'SENSOR_RECOVERY_ALLOCATION_MANUAL_RESOLUTION_REQUIRED' });
    expect(validator).not.toHaveBeenCalled();
    expect(bytes(sidecar(target))).toEqual(original);
    expect(bytes(target.partialPath).toString()).toBe('keep ABA metadata');
    expect(fs.existsSync(anchor(target))).toBe(true);
  });

  test.each(['EACCES', 'EIO'])('DLA openers preserve filesystem %s instead of relabeling it as a schema error', code => {
    const target = bind();
    fs.writeFileSync(target.dbPath, 'not a database', { mode: 0o600 });
    const error = Object.assign(new Error(`controlled ${code}`), { code });
    const faultFs = {
      ...fs,
      lstatSync(name, ...args) {
        if (name === target.dbPath) throw error;
        return fs.lstatSync(name, ...args);
      }
    };
    const database = function Database() { throw new Error('constructor must not run'); };
    expect(() => openDla({ dbPath: target.dbPath, fs: faultFs, Database: database })).toThrow(error);
    expect(() => openDlaReadOnly(target.dbPath, { fs: faultFs, Database: database })).toThrow(error);
  });

  test('SQLite corruption may invalidate a retained allocation only after ownership remains pinned', async () => {
    const target = bind();
    allocateRecoveryPartial({ target, allocationToken: TOKEN, content: 'incomplete sqlite bytes' });
    await expect(validateRetainedRecoveryPartial({
      target,
      validator: async () => { throw Object.assign(new Error('invalid database'), { code: 'SQLITE_NOTADB', name: 'SqliteError' }); }
    })).resolves.toEqual({ valid: false, allocationToken: TOKEN });
    expect(fs.existsSync(target.partialPath)).toBe(true);
    expect(fs.existsSync(anchor(target))).toBe(true);
    expect(fs.existsSync(sidecar(target))).toBe(true);
  });
});

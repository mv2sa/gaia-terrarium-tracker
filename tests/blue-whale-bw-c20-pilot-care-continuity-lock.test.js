'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCareContinuityLock } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-continuity-lock');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { currentProcessIdentity } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process');

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-care-lock-'));
  fs.chmodSync(root, 0o700);
  const privateRoot = path.join(root, 'private');
  fs.mkdirSync(privateRoot, { mode: 0o700 });
  return { root, privateRoot, lockPath: path.join(privateRoot, 'care.lock') };
}

function removeSandbox(sandbox) {
  fs.rmSync(sandbox.root, { recursive: true, force: true });
}

function identitySnapshot(filename) {
  const stat = fs.lstatSync(filename);
  return { dev: stat.dev, ino: stat.ino, mode: stat.mode, uid: stat.uid };
}

function snapshotTree(root) {
  const result = [];
  const walk = (directory, relative = '') => {
    const names = fs.readdirSync(directory).sort();
    for (const name of names) {
      const filename = path.join(directory, name);
      const key = path.join(relative, name);
      const stat = fs.lstatSync(filename);
      const entry = { key, dev: stat.dev, ino: stat.ino, mode: stat.mode };
      if (stat.isSymbolicLink()) entry.link = fs.readlinkSync(filename);
      else if (stat.isFile()) entry.bytes = fs.readFileSync(filename);
      result.push(entry);
      if (stat.isDirectory()) walk(filename, key);
    }
  };
  walk(root);
  return result;
}

function instrumentedFs(events, hooks = {}) {
  return new Proxy(fs, {
    get(actual, property) {
      const value = Reflect.get(actual, property, actual);
      if (typeof value !== 'function') return value;
      return (...args) => {
        const first = typeof args[0] === 'string' ? path.resolve(args[0]) : args[0];
        if (['mkdirSync', 'openSync', 'renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(property)) {
          events.push({ operation: property, first, second: typeof args[1] === 'string' ? path.resolve(args[1]) : args[1] });
        }
        if (hooks[property]) return hooks[property](args, () => value.apply(actual, args));
        return value.apply(actual, args);
      };
    }
  });
}

function makeLock(sandbox, hooks = {}, events = []) {
  const observedFs = instrumentedFs(events, hooks);
  const primitive = (lockPath, work, options) => withFileMutationLock(lockPath, work, options);
  return { api: createCareContinuityLock({ fs: observedFs, primitive, currentProcessIdentity }), events };
}

function lockMutations(events, lockPath) {
  return events.filter(event => [event.first, event.second].some(filename => typeof filename === 'string' &&
    (filename === lockPath || filename.startsWith(`${lockPath}/`) || filename.startsWith(`${lockPath}.releasing-`))));
}

function validOwner(overrides = {}) {
  const identity = currentProcessIdentity();
  return {
    pid: identity.pid,
    boot_id: identity.bootId,
    start_ticks: identity.startTicks,
    token: 'foreign-owner-token',
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    leaseUntil: new Date(Date.now() - 1_000).toISOString(),
    ...overrides
  };
}

function writePreexistingLock(lockPath, kind) {
  fs.mkdirSync(lockPath, { mode: 0o700 });
  if (kind === 'missing-owner') return;
  let bytes;
  if (kind === 'malformed-owner') bytes = Buffer.from('{not-json');
  else if (kind === 'unknown-owner') bytes = Buffer.from(JSON.stringify({ pid: 0, token: '?', leaseUntil: 'unknown' }));
  else if (kind === 'apparently-dead-expired') {
    bytes = Buffer.from(JSON.stringify(validOwner({ pid: 2147483000, start_ticks: '1' })));
  } else bytes = Buffer.from(JSON.stringify(validOwner()));
  fs.writeFileSync(path.join(lockPath, 'owner.json'), bytes, { mode: 0o600, flag: 'wx' });
}

describe('care continuity non-reclaiming lock', () => {
  let sandboxes = [];

  function sandbox() {
    const item = makeSandbox();
    sandboxes.push(item);
    return item;
  }

  afterEach(() => {
    for (const item of sandboxes) removeSandbox(item);
    sandboxes = [];
  });

  test('delegates to the native primitive, releases a genuine owner, and preserves callback errors', async () => {
    const item = sandbox();
    const { api, events } = makeLock(item);
    expect(Object.keys(api)).toEqual(['withLock']);
    const value = await api.withLock(item.lockPath, async () => {
      const owner = JSON.parse(fs.readFileSync(path.join(item.lockPath, 'owner.json'), 'utf8'));
      expect(owner.pid).toBe(process.pid);
      expect(owner.start_ticks).toBe(currentProcessIdentity().startTicks);
      return 'completed';
    });
    expect(value).toBe('completed');
    expect(fs.existsSync(item.lockPath)).toBe(false);
    expect(lockMutations(events, item.lockPath).filter(event => event.operation === 'renameSync')).toHaveLength(1);
    expect(events.filter(event => event.operation === 'unlinkSync' &&
      String(event.first).startsWith('/proc/self/fd/') && String(event.first).endsWith('/owner.json'))).toHaveLength(1);

    const callbackError = new Error('native work failed');
    const nativePath = path.join(item.privateRoot, 'native-callback-bytes');
    await expect(api.withLock(item.lockPath, async () => {
      fs.writeFileSync(nativePath, Buffer.from('nativepayload'));
      throw callbackError;
    })).rejects.toBe(callbackError);
    expect(fs.readFileSync(nativePath)).toEqual(Buffer.from('nativepayload'));
    expect(fs.existsSync(item.lockPath)).toBe(false);
    expect(fs.readdirSync(item.privateRoot).some(name => name.startsWith('care.lock.releasing-'))).toBe(false);
  });

  test.each([
    ['undefined', undefined], ['null', null], ['false', false], ['zero', 0], ['empty string', '']
  ])('preserves an exact %s callback rejection through owned release', async (_label, callbackError) => {
    const item = sandbox();
    const nativePath = path.join(item.privateRoot, 'native-falsy-callback-bytes');
    const { api } = makeLock(item);
    let callbackRan = false;
    let rejected = false;
    let caught;
    try {
      await api.withLock(item.lockPath, async () => {
        callbackRan = true;
        fs.writeFileSync(nativePath, Buffer.from('native-falsy-payload'));
        throw callbackError;
      });
    } catch (error) {
      rejected = true;
      caught = error;
    }
    expect(callbackRan).toBe(true);
    expect(rejected).toBe(true);
    expect(caught).toBe(callbackError);
    expect(fs.readFileSync(nativePath)).toEqual(Buffer.from('native-falsy-payload'));
    expect(fs.existsSync(item.lockPath)).toBe(false);
  });

  test.each([
    'live-expired', 'apparently-dead-expired', 'unknown-owner', 'malformed-owner', 'missing-owner'
  ])('refuses pre-existing %s lock with bytes and identity untouched', async kind => {
    const item = sandbox();
    writePreexistingLock(item.lockPath, kind);
    const before = snapshotTree(item.privateRoot);
    const { api, events } = makeLock(item);
    await expect(api.withLock(item.lockPath, () => 'must not run')).rejects.toMatchObject({
      code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'LOCK_ALREADY_PRESENT'
    });
    expect(snapshotTree(item.privateRoot)).toEqual(before);
    expect(lockMutations(events, item.lockPath).filter(event =>
      ['renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
  });

  test('translates an actual mkdir EEXIST race after preflight without touching the competitor', async () => {
    const item = sandbox();
    let raced = false;
    let racedSnapshot;
    const events = [];
    const { api } = makeLock(item, {
      mkdirSync: (args, next) => {
        if (!raced && path.resolve(args[0]) === item.lockPath) {
          raced = true;
          fs.mkdirSync(item.lockPath, { mode: 0o700 });
          fs.writeFileSync(path.join(item.lockPath, 'owner.json'), Buffer.from('raced-owner'), { mode: 0o600 });
          racedSnapshot = snapshotTree(item.privateRoot);
        }
        return next();
      }
    }, events);
    await expect(api.withLock(item.lockPath, () => 'must not run')).rejects.toMatchObject({
      code: 'CARE_CONTINUITY_LOCK_BUSY', reason: 'LOCK_BUSY'
    });
    expect(raced).toBe(true);
    expect(snapshotTree(item.privateRoot)).toEqual(racedSnapshot);
    expect(racedSnapshot.find(entry => entry.key === 'care.lock/owner.json').bytes.toString()).toBe('raced-owner');
    expect(lockMutations(events, item.lockPath).filter(event =>
      ['renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
    expect(lockMutations(events, item.lockPath).filter(event => event.operation === 'mkdirSync')).toHaveLength(1);
  });

  test('rechecks tombstones after mkdir and refuses before owner publication or callback', async () => {
    const item = sandbox();
    const tombstone = `${item.lockPath}.releasing-after-mkdir`;
    let created = false;
    let before;
    let callbackRan = false;
    const { api, events } = makeLock(item, {
      mkdirSync: (args, next) => {
        const result = next();
        if (!created && path.resolve(args[0]) === item.lockPath) {
          created = true;
          fs.mkdirSync(tombstone, { mode: 0o700 });
          fs.writeFileSync(path.join(tombstone, 'receipt'), Buffer.from('after-mkdir'), { mode: 0o600 });
          before = snapshotTree(tombstone);
        }
        return result;
      }
    });
    await expect(api.withLock(item.lockPath, () => { callbackRan = true; }))
      .rejects.toMatchObject({ code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'RELEASE_TOMBSTONE_CHANGED' });
    expect(created).toBe(true);
    expect(callbackRan).toBe(false);
    expect(snapshotTree(tombstone)).toEqual(before);
    expect(fs.readdirSync(item.lockPath)).toEqual([]);
    expect(lockMutations(events, item.lockPath).filter(event =>
      ['renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
  });

  test('rechecks tombstones after owner publication and before callback', async () => {
    const item = sandbox();
    const tombstone = `${item.lockPath}.releasing-after-owner`;
    let created = false;
    let before;
    let callbackRan = false;
    const { api, events } = makeLock(item, {
      readFileSync: (args, next) => {
        const result = next();
        if (!created && Number.isSafeInteger(args[0])) {
          created = true;
          fs.mkdirSync(tombstone, { mode: 0o700 });
          fs.writeFileSync(path.join(tombstone, 'receipt'), Buffer.from('after-owner'), { mode: 0o600 });
          before = snapshotTree(tombstone);
        }
        return result;
      }
    });
    await expect(api.withLock(item.lockPath, () => { callbackRan = true; }))
      .rejects.toMatchObject({ code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'RELEASE_TOMBSTONE_CHANGED' });
    expect(created).toBe(true);
    expect(callbackRan).toBe(false);
    expect(snapshotTree(tombstone)).toEqual(before);
    expect(fs.existsSync(path.join(item.lockPath, 'owner.json'))).toBe(true);
    expect(lockMutations(events, item.lockPath).filter(event =>
      ['renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
  });

  test.each([false, true])(
    'does not mistake a cooperative successor for an unreleased owner (callback throws: %s)', async callbackThrows => {
      const item = sandbox();
      let releaseSuccessor;
      const successorGate = new Promise(resolve => { releaseSuccessor = resolve; });
      let successorPromise;
      let successorStartedAfterRemoval = false;
      let successorOwner;
      const callbackError = new Error('original callback error');
      const { api } = makeLock(item, {
        rmdirSync: (args, next) => {
          const result = next();
          const removedTombstone = typeof args[0] === 'string' ? path.resolve(args[0]) : '';
          if (!successorPromise && removedTombstone.startsWith(`${item.lockPath}.releasing-`)) {
            successorStartedAfterRemoval = !fs.existsSync(removedTombstone);
            successorPromise = api.withLock(item.lockPath, async () => {
              const ownerPath = path.join(item.lockPath, 'owner.json');
              successorOwner = {
                directory: identitySnapshot(item.lockPath),
                owner: identitySnapshot(ownerPath),
                bytes: fs.readFileSync(ownerPath)
              };
              successorStartedAfterRemoval = successorStartedAfterRemoval && !fs.existsSync(removedTombstone);
              await successorGate;
              return 'successor-result';
            });
            successorPromise.catch(() => {});
          }
          return result;
        }
      });

      let firstOutcome;
      let successorOutcome;
      try {
        try {
          const value = await api.withLock(item.lockPath, async () => {
            if (callbackThrows) throw callbackError;
            return 'original-result';
          });
          firstOutcome = { rejected: false, value };
        } catch (error) {
          firstOutcome = { rejected: true, error };
        }

        expect(successorStartedAfterRemoval).toBe(true);
        expect(successorOwner).toBeDefined();
        expect(fs.existsSync(item.lockPath)).toBe(true);
        expect(identitySnapshot(item.lockPath)).toEqual(successorOwner.directory);
        expect(identitySnapshot(path.join(item.lockPath, 'owner.json'))).toEqual(successorOwner.owner);
        expect(fs.readFileSync(path.join(item.lockPath, 'owner.json'))).toEqual(successorOwner.bytes);
        if (callbackThrows) {
          expect(firstOutcome).toEqual({ rejected: true, error: callbackError });
        } else {
          expect(firstOutcome).toEqual({ rejected: false, value: 'original-result' });
        }
      } finally {
        releaseSuccessor();
        if (successorPromise) {
          try { successorOutcome = { rejected: false, value: await successorPromise }; }
          catch (error) { successorOutcome = { rejected: true, error }; }
        }
      }
      expect(successorOutcome).toEqual({ rejected: false, value: 'successor-result' });
      expect(fs.existsSync(item.lockPath)).toBe(false);
    }
  );

  test('pins owner creation to the acquired directory if canonical path is replaced before open', async () => {
    const item = sandbox();
    const ownerPath = path.join(item.lockPath, 'owner.json');
    const displaced = path.join(item.privateRoot, 'displaced-lock-directory');
    let replacementMade = false;
    let callbackRan = false;
    let foreignSnapshot;
    const { api, events } = makeLock(item, {
      openSync: (args, next) => {
        const candidate = String(args[0]);
        if (!replacementMade && candidate.startsWith('/proc/self/fd/') && candidate.endsWith('/owner.json')) {
          replacementMade = true;
          fs.renameSync(item.lockPath, displaced);
          fs.mkdirSync(item.lockPath, { mode: 0o700 });
          fs.writeFileSync(ownerPath, Buffer.from('foreign-directory-owner'), { mode: 0o600, flag: 'wx' });
          foreignSnapshot = snapshotTree(item.lockPath);
        }
        return next();
      }
    });
    await expect(api.withLock(item.lockPath, () => { callbackRan = true; }))
      .rejects.toMatchObject({ code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'LOCK_DIRECTORY_CHANGED' });
    expect(replacementMade).toBe(true);
    expect(callbackRan).toBe(false);
    expect(snapshotTree(item.lockPath)).toEqual(foreignSnapshot);
    expect(fs.readFileSync(ownerPath)).toEqual(Buffer.from('foreign-directory-owner'));
    expect(fs.existsSync(path.join(displaced, 'owner.json'))).toBe(true);
    expect(lockMutations(events, item.lockPath).filter(event =>
      ['renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
  });

  test('refuses a settled parent alias after publication without entering callback or touching either owner', async () => {
    const item = sandbox();
    const aliasParent = path.join(item.root, 'settled-parent-alias');
    const displacedParent = path.join(item.root, 'displaced-private-parent');
    const foreignLock = path.join(aliasParent, path.basename(item.lockPath));
    const foreignOwner = path.join(foreignLock, 'owner.json');
    const foreignBytes = Buffer.from('settled-alias-foreign-owner');
    fs.mkdirSync(aliasParent, { mode: 0o700 });
    fs.mkdirSync(foreignLock, { mode: 0o700 });
    fs.writeFileSync(foreignOwner, foreignBytes, { mode: 0o600, flag: 'wx' });
    const foreignBefore = snapshotTree(aliasParent);
    let substituted = false;
    let ownedBefore;
    let callbackRan = false;
    const { api, events } = makeLock(item, {
      readFileSync: (args, next) => {
        const result = next();
        if (!substituted && Number.isSafeInteger(args[0])) {
          substituted = true;
          fs.renameSync(item.privateRoot, displacedParent);
          fs.symlinkSync(aliasParent, item.privateRoot);
          ownedBefore = snapshotTree(displacedParent);
        }
        return result;
      }
    });
    await expect(api.withLock(item.lockPath, () => { callbackRan = true; }))
      .rejects.toMatchObject({ code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'LOCK_PARENT_CHANGED' });
    expect(substituted).toBe(true);
    expect(callbackRan).toBe(false);
    expect(snapshotTree(displacedParent)).toEqual(ownedBefore);
    expect(snapshotTree(aliasParent)).toEqual(foreignBefore);
    expect(fs.readFileSync(foreignOwner)).toEqual(foreignBytes);
    expect(lockMutations(events, item.lockPath).filter(event =>
      ['renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
  });

  test('refuses a parent renamed and symlinked back to its original inode after publication', async () => {
    const item = sandbox();
    const displacedParent = path.join(item.root, 'displaced-original-parent');
    const ownerPath = path.join(item.lockPath, 'owner.json');
    const nativePath = path.join(item.privateRoot, 'native-parent-bytes');
    const nativeBytes = Buffer.from('native-parent-payload');
    fs.writeFileSync(nativePath, nativeBytes, { mode: 0o600, flag: 'wx' });

    let parentMoved = false;
    let originalParentIdentity;
    let originalParentSnapshot;
    let childIdentity;
    let ownerIdentity;
    let ownerBytes;
    let callbackRan = false;
    const { api, events } = makeLock(item, {
      readFileSync: (args, next) => {
        const result = next();
        if (!parentMoved && Number.isSafeInteger(args[0])) {
          originalParentIdentity = identitySnapshot(item.privateRoot);
          originalParentSnapshot = snapshotTree(item.privateRoot);
          childIdentity = identitySnapshot(item.lockPath);
          ownerIdentity = identitySnapshot(ownerPath);
          ownerBytes = Buffer.from(fs.readFileSync(ownerPath));
          parentMoved = true;
          fs.renameSync(item.privateRoot, displacedParent);
          fs.symlinkSync(displacedParent, item.privateRoot);
        }
        return result;
      }
    });

    try {
      await expect(api.withLock(item.lockPath, () => { callbackRan = true; }))
        .rejects.toMatchObject({ code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'LOCK_PARENT_CHANGED' });
      expect(parentMoved).toBe(true);
      expect(callbackRan).toBe(false);
      expect(fs.lstatSync(item.privateRoot).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(item.privateRoot)).toBe(displacedParent);
      expect(fs.realpathSync(item.privateRoot)).toBe(displacedParent);

      const aliasedParentIdentity = fs.statSync(item.privateRoot);
      expect({ dev: aliasedParentIdentity.dev, ino: aliasedParentIdentity.ino })
        .toEqual({ dev: originalParentIdentity.dev, ino: originalParentIdentity.ino });
      expect(identitySnapshot(path.join(displacedParent, path.basename(item.lockPath))))
        .toEqual(childIdentity);
      expect(identitySnapshot(path.join(displacedParent, path.basename(item.lockPath), 'owner.json')))
        .toEqual(ownerIdentity);
      expect(fs.readFileSync(path.join(displacedParent, path.basename(item.lockPath), 'owner.json')))
        .toEqual(ownerBytes);
      expect(fs.readFileSync(path.join(displacedParent, path.basename(nativePath))))
        .toEqual(nativeBytes);
      expect(snapshotTree(displacedParent)).toEqual(originalParentSnapshot);
      expect(lockMutations(events, item.lockPath).filter(event =>
        ['renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
    } finally {
      if (parentMoved) {
        let alias;
        try { alias = fs.lstatSync(item.privateRoot); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (alias && alias.isSymbolicLink() && fs.readlinkSync(item.privateRoot) === displacedParent) {
          fs.unlinkSync(item.privateRoot);
        }

        let originalPathVacant = false;
        try { fs.lstatSync(item.privateRoot); }
        catch (error) {
          if (error.code === 'ENOENT') originalPathVacant = true;
          else throw error;
        }
        let displacedIdentity;
        try { displacedIdentity = identitySnapshot(displacedParent); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (originalPathVacant && displacedIdentity &&
            displacedIdentity.dev === originalParentIdentity.dev &&
            displacedIdentity.ino === originalParentIdentity.ino) {
          fs.renameSync(displacedParent, item.privateRoot);
        }
      }
    }
    expect(identitySnapshot(item.privateRoot)).toEqual(originalParentIdentity);
  });

  test.each(['file', 'symlink'])('publishes owner exclusively and preserves a raced %s collision', async collision => {
    const item = sandbox();
    const ownerPath = path.join(item.lockPath, 'owner.json');
    const sentinel = path.join(item.privateRoot, 'sentinel');
    fs.writeFileSync(sentinel, Buffer.from('sentinel-bytes'));
    let inserted = false;
    let collisionIdentity;
    const { api, events } = makeLock(item, {
      openSync: (args, next) => {
        if (!inserted && String(args[0]).startsWith('/proc/self/fd/') && String(args[0]).endsWith('/owner.json')) {
          inserted = true;
          if (collision === 'file') fs.writeFileSync(ownerPath, Buffer.from('foreign-owner'), { mode: 0o600, flag: 'wx' });
          else fs.symlinkSync(sentinel, ownerPath);
          collisionIdentity = identitySnapshot(ownerPath);
        }
        return next();
      }
    });
    await expect(api.withLock(item.lockPath, () => 'must not run')).rejects.toMatchObject({
      code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'OWNER_PUBLICATION_COLLISION'
    });
    expect(inserted).toBe(true);
    const ownerStat = fs.lstatSync(ownerPath);
    if (collision === 'file') {
      expect(fs.readFileSync(ownerPath)).toEqual(Buffer.from('foreign-owner'));
      expect(ownerStat.isFile()).toBe(true);
    } else {
      expect(ownerStat.isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(ownerPath)).toBe(sentinel);
    }
    expect(fs.readFileSync(sentinel)).toEqual(Buffer.from('sentinel-bytes'));
    expect(identitySnapshot(ownerPath)).toEqual(collisionIdentity);
    expect(lockMutations(events, item.lockPath).filter(event =>
      ['renameSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
  });

  test('refuses pre-existing release tombstones without modifying their identity or bytes', async () => {
    const item = sandbox();
    const tombstone = `${item.lockPath}.releasing-foreign`;
    fs.mkdirSync(tombstone, { mode: 0o700 });
    fs.writeFileSync(path.join(tombstone, 'receipt'), Buffer.from('keep-me'));
    const before = snapshotTree(item.privateRoot);
    const { api, events } = makeLock(item);
    await expect(api.withLock(item.lockPath, () => 'must not run')).rejects.toMatchObject({
      code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'RELEASE_TOMBSTONE_PRESENT'
    });
    expect(snapshotTree(item.privateRoot)).toEqual(before);
    expect(lockMutations(events, item.lockPath).filter(event =>
      ['renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
  });

  test.each(['owner', 'directory'])('refuses a %s replacement before release and preserves foreign state', async replacement => {
    const item = sandbox();
    const { api, events } = makeLock(item);
    let foreignPath;
    let foreignBytes;
    let foreignIdentity;
    let displacedPath;
    let displacedIdentity;
    await expect(api.withLock(item.lockPath, async () => {
      if (replacement === 'owner') {
        const ownerPath = path.join(item.lockPath, 'owner.json');
        const displacedOwner = path.join(item.privateRoot, 'displaced-owner');
        fs.renameSync(ownerPath, displacedOwner);
        fs.writeFileSync(ownerPath, Buffer.from('foreign-replacement'), { mode: 0o600, flag: 'wx' });
        foreignPath = ownerPath;
        foreignBytes = Buffer.from('foreign-replacement');
        foreignIdentity = identitySnapshot(ownerPath);
        displacedPath = displacedOwner;
        displacedIdentity = identitySnapshot(displacedOwner);
      } else {
        displacedPath = path.join(item.privateRoot, 'displaced-directory');
        fs.renameSync(item.lockPath, displacedPath);
        displacedIdentity = identitySnapshot(displacedPath);
        fs.mkdirSync(item.lockPath, { mode: 0o700 });
        foreignPath = path.join(item.lockPath, 'owner.json');
        foreignBytes = Buffer.from('foreign-directory-owner');
        fs.writeFileSync(foreignPath, foreignBytes, { mode: 0o600, flag: 'wx' });
        foreignIdentity = identitySnapshot(foreignPath);
      }
      return 'must not report success';
    })).rejects.toMatchObject({ code: 'CARE_CONTINUITY_LOCK_REFUSED' });
    expect(fs.readFileSync(foreignPath)).toEqual(foreignBytes);
    expect(identitySnapshot(foreignPath)).toEqual(foreignIdentity);
    expect(identitySnapshot(displacedPath)).toEqual(displacedIdentity);
    expect(lockMutations(events, item.lockPath).filter(event => event.operation === 'renameSync')).toEqual([]);
  });

  test('latches a swallowed native owner-read failure and preserves the owned residue', async () => {
    const item = sandbox();
    let failReads = false;
    const ownerPath = path.join(item.lockPath, 'owner.json');
    const { api } = makeLock(item, {
      readFileSync: (args, next) => {
        if (failReads && Number.isSafeInteger(args[0])) {
          const error = new Error('injected owner read failure');
          error.code = 'EIO';
          throw error;
        }
        return next();
      }
    });
    let before;
    await expect(api.withLock(item.lockPath, async () => {
      failReads = true;
      before = { directory: identitySnapshot(item.lockPath), owner: identitySnapshot(ownerPath), bytes: fs.readFileSync(ownerPath) };
      return 'must not report success';
    })).rejects.toMatchObject({ code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'LOCK_OWNER_READ_FAILED' });
    expect(identitySnapshot(item.lockPath)).toEqual(before.directory);
    expect(identitySnapshot(ownerPath)).toEqual(before.owner);
    expect(fs.readFileSync(ownerPath)).toEqual(before.bytes);
  });

  test('surfaces swallowed cleanup failure and preserves the release tombstone residue', async () => {
    const item = sandbox();
    let failRemoval = false;
    const { api, events } = makeLock(item, {
      unlinkSync: (args, next) => {
        if (failRemoval && String(args[0]).endsWith('/owner.json')) {
          const error = new Error('injected owner removal failure');
          error.code = 'EIO';
          throw error;
        }
        return next();
      }
    });
    let ownerBytes;
    let ownerIdentity;
    let directoryIdentity;
    const callbackError = new Error('callback failed before cleanup');
    await expect(api.withLock(item.lockPath, async () => {
      const ownerPath = path.join(item.lockPath, 'owner.json');
      ownerBytes = fs.readFileSync(ownerPath);
      ownerIdentity = identitySnapshot(ownerPath);
      directoryIdentity = identitySnapshot(item.lockPath);
      failRemoval = true;
      throw callbackError;
    })).rejects.toMatchObject({
      code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'LOCK_RELEASE_UNLINK_FAILED', cause: callbackError
    });
    expect(fs.existsSync(item.lockPath)).toBe(false);
    const tombstoneName = fs.readdirSync(item.privateRoot).find(name => name.startsWith('care.lock.releasing-'));
    expect(tombstoneName).toBeDefined();
    const tombstone = path.join(item.privateRoot, tombstoneName);
    expect(identitySnapshot(tombstone)).toEqual(directoryIdentity);
    expect(identitySnapshot(path.join(tombstone, 'owner.json'))).toEqual(ownerIdentity);
    expect(fs.readFileSync(path.join(tombstone, 'owner.json'))).toEqual(ownerBytes);
    expect(events.filter(event => event.operation === 'unlinkSync' &&
      String(event.first).startsWith('/proc/self/fd/') && String(event.first).endsWith('/owner.json'))).toHaveLength(1);
  });

  test('refuses unexpected release contents without renaming or deleting them', async () => {
    const item = sandbox();
    const extraPath = path.join(item.lockPath, 'foreign.bin');
    const nativePath = path.join(item.privateRoot, 'native-operation.bin');
    const { api, events } = makeLock(item);
    let extraIdentity;
    const callbackError = new Error('native callback completed with a later refusal');
    await expect(api.withLock(item.lockPath, async () => {
      fs.writeFileSync(nativePath, Buffer.from('nativepayload'));
      fs.writeFileSync(extraPath, Buffer.from('foreign-content'), { mode: 0o600, flag: 'wx' });
      extraIdentity = identitySnapshot(extraPath);
      throw callbackError;
    })).rejects.toMatchObject({
      code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'LOCK_UNEXPECTED_CONTENTS', cause: callbackError
    });
    expect(fs.readFileSync(nativePath)).toEqual(Buffer.from('nativepayload'));
    expect(fs.readFileSync(extraPath)).toEqual(Buffer.from('foreign-content'));
    expect(identitySnapshot(extraPath)).toEqual(extraIdentity);
    expect(fs.existsSync(path.join(item.lockPath, 'owner.json'))).toBe(true);
    expect(lockMutations(events, item.lockPath).filter(event =>
      ['renameSync', 'rmSync', 'unlinkSync', 'rmdirSync'].includes(event.operation))).toEqual([]);
  });

  test.each(['fsImpl', 'token', 'ownerPayload', 'startupRecovery', 'isOwnerAlive', 'busyError'])
    ('rejects caller override of native lock control %s', async key => {
      const item = sandbox();
      const { api } = makeLock(item);
      await expect(api.withLock(item.lockPath, () => 'must not run', { [key]: key === 'startupRecovery' ? false : null }))
        .rejects.toMatchObject({ code: 'CARE_CONTINUITY_LOCK_REFUSED', reason: 'CALLER_LOCK_CONTROL_FORBIDDEN' });
      expect(fs.existsSync(item.lockPath)).toBe(false);
    });
});

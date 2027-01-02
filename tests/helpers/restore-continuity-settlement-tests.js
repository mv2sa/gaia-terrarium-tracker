'use strict';

const { acquireRestoreLock, writeRestoreJobRecord } = require('../../lib/restore-jobs');

module.exports = function registerSettlementTests({ f, event, bytes, snapshot, staged, failWrites, fault, reload, loseReadback }) {
  const { fs, path } = f;

  function age(t) {
    const createdAt = Date.now() - 3600000;
    t.router.restoreJobs.get(t.id).createdAt = createdAt;
    writeRestoreJobRecord(t.recordPath, { ...t.record(), createdAt });
  }

  test('expired boundary survives both failed publications and missing ownership until explicit recovery', async () => {
    const t = await staged();
    age(t);
    const write = failWrites(t, record => ['applied', 'interrupted'].includes(record.status));
    try { await t.apply(t.client).expect(500); } finally { write.mockRestore(); }
    expect(t.record()).toMatchObject({ status: 'applying', continuityCheckpoint: { phase: 'roll_forward_boundary' } });
    expect((await t.service.snapshot()).events).toEqual([event]);
    const original = [t.evidence(), snapshot(), bytes(t.lock)];
    const parked = path.join(f.testDir, 'original-boundary');
    fs.renameSync(t.lock, parked);
    const next = t.mount();
    await next.router.cleanupRestoreJobs();
    expect(await t.status(next.client)).toMatchObject({ status: 'interrupted', checkpoint_phase: 'roll_forward_boundary' });
    await t.abort(next.client).expect(409);
    await t.apply(next.client).expect(409);
    expect([bytes(t.lock), next.router.restoreBlocked()]).toEqual([null, true]);
    acquireRestoreLock(t.lock, t.id);
    const wrong = bytes(t.lock);
    await t.apply(next.client).expect(409);
    expect([t.evidence(), snapshot(), bytes(parked), bytes(t.lock)]).toEqual([...original, wrong]);
    fs.unlinkSync(t.lock);
    fs.renameSync(parked, t.lock);
    expect((await t.apply(next.client).expect(200)).body).toMatchObject({ additions: 0, no_ops: 1 });
    expect(snapshot()).toEqual(original[1]);
    expect([t.router.restoreBlocked(), await reload(t.router), (await t.status(t.client)).status]).toEqual([false, true, 'applied']);
    await t.get(t.mount().client).expect(404);
    await t.subsequent(next.client);
  });

  test.each(['origin', 'peer', 'expired remount'])('publication after final unlink needs verified Finish from %s', async actor => {
    const t = await staged();
    const peer = t.mount();
    age(t);
    peer.router.restoreJobs.get(t.id).createdAt = t.record().createdAt;
    const { unlinkSync, fsyncSync } = fs;
    let removed = false;
    let failed = false;
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      unlinkSync(file);
      if (file === t.renamed) removed = true;
    });
    const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (removed && !failed && fs.fstatSync(fd).isDirectory()) { failed = true; throw fault(); }
      return fsyncSync(fd);
    });
    try { await t.apply(t.client).expect(500); } finally { sync.mockRestore(); unlink.mockRestore(); }
    expect([removed, failed, bytes(t.lock), bytes(t.renamed)]).toEqual([true, true, null, null]);
    const original = [t.evidence(), snapshot()];
    const saved = t.record();
    const next = t.mount();
    for (const instance of [t, peer, next]) {
      await instance.router.cleanupRestoreJobs();
      expect(await t.status(instance.client)).toMatchObject({ status: 'applied', completion_pending: true });
      expect([instance.router.restoreBlocked(), await reload(instance.router)]).toEqual([true, false]);
      await t.abort(instance.client).expect(409);
      expect((await t.sibling.apply(instance.client).expect(409)).body.code).toBe('RESTORE_LOCKED');
    }
    expect([t.evidence(), snapshot()]).toEqual(original);
    const client = { origin: t, peer, 'expired remount': next }[actor].client;
    writeRestoreJobRecord(t.recordPath, { ...saved, appliedAt: saved.appliedAt + 1 });
    await t.apply(client, { completion_only: true }).expect(409);
    expect(peer.router.restoreBlocked()).toBe(true);
    writeRestoreJobRecord(t.recordPath, saved);
    const reply = await t.apply(client, { completion_only: true }).expect(200);
    expect(reply.body).toEqual({ ...saved.result, idempotent_replay: true });
    expect([t.evidence(), snapshot(), t.merge.mock.calls.length]).toEqual([...original, 1]);
    for (const instance of [t, peer, next]) {
      expect((await t.status(instance.client)).completion_pending).toBeUndefined();
      expect([instance.router.restoreBlocked(), await reload(instance.router)]).toEqual([false, true]);
    }
    await t.get(t.mount().client).expect(404);
    await t.subsequent(t.client);
  });

  test.each(['review', 'publish', 'cancel', 'expire'])('second intent read loss: peer settlement permits origin %s', async phase => {
    const t = await staged();
    const peer = t.mount();
    const { readFileSync } = fs;
    let reads = 0;
    const write = failWrites(t, record => record.status === 'applying');
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      const data = readFileSync(file, ...args);
      if (file === t.recordPath && JSON.parse(data).continuityRelease && ++reads === 2) throw fault();
      return data;
    });
    try { await t.apply(t.client).expect(409); } finally { read.mockRestore(); write.mockRestore(); }
    expect([reads, t.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual([2, true, true]);
    const held = t.evidence();
    await t.abort(t.client).expect(409);
    expect(t.evidence()).toEqual(held);
    t.router.restoreLockState.activeJobId = t.sibling.id;
    await t.preview(peer.client).expect(200);
    expect([t.router.restoreLockState.activeJobId, t.router.restoreBlocked()]).toEqual([t.sibling.id, true]);
    t.router.restoreLockState.activeJobId = null;
    expect([t.router.restoreBlocked(), await reload(t.router), bytes(t.lock)]).toEqual([false, true, null]);
    expect(await t.status(t.client)).toMatchObject({ status: 'previewed', continuity_abort_allowed: true });
    let after;
    if (['cancel', 'expire'].includes(phase)) {
      if (phase === 'cancel') await t.abort(t.client).expect(200);
      else {
        t.router.restoreOperationInFlight.add(t.sibling.id);
        try { await t.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
        finally { t.router.restoreOperationInFlight.delete(t.sibling.id); }
        await t.get(t.client).expect(404);
      }
      after = t.evidence();
      t.intact();
      await t.sibling.apply(t.client).expect(200);
    } else {
      if (phase === 'review') await t.preview(t.client).expect(200);
      else expect(t.record().status).toBe('previewed');
      await t.apply(phase === 'publish' ? peer.client : t.client).expect(200);
      const status = await t.status(t.client);
      after = [status.status, status.checkpoint_phase, status.completion_pending];
      await t.subsequent(t.client);
    }
    expect(after).toEqual(['cancel', 'expire'].includes(phase) ? [null, null] : ['applied', 'publication', undefined]);
    expect((await t.service.snapshot()).events).toEqual([event]);
  });

  test.each(['legacy', 'legacy failure', 'staged'])('first execution owner excludes the opposite path: %s', async phase => {
    const t = await staged();
    const restored = { id: 'added', name: 'Added', role: 'animal', has_camera: false, has_sensors: false };
    const buffer = Buffer.from('{"synthetic":true}');
    const archive = await f.archiveFor({ terrariums: [restored], files: [{ path: 'notes/added/config.json', buffer }] });
    let competing;
    let once = true;
    const other = f.mountedBackup({ nowFn: Date.now, crypto: require('node:crypto'), buildRestorePreview: async options => {
      if (once && phase !== 'staged') {
        once = false;
        competing = await t.apply(t.client);
        if (phase === 'legacy failure') throw fault();
      }
      return f.buildRestorePreview(options);
    } });
    const legacy = () => other.client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64') });
    const before = [t.evidence(), snapshot(), 0];
    let observed;
    if (phase === 'staged') {
      const merge = t.service.applyMergeAtBoundary.bind(t.service);
      t.service.applyMergeAtBoundary = async (...args) => {
        if (once) { once = false; competing = await legacy(); }
        return merge(...args);
      };
      await t.apply(t.client).expect(200);
    } else {
      await legacy().expect(phase === 'legacy' ? 200 : 500);
      observed = [t.evidence(), snapshot(), t.merge.mock.calls.length];
    }
    expect(observed).toEqual(phase === 'staged' ? undefined : before);
    expect(competing).toMatchObject({ status: 409, body: { code: 'RESTORE_LOCKED' } });
    expect([bytes(t.lock), other.router.restoreBlocked(), t.router.restoreBlocked()]).toEqual([null, false, false]);
    if (phase !== 'legacy') await legacy().expect(200);
    else expect(f.loadRegistry().terrariums.map(row => row.id)).toContain('added');
    expect(bytes(path.join(f.notesDir, 'added/config.json'))).toEqual(buffer);
    if (phase !== 'staged') await t.apply(t.client).expect(200);
    else expect(t.record().status).toBe('applied');
    await t.subsequent(t.client);
  }, 15000);

  test.each(['probe', 'intent', 'clearing'].flatMap(step => ['fstat', 'lstat', 'final stat'].map(point => [step, point])))(
    'retains the exclusive %s descriptor across a transient %s failure', async (step, point) => {
      const t = await staged();
      const { openSync, fstatSync, lstatSync, unlinkSync } = fs;
      const fail = failWrites(t, record => step !== 'probe' && record.status === 'applying');
      let tmp, descriptor, owned, failed = false, writes = 0, stats = 0;
      const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
        const fd = openSync(file, flags, ...args);
        if (flags === 'wx' && String(file).includes(`${path.basename(t.recordPath)}.`) &&
            writes++ === { probe: 0, intent: 2, clearing: 3 }[step]) {
          tmp = file;
          descriptor = fd;
          owned = fstatSync(fd).ino;
        }
        return fd;
      });
      const stat = jest.spyOn(fs, 'fstatSync').mockImplementation((fd, ...args) => {
        if (fd === descriptor && point !== 'lstat' && ++stats === (point === 'fstat' ? 1 : 2)) {
          failed = true;
          throw fault();
        }
        return fstatSync(fd, ...args);
      });
      const inspect = jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
        if (file === tmp && !failed && point === 'lstat') { failed = true; throw fault(); }
        return lstatSync(file, ...args);
      });
      const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
        if (file === tmp) throw fault();
        return unlinkSync(file);
      });
      let reply;
      try { reply = await t.apply(t.client); }
      finally { unlink.mockRestore(); inspect.mockRestore(); stat.mockRestore(); open.mockRestore(); fail.mockRestore(); }
      expect([failed, reply.status >= 400, fs.statSync(tmp).ino, await reload(t.router)]).toEqual([true, true, owned, false]);
      const before = t.evidence();
      await t.router.cleanupRestoreJobs();
      expect([bytes(tmp), t.evidence(), (await t.service.snapshot()).events]).toEqual([null, before, []]);
      await t.apply(t.client).expect(200);
      expect(await reload(t.router)).toBe(true);
      await t.subsequent(t.client);
    });

  test.each(['review', 'diagnostic', 'boundary', 'publication', 'interrupted'])(
    'failed %s rename retains only its own temporary until cleanup and explicit recovery', async phase => {
      const reviewing = ['review', 'diagnostic'].includes(phase);
      const t = await staged(reviewing);
      const runtime = require('../../lib/runtime-lifecycle').createRuntimeLifecycle();
      const next = f.mountedBackup({ nowFn: Date.now, continuityService: t.service, runtimeLifecycle: runtime,
        setIntervalFn: callback => ({ callback, unref: jest.fn() }), clearIntervalFn: jest.fn() });
      const { renameSync, unlinkSync } = fs;
      const statuses = { review: ['previewed'], diagnostic: ['previewed', 'failed'], boundary: ['applying'],
        publication: ['applied'], interrupted: ['applied', 'interrupted'] }[phase];
      const blocked = [];
      const attempted = [];
      const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === t.recordPath && statuses.includes(JSON.parse(bytes(from)).status)) {
          attempted.push(JSON.parse(bytes(from)).status);
          blocked.push(from);
          throw fault();
        }
        return renameSync(from, to);
      });
      const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
        if (blocked.includes(file) && blocked.length === statuses.length) throw fault();
        return unlinkSync(file);
      });
      let reply;
      try { reply = await (reviewing ? t.preview(next.client) : t.apply(next.client)); }
      finally { unlink.mockRestore(); rename.mockRestore(); }
      expect(reply.status).toBeGreaterThanOrEqual(400);
      expect(attempted).toEqual(statuses);
      expect(blocked.filter(file => fs.existsSync(file))).toEqual([blocked.at(-1)]);
      expect(JSON.parse(bytes(blocked.at(-1))).status).toBe(statuses.at(-1));
      expect(await reload(next.router)).toBe(false);
      const original = [t.evidence(), bytes(t.lock), snapshot()];
      const keep = blocked.at(-1);
      const parked = path.join(f.testDir, 'owned-temp');
      fs.renameSync(keep, parked);
      fs.writeFileSync(keep, bytes(parked), { flag: 'wx', mode: 0o600 });
      const inode = fs.statSync(keep).ino;
      next.router.restoreJobCleanupTimer.callback();
      expect(() => t.mount()).toThrow();
      expect([bytes(keep), fs.statSync(keep).ino, await reload(next.router)]).toEqual([bytes(parked), inode, false]);
      fs.unlinkSync(keep);
      expect(await runtime.shutdown('SIGTERM')).toMatchObject({ status: 'drained' });
      expect([t.evidence(), bytes(t.lock), snapshot(), blocked.some(file => fs.existsSync(file))]).toEqual([...original, false]);
      const reopened = t.mount();
      const nextStatus = reviewing ? (await t.preview(reopened.client)).status : (await t.status(reopened.client)).status;
      expect(nextStatus).toBe(reviewing ? 200 : 'interrupted');
      await t.apply(reopened.client).expect(200);
      expect(await reload(reopened.router)).toBe(true);
      await t.subsequent(reopened.client);
    }, 15000);

  async function blockedPeers(t, instances) {
    const archive = await f.archiveFor({ files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{}') }] });
    const before = [t.evidence(), snapshot(), bytes(t.lock)];
    for (const { router, client } of instances) {
      expect(router.restoreBlocked()).toBe(true);
      const stagedReply = await t.sibling.apply(client).expect(409);
      const legacy = await client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64') }).expect(409);
      for (const reply of [stagedReply, legacy]) expect(reply.body).toMatchObject({ code: 'RESTORE_LOCKED', held_by: t.id });
      await t.abort(client).expect(409);
    }
    expect([t.evidence(), snapshot(), bytes(t.lock)]).toEqual(before);
    t.intact();
  }

  async function restoreOriginalLegacyLock(phase) {
    const t = await staged();
    const peer = t.mount();
    const boundary = { ...t.record(), status: 'interrupted', mode: 'additive',
      continuityCheckpoint: { phase: 'roll_forward_boundary', at: 1234 } };
    writeRestoreJobRecord(t.recordPath, boundary);
    const parked = path.join(f.testDir, 'retained-owner');
    acquireRestoreLock(t.lock, t.id);
    const before = [t.evidence(), snapshot(), bytes(t.lock)];
    if (phase === 'absent first') fs.renameSync(t.lock, parked);
    if (phase === 'contradiction first') fs.chmodSync(t.lock, 0o640);
    const origin = t.mount();
    if (phase === 'contradiction first') fs.chmodSync(t.lock, 0o600);
    if (phase !== 'absent first') fs.renameSync(t.lock, parked);
    const next = t.mount();
    await blockedPeers(t, [t, peer, origin, next]);
    for (const instance of [origin, next]) await t.apply(instance.client).expect(409);
    expect([bytes(t.lock), t.merge.mock.calls.length]).toEqual([null, 0]);
    fs.copyFileSync(parked, t.lock);
    const copy = fs.statSync(t.lock).ino;
    await t.apply(t.mount().client).expect(409);
    expect(fs.statSync(t.lock).ino).toBe(copy);
    fs.unlinkSync(t.lock);
    fs.renameSync(parked, t.lock);
    expect([t.evidence(), snapshot(), bytes(t.lock)]).toEqual(before);
    return { t, peer, origin, next, before };
  }

  test('legacy boundary ownership: retained', async () => {
    const { t, peer, origin, next } = await restoreOriginalLegacyLock('retained');
    expect((await t.apply(next.client).expect(200)).body.additions).toBe(1);
    for (const instance of [t, peer, origin, next, t.mount()]) {
      expect(await t.status(instance.client)).toMatchObject({ status: 'applied', checkpoint_phase: 'publication' });
      expect(instance.router.restoreBlocked()).toBe(false);
    }
    await t.subsequent(origin.client);
  });

  test.each(['absent first', 'contradiction first'])('legacy boundary ownership: %s', async phase => {
    const { t, before } = await restoreOriginalLegacyLock(phase);
    await t.apply(t.mount().client).expect(409);
    expect([t.evidence(), snapshot(), bytes(t.lock), t.merge.mock.calls.length]).toEqual([...before, 0]);
    t.intact();
  });

  async function publishAfterLostAcknowledgement(phase) {
    const t = await staged();
    const peer = t.mount();
    const original = await loseReadback(t, t.apply, record => record.status === 'applying');
    const boundary = JSON.parse(original);
    const saved = path.join(f.testDir, 'held-owner');
    fs.renameSync(t.lock, saved);
    await blockedPeers(t, [t, peer]);
    const next = t.mount();
    await blockedPeers(t, [next]);
    await t.apply(next.client).expect(409);
    fs.renameSync(saved, t.lock);
    const held = bytes(t.lock);
    writeRestoreJobRecord(t.recordPath, { ...boundary, continuityCheckpoint: {
      ...boundary.continuityCheckpoint, at: boundary.continuityCheckpoint.at + 1
    } });
    const contrary = t.evidence();
    await t.apply(t.mount().client).expect(409);
    expect([t.evidence(), bytes(t.lock), (await t.service.snapshot()).events]).toEqual([contrary, held, []]);
    writeRestoreJobRecord(t.recordPath, boundary);
    if (phase === 'independent hold') t.router.restoreLockState.activeJobId = t.sibling.id;
    const actor = phase === 'origin' ? t : next;
    const result = await t.apply(actor.client).expect(200);
    expect(result.body.additions).toBe(1);
    const publication = t.record();
    expect(publication.continuityCheckpoint.owner).toEqual(boundary.continuityCheckpoint.owner);
    expect(publication.result).toEqual(result.body);
    return { t, peer, next, publication };
  }

  async function expectSettledPublication({ t, peer, next, publication }) {
    for (const instance of [t, peer, next, t.mount()]) {
      const status = await t.status(instance.client);
      expect([status.status, status.completion_pending, instance.router.restoreBlocked()]).toEqual(['applied', undefined, false]);
      await t.abort(instance.client).expect(409);
    }
    expect(t.router.restoreJobs.get(t.id)).toEqual(publication);
    expect(t.merge).toHaveBeenCalledTimes(2);
    await t.subsequent(t.client);
  }

  test.each(['origin', 'remount'])('lost boundary acknowledgement follows exact publication: %s', async phase => {
    await expectSettledPublication(await publishAfterLostAcknowledgement(phase));
  });

  test('lost boundary acknowledgement follows exact publication: independent hold', async () => {
    const state = await publishAfterLostAcknowledgement('independent hold');
    const { t } = state;
    expect([t.router.restoreLockState.activeJobId, t.router.restoreBlocked()]).toEqual([t.sibling.id, true]);
    t.router.restoreLockState.activeJobId = null;
    await expectSettledPublication(state);
  });

  async function failBeforeBoundary(phase) {
    const t = await staged();
    const prior = t.record();
    let peer;
    t.merge.mockImplementationOnce(async () => {
      peer = t.mount();
      const live = peer.router.restoreJobs.get(t.id);
      expect(live).toEqual({ ...prior, status: 'interrupted' });
      if (phase === 'stronger mirror') live.createdAt++;
      throw fault();
    });
    const write = failWrites(t, record => phase === 'prior review' && record.status === 'failed');
    try { await t.apply(t.client).expect(409); } finally { write.mockRestore(); }
    const record = t.record();
    expect(record.status).toBe(phase === 'prior review' ? 'previewed' : 'failed');
    expect([bytes(t.lock), bytes(t.renamed), (await t.service.snapshot()).events]).toEqual([null, null, []]);
    const stronger = phase === 'stronger mirror';
    expect(peer.router.restoreBlocked()).toBe(stronger);
    return { t, peer, record, stronger };
  }

  async function abortFromRemount({ t, peer, record, stronger }) {
    const next = t.mount();
    expect(next.router.restoreJobs.get(t.id)).toEqual(record);
    t.intact();
    await t.abort(next.client).expect(200);
    expect(peer.router.restoreBlocked()).toBe(stronger);
    expect(t.evidence()).toEqual([null, null]);
    t.intact();
  }

  test.each(['failed', 'prior review'])('peer mounted under the pre-boundary lock: %s', async phase => {
    const state = await failBeforeBoundary(phase);
    const { t, peer, record } = state;
    expect(peer.router.restoreJobs.get(t.id)).toEqual(record);
    expect((await t.status(peer.client)).continuity_abort_allowed).toBe(true);
    await abortFromRemount(state);
  });

  test('peer mounted under the pre-boundary lock: stronger mirror', async () => {
    await abortFromRemount(await failBeforeBoundary('stronger mirror'));
  });

  test('a pending boundary keeps its mirror until the exact peer publication settles', async () => {
    const t = await staged();
    const boundary = JSON.parse(await loseReadback(t, t.apply, record => record.status === 'applying'));
    const next = t.mount();
    const receipt = JSON.parse(await loseReadback(t, () => t.apply(next.client), record => record.status === 'applied'));
    expect(receipt.continuityCheckpoint.owner).toEqual(boundary.continuityCheckpoint.owner);
    const before = snapshot();
    const live = t.router.restoreJobs.get(t.id);
    const prior = JSON.stringify(live);
    writeRestoreJobRecord(t.recordPath, { ...receipt, appliedAt: receipt.appliedAt + 1 });
    const contrary = [t.evidence(), bytes(t.lock)];
    await t.apply(t.mount().client, { completion_only: true }).expect(409);
    await t.abort(t.client).expect(409);
    expect([t.evidence(), bytes(t.lock), JSON.stringify(live), t.router.restoreBlocked()]).toEqual([...contrary, prior, true]);
    writeRestoreJobRecord(t.recordPath, receipt);
    await t.apply(next.client, { completion_only: true }).expect(200);
    expect(live).toEqual(receipt);
    expect([snapshot(), t.router.restoreBlocked(), t.merge.mock.calls.length]).toEqual([before, false, 2]);
    await t.subsequent(t.client);
  });

  test.each(['sync', 'record after sync', 'owner after sync'])('recovered authority mutation requires %s', async phase => {
    const t = await staged();
    const original = await loseReadback(t, t.apply, record => record.status === 'applying');
    const next = t.mount();
    const dir = fs.statSync(path.dirname(t.lock));
    const held = bytes(t.lock);
    const parked = path.join(f.testDir, 'sync-owner');
    const before = snapshot();
    const { fsyncSync } = fs;
    let reached = false;
    let atSync;
    next.router.onRestoreMutation = jest.fn();
    const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      const stat = fs.fstatSync(fd);
      if (reached || stat.dev !== dir.dev || stat.ino !== dir.ino) return fsyncSync(fd);
      reached = true;
      atSync = [snapshot(), bytes(t.lock), bytes(t.recordPath)];
      if (phase === 'sync') throw fault();
      fsyncSync(fd);
      if (phase === 'record after sync') writeRestoreJobRecord(t.recordPath, { ...t.record(), createdAt: 1 });
      else fs.renameSync(t.lock, parked);
    });
    let reply;
    try { reply = await t.apply(next.client); } finally { sync.mockRestore(); }
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(atSync).toEqual([before, held, original]);
    expect(next.router.onRestoreMutation).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    if (phase === 'record after sync') writeRestoreJobRecord(t.recordPath, JSON.parse(original));
    if (phase === 'owner after sync') fs.renameSync(parked, t.lock);
    expect([bytes(t.recordPath), bytes(t.lock)]).toEqual([original, held]);
    t.intact();
    await t.apply(next.client).expect(200);
    expect(next.router.onRestoreMutation).toHaveBeenCalledTimes(1);
    expect(t.router.restoreBlocked()).toBe(false);
    await t.subsequent(next.client);
  });

  test.each(['origin', 'remount'])('unconfirmed boundary with the original review still installed: %s', async actor => {
    const t = await staged();
    const before = [t.evidence(), snapshot()];
    let proposed = false;
    let missed = false;
    const { readFileSync } = fs;
    const write = failWrites(t, record => {
      proposed = record.status === 'applying';
      return proposed;
    });
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (proposed && file === t.recordPath) { missed = true; throw fault(); }
      return readFileSync(file, ...args);
    });
    try { await t.apply(t.client).expect(409); } finally { read.mockRestore(); write.mockRestore(); }
    expect([proposed, missed, t.evidence(), snapshot()]).toEqual([true, true, ...before]);
    const held = bytes(t.lock);
    const original = `${t.lock}.original`;
    const peer = t.mount();
    await t.abort(peer.client).expect(409);
    fs.renameSync(t.lock, original);
    fs.copyFileSync(original, t.lock);
    try { await t.apply(peer.client).expect(409); } finally { fs.renameSync(original, t.lock); }
    expect([t.evidence(), snapshot(), bytes(t.lock), t.merge.mock.calls.length]).toEqual([...before, held, 1]);
    const client = actor === 'origin' ? t.client : peer.client;
    expect((await t.apply(client).expect(200)).body.additions).toBe(1);
    for (const instance of [t, peer, t.mount()]) {
      expect([(await t.status(instance.client)).status, instance.router.restoreBlocked()]).toEqual(['applied', false]);
    }
    await t.subsequent(client);
  });

  test.each(['matching', 'changed', 'independent'])('successful preflight mirror through boundary and publication: %s', async kind => {
    const t = await staged();
    const merge = t.merge.getMockImplementation();
    const prior = t.record();
    let peer;
    t.merge.mockImplementationOnce((...args) => {
      peer = t.mount();
      if (kind === 'changed') peer.router.restoreJobs.get(t.id).createdAt++;
      if (kind === 'independent') peer.router.restoreLockState.activeJobId = t.sibling.id;
      return merge(...args);
    });
    const receipt = (await t.apply(t.client).expect(200)).body;
    const saved = t.record();
    expect([saved.status, saved.result, t.merge.mock.calls.length]).toEqual(['applied', receipt, 1]);
    const changed = { ...prior, status: 'interrupted', createdAt: prior.createdAt + 1 };
    expect(peer.router.restoreJobs.get(t.id)).toEqual(kind === 'changed' ? changed : saved);
    expect(peer.router.restoreBlocked()).toBe(kind !== 'matching');
    expect(peer.router.restoreLockState.activeJobId).toBe({ matching: null, changed: t.id, independent: t.sibling.id }[kind]);
    await t.subsequent(t.client);
  });

  test.each(['createdAt', 'appliedAt', 'previewedAt'])('interrupted publication must retain its exact %s', async field => {
    const t = await staged();
    const write = failWrites(t, record => record.status === 'applied');
    try { await t.apply(t.client).expect(500); } finally { write.mockRestore(); }
    const saved = t.record();
    expect(saved).toMatchObject({ status: 'interrupted', result: { additions: 1 }, continuityCheckpoint: { phase: 'publication' } });
    const before = [bytes(t.lock), snapshot(), fs.statSync(t.lock).ino];
    writeRestoreJobRecord(t.recordPath, { ...saved, [field]: saved[field] + 1 });
    const contrary = t.evidence();
    const peer = t.mount();
    await t.apply(peer.client).expect(409);
    await t.abort(t.client).expect(409);
    expect([bytes(t.lock), snapshot(), fs.statSync(t.lock).ino, t.evidence()]).toEqual([...before, contrary]);
    expect([t.router.restoreBlocked(), t.merge.mock.calls.length]).toEqual([true, 1]);
    t.intact();
    writeRestoreJobRecord(t.recordPath, saved);
    const next = t.mount();
    expect((await t.apply(next.client).expect(200)).body).toEqual(saved.result);
    expect(t.record()).toEqual({ ...saved, status: 'applied', error: null });
    expect([snapshot(), t.router.restoreBlocked(), next.router.restoreBlocked()]).toEqual([before[1], false, false]);
    await t.subsequent(next.client);
  });
}

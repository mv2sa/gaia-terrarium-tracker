'use strict';

// Exercise real creation and cleanup on the private fixture. Scope faults to
// the exclusive lock descriptor; other files can reuse the number after close.
function observeCreation(fs, lock, fault) {
  const { openSync, closeSync, fstatSync, statSync, lstatSync, writeFileSync, fsyncSync } = fs;
  const events = [];
  let descriptor;
  let unavailable = true;
  const fail = () => { throw new Error(`synthetic creation ${fault}`); };
  const inspect = original => (file, options) => {
    if (file === lock && options?.bigint && unavailable) fail();
    return original(file, options);
  };
  const stat = jest.spyOn(fs, 'statSync').mockImplementation(inspect(statSync));
  const lstat = jest.spyOn(fs, 'lstatSync').mockImplementation(inspect(lstatSync));
  const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
    if (file === lock && unavailable && (flags & fs.constants.O_NONBLOCK)) fail();
    if (file !== lock || !(flags & fs.constants.O_EXCL)) return openSync(file, flags, ...args);
    events.push('create');
    if (fault === 'create') fail();
    descriptor = openSync(file, flags, ...args);
    return descriptor;
  });
  const metadata = jest.spyOn(fs, 'fstatSync').mockImplementation((fd, options) => {
    if (fd === descriptor && options?.bigint) {
      events.push('identity');
      if (unavailable && fault === 'metadata') fail();
    }
    return fstatSync(fd, options);
  });
  const write = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
    if (file === descriptor) {
      events.push('write');
      if (fault === 'short') fail();
    }
    writeFileSync(file, ...args);
    if (file === descriptor && fault === 'write') fail();
  });
  const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (fd === descriptor) {
      events.push('sync');
      if (fault === 'sync') fail();
    }
    fsyncSync(fd);
  });
  const close = jest.spyOn(fs, 'closeSync').mockImplementation(fd => {
    if (fd !== descriptor) return closeSync(fd);
    events.push('close');
    descriptor = undefined;
    closeSync(fd);
    if (fault === 'close') fail();
  });
  return {
    events,
    readable() { unavailable = false; },
    held: () => descriptor !== undefined && fstatSync(descriptor).ino === statSync(lock).ino,
    restore() {
      for (const spy of [close, sync, write, metadata, open, lstat, stat]) spy.mockRestore();
    }
  };
}

module.exports = function registerCreationTests({ fs, stage, mount, mountedBackup }) {
  test.each(['Apply', 'Abort'])('only the exclusive owner can resume after all path reads fail: %s', async action => {
    const t = await stage();
    const original = t.evidence();
    const trace = observeCreation(fs, t.lock, 'inspection');
    try {
      await t.apply(t.origin.client).expect(500);
      expect(trace.events).toEqual(['create', 'identity', 'write', 'sync', 'close']);
      trace.readable();
      const before = t.evidence();
      expect(before).toEqual([...original.slice(0, 2), expect.any(Array), ...original.slice(3)]);
      const peer = mount();
      const parked = `${t.lock}.original`;
      fs.renameSync(t.lock, parked);
      try {
        await t.apply(peer.client).expect(409);
        await t.origin.client.post(`${t.url}/abort`).expect(409);
        expect(t.evidence()).toEqual(original);
        fs.copyFileSync(parked, t.lock);
        const replacement = t.evidence();
        expect(replacement[2]).toEqual([expect.any(Number), before[2][1]]);
        expect(replacement[2][0]).not.toBe(before[2][0]);
        await t.apply(t.origin.client).expect(409);
        await peer.client.post(`${t.url}/abort`).expect(409);
        expect([t.evidence(), t.origin.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual([replacement, true, true]);
      } finally { fs.renameSync(parked, t.lock); }
      await t.apply(peer.client, { sha256: '0'.repeat(64) }).expect(409);
      expect(t.evidence()).toEqual(before);
      const request = action === 'Apply' ? t.apply(peer.client) : peer.client.post(`${t.url}/abort`);
      await request.expect(200);
      expect([t.job.status, t.origin.router.restoreBlocked(), peer.router.restoreBlocked(), fs.existsSync(t.lock)])
        .toEqual([action === 'Apply' ? 'applied' : 'aborted', false, false, false]);
      expect(t.targets().slice(2)).toEqual(original.slice(5));
      expect(trace.events).toEqual(['create', 'identity', 'write', 'sync', 'close']);
    } finally { trace.restore(); }
  });

  test.each(['write', 'sync', 'close'])('lost %s acknowledgment retains the exact owner and closes once', async fault => {
    const t = await stage();
    const original = t.evidence();
    const trace = observeCreation(fs, t.lock, fault);
    try {
      await t.apply(t.origin.client).expect(500);
      trace.readable();
      expect(trace.events).toEqual(['create', 'identity', 'write', ...(fault === 'write' ? [] : ['sync']), 'close']);
      expect(t.evidence()).toEqual([...original.slice(0, 2), expect.any(Array), ...original.slice(3)]);
      expect(t.origin.router.restoreBlocked()).toBe(true);
      await t.apply(t.origin.client).expect(200);
      expect([t.job.status, fs.existsSync(t.lock), t.origin.router.restoreBlocked()]).toEqual(['applied', false, false]);
      expect(t.targets().slice(2)).toEqual(original.slice(5));
      expect(trace.events.filter(event => event === 'create' || event === 'close')).toEqual(['create', 'close']);
    } finally { trace.restore(); }
  });

  test('delayed creator metadata authenticates the parked original even when the first readable path is a copy', async () => {
    const t = await stage();
    const trace = observeCreation(fs, t.lock, 'metadata');
    try {
      await t.apply(t.origin.client).expect(500);
      expect(trace.held()).toBe(true);
      const before = t.evidence();
      const parked = `${t.lock}.original`;
      fs.renameSync(t.lock, parked);
      fs.copyFileSync(parked, t.lock);
      trace.readable();
      const replacement = t.evidence();
      const peer = mount();
      try {
        await peer.client.post(`${t.url}/abort`).expect(409);
        await t.apply(t.origin.client).expect(409);
        expect([trace.held(), t.evidence(), peer.router.restoreBlocked()]).toEqual([false, replacement, true]);
        expect(replacement[2][0]).not.toBe(before[2][0]);
        expect(replacement[2][1]).toBe(before[2][1]);
      } finally { fs.renameSync(parked, t.lock); }
      expect(t.evidence()).toEqual(before);
      await peer.client.post(`${t.url}/abort`).expect(200);
      expect(t.evidence()).toEqual([null, null, null, ...before.slice(3)]);
      expect([t.origin.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual([false, false]);
      expect(trace.events.filter(event => event === 'close')).toEqual(['close']);
    } finally { trace.restore(); }
  });

  test('a failed exclusive open creates no owner and leaves sibling data intact', async () => {
    const t = await stage();
    const targets = t.targets();
    const trace = observeCreation(fs, t.lock, 'create');
    try { await t.apply(t.origin.client).expect(500); } finally { trace.restore(); }
    expect(trace.events).toEqual(['create']);
    expect([fs.existsSync(t.lock), t.origin.router.restoreBlocked(), t.targets()]).toEqual([false, false, targets]);
  });

  test('incomplete lock contents cannot authorize release even on the same inode', async () => {
    const t = await stage();
    const trace = observeCreation(fs, t.lock, 'short');
    try { await t.apply(t.origin.client).expect(500); } finally { trace.restore(); }
    expect(trace.events).toEqual(['create', 'identity', 'write', 'close']);
    expect(fs.statSync(t.lock).size).toBe(0);
    const before = t.evidence();
    await t.apply(t.origin.client).expect(409);
    await t.origin.client.post(`${t.url}/abort`).expect(409);
    expect([t.evidence(), t.origin.router.restoreBlocked()]).toEqual([before, true]);
  });

  test.each(['timer', 'shutdown', 'unavailable'])('the creator descriptor closes on %s without releasing the lock', async phase => {
    const runtime = require('../../lib/runtime-lifecycle').createRuntimeLifecycle();
    const t = await stage(mountedBackup({ nowFn: Date.now, runtimeLifecycle: runtime,
      setIntervalFn: callback => ({ callback, unref: jest.fn() }), clearIntervalFn: jest.fn() }));
    const trace = observeCreation(fs, t.lock, 'metadata');
    try {
      await t.apply(t.origin.client).expect(500);
      const before = t.evidence();
      expect(trace.held()).toBe(true);
      if (phase !== 'unavailable') trace.readable();
      if (phase === 'timer') t.origin.router.restoreJobCleanupTimer.callback();
      expect(trace.held()).toBe(phase !== 'timer');
      const result = await runtime.shutdown('SIGTERM');
      expect(result).toMatchObject(phase === 'unavailable'
        ? { status: 'failed', failures: ['backup:restore-cleanup'] } : { status: 'drained' });
      expect([trace.held(), t.evidence()]).toEqual([false, before]);
      trace.readable();
      const peer = mount();
      expect(peer.router.restoreBlocked()).toBe(true);
      await peer.client.post(`${t.url}/abort`).expect(phase === 'unavailable' ? 409 : 200);
      expect(t.evidence()).toEqual(phase === 'unavailable' ? before : [null, null, null, ...before.slice(3)]);
      expect(trace.events.filter(event => event === 'close')).toEqual(['close']);
    } finally { trace.restore(); }
  });

  test('explicit Apply uses the retained creator once its metadata returns and persists the reviewed result', async () => {
    const origin = mount();
    const { loadRegistry, saveRegistry } = origin.deps;
    const registry = loadRegistry();
    const unrelated = { id: 'unselected', name: 'Other habitat', role: 'animal', has_camera: false, has_sensors: false };
    saveRegistry({ ...registry, terrariums: [...registry.terrariums, unrelated] });
    const t = await stage(origin);
    const { sha256, reviewId } = t.job;
    const before = t.evidence();
    expect(before.slice(5)).toEqual([expect.any(Array), expect.any(Array)]);
    expect(reviewId).toEqual(expect.any(String));
    const trace = observeCreation(fs, t.lock, 'metadata');
    try {
      await t.apply(origin.client).expect(500);
      expect(trace.events.slice(0, 4)).toEqual(['create', 'identity', 'write', 'sync']);
      expect([trace.held(), origin.router.restoreBlocked()]).toEqual([true, true]);
      const held = t.evidence();
      expect(held).toEqual([...before.slice(0, 2), expect.any(Array), ...before.slice(3)]);
      expect(JSON.parse(fs.readFileSync(t.lock, 'utf8')).jobId).toBe(t.id);
      const captured = trace.events.length;
      trace.readable();
      expect(trace.held()).toBe(true);
      expect(t.evidence()).toEqual(held);

      const applied = await t.apply(origin.client).expect(200);
      expect(trace.events.slice(captured)).toEqual(['identity', 'close']);
      expect(trace.events.filter(event => event === 'create' || event === 'close')).toEqual(['create', 'close']);
      expect([trace.held(), fs.existsSync(t.lock), origin.router.restoreBlocked()]).toEqual([false, false, false]);
      expect(applied.body).toMatchObject({ success: true, job_id: t.id, mode: 'overwrite', archive_scope: 'selective',
        selection: { terrariums: ['camera-off', 'primary'] } });
      expect(applied.body.persistence_warning).toBeUndefined();
      expect(applied.body.idempotent_replay).toBeUndefined();
      const saved = JSON.parse(fs.readFileSync(t.recordPath, 'utf8'));
      expect(saved).toMatchObject({ id: t.id, sha256, reviewId, mode: 'overwrite', status: 'applied' });
      expect(saved.result).toEqual(applied.body);
      expect(saved).toEqual(JSON.parse(JSON.stringify(t.job)));
      expect(t.targets().slice(2)).toEqual(before.slice(5));
      const after = loadRegistry();
      const outside = after.terrariums.filter(entry => !applied.body.selection.terrariums.includes(entry.id));
      expect({ ...after, terrariums: outside }).toEqual({ ...registry, terrariums: [unrelated] });
    } finally { trace.restore(); }
  });

  test.each(['Apply', 'Abort'])('a delayed peer observes settled %s without inheriting the creator operation', async action => {
    const t = await stage();
    const trace = observeCreation(fs, t.lock, 'metadata');
    try {
      await t.apply(t.origin.client).expect(500);
      const peer = mount();
      const changed = mount();
      const stale = changed.router.restoreJobs.get(t.id);
      stale.targetSnapshots = { ...stale.targetSnapshots };
      const live = peer.router.restoreJobs.get(t.id);
      const original = live.observationBaselines;
      const held = t.evidence();
      expect([trace.held(), live.status, peer.router.restoreBlocked()]).toEqual([true, 'interrupted', true]);
      await peer.client.get(t.url).expect(409);
      expect(t.evidence()).toEqual(held);
      trace.readable();
      const request = action === 'Abort' ? t.origin.client.post(`${t.url}/abort`) : t.apply(t.origin.client);
      await request.expect(200);
      const expected = action === 'Abort' ? 'aborted' : 'applied';
      expect([live.status, t.job.status, peer.router.restoreBlocked(), t.origin.router.restoreBlocked()])
        .toEqual([expected, expected, false, false]);
      expect(live.observationBaselines).toBe(original);
      expect([stale.status, changed.router.restoreBlocked(), fs.existsSync(t.lock)]).toEqual(['interrupted', true, false]);
      expect(t.targets().slice(2)).toEqual(held.slice(5));
      const saved = fs.existsSync(t.recordPath) ? JSON.parse(fs.readFileSync(t.recordPath)) : null;
      expect(saved).toEqual(action === 'Abort' ? null : JSON.parse(JSON.stringify(live)));
      expect(trace.events.filter(value => value === 'close')).toEqual(['close']);
    } finally { trace.restore(); }
  });

  test.each([['Apply', 'acknowledged'], ['Abort', 'acknowledged'], ['Apply', 'unreadable'], ['Abort', 'unchanged']])(
    'a renewed review after a lost creator sync keeps the same owner for %s (%s)', async (action, outcome) => {
    let now = Date.now();
    const t = await stage(mountedBackup({ nowFn: () => now }));
    const trace = observeCreation(fs, t.lock, 'sync');
    try {
      await t.apply(t.origin.client).expect(500);
      trace.readable();
      const held = t.evidence();
      const peer = mount();
      const previous = t.job.previewedAt;
      const approval = t.job.observationBaselines;
      now++;
      const { renameSync, readFileSync } = fs;
      let attempted = false;
      const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to === t.recordPath) {
          attempted = true;
          if (outcome === 'unchanged') throw new Error('synthetic persistence failure');
        }
        renameSync(from, to);
      });
      const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
        if (file === t.recordPath && attempted && outcome === 'unreadable') throw new Error('synthetic lost readback');
        return readFileSync(file, ...args);
      });
      try { await t.origin.client.post(`${t.url}/preview`).expect(outcome === 'acknowledged' ? 200 : 500); }
      finally { read.mockRestore(); rename.mockRestore(); }
      expect(attempted).toBe(true);
      const installed = JSON.parse(fs.readFileSync(t.recordPath));
      expect(installed.previewedAt).toBe(outcome === 'unchanged' ? previous : now);
      const pending = JSON.parse(JSON.stringify(t.job));
      expect(pending.previewedAt).toBe(outcome === 'acknowledged' ? now : previous);
      await t.origin.client.get(t.url).expect(200);
      expect(JSON.parse(JSON.stringify(t.job))).toEqual(pending);
      expect(t.job.observationBaselines).toBe(approval);
      expect(t.evidence().slice(1)).toEqual(held.slice(1));
      await t.apply(t.origin.client, { review_id: 'stale' }).expect(409);
      expect(JSON.parse(JSON.stringify(t.job))).toEqual(installed);
      const request = action === 'Abort' ? t.origin.client.post(`${t.url}/abort`)
        : t.apply(t.origin.client, { review_id: installed.reviewId });
      await request.expect(200);
      const expected = action === 'Abort' ? 'aborted' : 'applied';
      expect([t.job.status, peer.router.restoreJobs.get(t.id).status, peer.router.restoreBlocked(), t.origin.router.restoreBlocked()])
        .toEqual([expected, expected, false, false]);
      expect([fs.existsSync(t.lock), fs.existsSync(t.recordPath)]).toEqual([false, action === 'Apply']);
      expect(t.targets().slice(2)).toEqual(held.slice(5));
      expect(trace.events.filter(event => event === 'create' || event === 'close')).toEqual(['create', 'close']);
    } finally { trace.restore(); }
  });

  test.each(['acknowledged', 'lost'])('rebuilt review follows authorized peer Resume after %s installation', async phase => {
    const t = await stage();
    const { acquireRestoreLock, writeRestoreJobRecord } = require('../../lib/restore-jobs');
    const record = JSON.parse(fs.readFileSync(t.recordPath));
    delete record.selectivePlan;
    delete record.selectivePublicPreview;
    writeRestoreJobRecord(t.recordPath, record);
    acquireRestoreLock(t.lock, t.id);
    const writer = mount();
    const live = writer.router.restoreJobs.get(t.id);
    const auth = live.observationBaselines;
    const held = t.evidence();
    const { renameSync } = fs;
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renameSync(from, to);
      if (phase === 'lost' && to === t.recordPath) throw new Error('synthetic acknowledgement');
    });
    try { await writer.client.post(`${t.url}/preview`).expect(phase === 'lost' ? 500 : 200); }
    finally { rename.mockRestore(); }
    const rebuilt = JSON.parse(fs.readFileSync(t.recordPath));
    expect(rebuilt).toMatchObject({ status: 'interrupted', reviewId: record.reviewId, selectivePlan: expect.any(Object) });
    expect(live).toEqual(rebuilt);
    expect(live.observationBaselines).toBe(auth);
    const actor = mount();
    const independent = mount();
    independent.router.restoreLockState.activeJobId = t.sibling.id;
    await t.apply(actor.client, { review_id: 'stale' }).expect(409);
    expect(t.evidence().slice(1)).toEqual(held.slice(1));
    const result = await t.apply(actor.client).expect(200);
    const saved = JSON.parse(fs.readFileSync(t.recordPath));
    expect(saved.result).toEqual(result.body);
    expect(live).toEqual(saved);
    expect(live.observationBaselines).toBe(auth);
    expect([writer.router.restoreBlocked(), actor.router.restoreBlocked(), independent.router.restoreLockState.activeJobId])
      .toEqual([false, false, t.sibling.id]);
    expect(t.targets().slice(2)).toEqual(held.slice(5));
  });

  function unavailableOwner(t, action) {
    const { openSync } = fs;
    let denied = 0;
    const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
      if (file === t.lock && (flags & fs.constants.O_NONBLOCK)) {
        denied++;
        throw new Error('synthetic inspection outage');
      }
      return openSync(file, flags, ...args);
    });
    try { return { value: action(), denied }; } finally { open.mockRestore(); }
  }

  test.each(['applying', 'renewed'])('a deferred %s observer needs both frozen endpoint and references', async phase => {
    const t = await stage();
    const initial = t.evidence();
    const { renameSync } = fs;
    let waiting;
    let writes = 0;
    const renewal = [];
    const observe = () => {
      const observation = unavailableOwner(t, () => [mount(), mount(), mount()]);
      const jobs = observation.value.map(m => m.router.restoreJobs.get(t.id));
      jobs[1].createdAt++;
      jobs[2].targetSnapshots = { ...jobs[2].targetSnapshots };
      return { ...observation, jobs, auth: jobs[0].observationBaselines, held: t.evidence() };
    };
    if (phase === 'renewed') {
      const trace = observeCreation(fs, t.lock, 'sync');
      try { renewal.push((await t.apply(t.origin.client)).status); } finally { trace.restore(); }
      renewal.push((await t.origin.client.post(`${t.url}/preview`)).status);
      waiting = observe();
    }
    expect(renewal).toEqual(phase === 'renewed' ? [500, 200] : []);
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renameSync(from, to);
      if (to !== t.recordPath) return;
      if (t.job.status === 'applying' && !waiting) waiting = observe();
      if (t.job.status === 'applied') writes++;
    });
    let reply;
    try { reply = await t.apply(t.origin.client, { review_id: t.job.reviewId }); }
    finally { rename.mockRestore(); }
    expect([reply.status, writes, waiting.denied]).toEqual([200, 1, 3]);
    const record = JSON.parse(fs.readFileSync(t.recordPath));
    expect([record.result, waiting.jobs[0], fs.existsSync(t.lock)]).toEqual([reply.body, record, false]);
    expect(waiting.jobs[0].observationBaselines).toBe(waiting.auth);
    expect(waiting.jobs.map(j => j.status)).toEqual(['applied', 'interrupted', 'interrupted']);
    expect(waiting.value.map(m => m.router.restoreBlocked())).toEqual([false, true, true]);
    expect([waiting.held[1], waiting.held[2], t.targets().slice(2)]).toEqual([initial[1], expect.any(Array), initial.slice(5)]);
    const settled = t.evidence();
    expect((await t.apply(waiting.value[0].client).expect(200)).body.idempotent_replay).toBe(true);
    expect(t.evidence()).toEqual(settled);
  });

  async function legacyReview() {
    const t = await stage();
    const { acquireRestoreLock, writeRestoreJobRecord } = require('../../lib/restore-jobs');
    const record = JSON.parse(fs.readFileSync(t.recordPath));
    delete record.selectivePlan;
    delete record.selectivePublicPreview;
    writeRestoreJobRecord(t.recordPath, record);
    acquireRestoreLock(t.lock, t.id);
    return t;
  }

  test.each(['inspection', 'owner', 'predecessor'])('a veto before review submission preserves the enrolled mirror: %s', async phase => {
    const t = await legacyReview();
    const writer = mount();
    const live = writer.router.restoreJobs.get(t.id);
    const auth = live.observationBaselines;
    const before = t.evidence();
    const changed = phase === 'owner' ? t.lock : t.recordPath;
    const original = `${changed}.original`;
    if (phase !== 'inspection') {
      fs.renameSync(changed, original);
      fs.copyFileSync(original, changed);
      if (phase === 'predecessor') {
        const prior = JSON.parse(fs.readFileSync(changed));
        fs.writeFileSync(changed, JSON.stringify({ ...prior, createdAt: prior.createdAt + 1 }));
      }
    }
    const held = t.evidence();
    const { openSync, renameSync } = fs;
    let denied = 0;
    const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
      if (phase === 'inspection' && file === t.lock && (flags & fs.constants.O_NONBLOCK)) {
        denied++;
        throw new Error('temporary inspection failure');
      }
      return openSync(file, flags, ...args);
    });
    const rename = jest.spyOn(fs, 'renameSync');
    let attempted;
    let blocked;
    try { blocked = await writer.client.post(`${t.url}/preview`); }
    finally {
      attempted = rename.mock.calls.filter(([, to]) => to === t.recordPath).length;
      rename.mockRestore(); open.mockRestore();
    }
    expect([blocked.status, denied, attempted, t.evidence()]).toEqual([500, Number(phase === 'inspection'), 0, held]);
    expect([live.status, writer.router.restoreBlocked()]).toEqual(['interrupted', true]);
    if (phase !== 'inspection') renameSync(original, changed);
    expect(t.evidence()).toEqual(before);
    const peer = mount();
    await peer.client.post(`${t.url}/preview`).expect(200);
    const result = await t.apply(peer.client).expect(200);
    const saved = JSON.parse(fs.readFileSync(t.recordPath));
    expect([live, saved.result, fs.existsSync(t.lock)]).toEqual([saved, result.body, false]);
    expect(live.observationBaselines).toBe(auth);
    expect([writer.router.restoreBlocked(), peer.router.restoreBlocked(), t.targets().slice(2)]).toEqual([false, false, before.slice(5)]);
  });

  test('an unverified legacy review cannot cancel or expire a recovered peer publication', async () => {
    const t = await legacyReview();
    const held = t.evidence();
    const { value: stale, denied } = unavailableOwner(t, mount);
    expect([denied, stale.router.restoreBlocked()]).toEqual([1, true]);
    await stale.client.get(t.url).expect(409);
    await stale.client.post(`${t.url}/abort`).expect(409);
    expect(t.evidence()).toEqual(held);
    const peer = mount();
    await peer.client.post(`${t.url}/preview`).expect(200);
    const response = await t.apply(peer.client).expect(200);
    const saved = JSON.parse(fs.readFileSync(t.recordPath));
    const after = t.evidence();
    expect([saved.result, after[1], after[2], after.slice(5)]).toEqual([response.body, held[1], null, held.slice(5)]);
    await stale.client.post(`${t.url}/abort`).expect(409);
    stale.router.restoreOperationInFlight.add(t.sibling.id);
    try { await stale.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
    finally { stale.router.restoreOperationInFlight.delete(t.sibling.id); }
    expect([t.evidence(), stale.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual([after, true, false]);
    expect((await peer.client.get(t.url).expect(200)).body.status).toBe('applied');
  });

  async function lockedReview() {
    const t = await stage();
    require('../../lib/restore-jobs').acquireRestoreLock(t.lock, t.id);
    return { t, peer: mount() };
  }

  test.each(['before', 'during'])('Abort rechecks peer publication %s abandonment', async phase => {
    const { t, peer } = await lockedReview();
    const replies = [];
    let saved;
    const publish = async () => {
      replies.push((await t.apply(peer.client)).status);
      saved = t.evidence();
    };
    let abandonments = 0;
    const actor = mountedBackup({ nowFn: Date.now, lifecycleRestoreHooks: {
      async withRestoreLocks(options, run) {
        if (phase === 'before') await publish();
        return run({ baselineLocksHeld: new Set(options.terrariumIds) });
      },
      async abandonRestore() {
        abandonments++;
        if (phase === 'during') await publish();
      }
    } });
    await actor.client.post(`${t.url}/abort`).expect(409);
    expect([replies, abandonments, t.evidence()]).toEqual([[200], Number(phase === 'during'), saved]);
    expect([saved[1], saved[2]]).toEqual([expect.any(Array), null]);
    expect(actor.router.restoreJobs.get(t.id)).toEqual(JSON.parse(fs.readFileSync(t.recordPath)));
    expect((await t.apply(actor.client).expect(200)).body.idempotent_replay).toBe(true);
  });

  test.each(['cancel', 'review', 'mode'])('Apply admission expires at the fence after peer %s', async phase => {
    const { t, peer } = await lockedReview();
    const replies = [];
    const close = jest.fn();
    let before;
    const actor = mountedBackup({ nowFn: Date.now, acquireRestoreFenceFn: async () => {
      const live = actor.router.restoreJobs.get(t.id);
      if (phase === 'cancel') replies.push((await peer.client.post(`${t.url}/abort`)).status);
      else if (phase === 'review') live.targetSnapshots = { ...live.targetSnapshots };
      else live.mode = 'additive';
      before = t.evidence();
      return { close };
    } });
    const open = jest.spyOn(fs, 'openSync');
    let reply, creates;
    try { reply = await t.apply(actor.client); }
    finally {
      creates = open.mock.calls.filter(([name, flags]) => name === t.lock && (flags & fs.constants.O_EXCL)).length;
      open.mockRestore();
    }
    expect([reply.status, replies, creates, close.mock.calls.length, t.evidence()])
      .toEqual([409, phase === 'cancel' ? [200] : [], 0, 1, before]);
    expect(actor.router.restoreJobs.get(t.id).status).toBe(phase === 'cancel' ? 'aborted' : 'interrupted');
  });

  test('a peer cancellation during target capture vetoes a renewed selective review', async () => {
    const origin = mount();
    const path = require('node:path');
    const target = path.join(origin.deps.notesDir, 'primary', 'observations', '2026-10-01-observations.jsonl');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{"date":"2026-10-01","resident_sighted":true}\n');
    const t = await stage(origin);
    const trace = observeCreation(fs, t.lock, 'sync');
    try { await t.apply(origin.client).expect(500); } finally { trace.restore(); }
    const peer = mount();
    const { createReadStream } = fs;
    const replies = [];
    let settled;
    const stream = jest.spyOn(fs, 'createReadStream').mockImplementation((file, options) => {
      const input = createReadStream(file, options);
      if (file !== target || options?.fd === undefined || replies.length) return input;
      return (async function* () {
        replies.push((await peer.client.post(`${t.url}/abort`)).status);
        settled = t.evidence();
        yield* input;
      })();
    });
    let response;
    try { response = await origin.client.post(`${t.url}/preview`); } finally { stream.mockRestore(); }
    expect([response.status, replies, t.job.status, t.evidence()]).toEqual([409, [200], 'aborted', settled]);
    expect(settled.slice(0, 3)).toEqual([null, null, null]);
  });

  test.each(['unchanged', 'changed'])('verified rejection of a submitted rebuild settles only the %s mirror', async phase => {
    const t = await legacyReview();
    const writer = mount();
    const live = writer.router.restoreJobs.get(t.id);
    const prior = t.evidence();
    const { readFileSync, renameSync } = fs;
    let denied = 0, submitted;
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to !== t.recordPath) return renameSync(from, to);
      submitted = JSON.parse(readFileSync(from));
      throw new Error('synthetic uninstalled review');
    });
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (submitted && file === t.recordPath) { denied++; throw new Error('synthetic missed readback'); }
      return readFileSync(file, ...args);
    });
    try { await writer.client.post(`${t.url}/preview`).expect(500); }
    finally { read.mockRestore(); rename.mockRestore(); }
    expect([denied > 0, t.evidence()]).toEqual([true, prior]);
    if (phase === 'changed') live.targetSnapshots = { ...live.targetSnapshots };
    const peer = mountedBackup({ nowFn: () => submitted.previewedAt + 100 });
    await peer.client.post(`${t.url}/preview`).expect(200);
    expect(JSON.parse(readFileSync(t.recordPath)).previewedAt).toBe(submitted.previewedAt + 100);
    await t.apply(peer.client).expect(200);
    expect([live.status, writer.router.restoreBlocked(), fs.existsSync(t.lock)])
      .toEqual([phase === 'changed' ? 'interrupted' : 'applied', phase === 'changed', false]);
    expect(JSON.parse(readFileSync(t.recordPath)).status).toBe('applied');
  });
};

module.exports.observeCreation = observeCreation;

module.exports.registerCreatorCustody = function registerCreatorCustody({ fs, testDir }) {
  const { acquireRestoreLock, readRestoreLock, releaseRestoreLock, restoreLockPath, RestoreLockedError } = require('../../lib/restore-jobs');
  const { acquireCapturedRestoreLock, stagingObservers } = require('../../lib/restore-job/staging');
  const acquire = acquireCapturedRestoreLock.bind(null, acquireRestoreLock);

  test('only exclusive ordinary creation offers the original descriptor, without changing the serialized lock', () => {
    const file = restoreLockPath(testDir);
    const seen = [];
    const observe = (lock, fd) => {
      const { dev, ino, birthtimeNs, size } = fs.fstatSync(fd, { bigint: true });
      seen.push({ lock, fd, dev, ino, birthtimeNs, size });
    };
    const first = acquire(file, 'job-a', undefined, observe);
    expect(Object.keys(first)).toEqual(['jobId', 'pid', 'token', 'startedAt']);
    expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(first));
    const { dev, ino, birthtimeNs } = fs.lstatSync(file, { bigint: true });
    expect(seen).toEqual([{ lock: first, fd: expect.any(Number), dev, ino, birthtimeNs, size: 0n }]);
    expect(() => fs.fstatSync(seen[0].fd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
    expect(acquire(file, 'job-a', undefined, observe)).toEqual(first);
    expect(() => acquire(file, 'job-b', undefined, observe)).toThrow(RestoreLockedError);
    releaseRestoreLock(file, 'job-a', first.token);
    const protectedLock = acquire(file, 'job-b', 'operation', observe);
    expect(readRestoreLock(file)).toEqual({ ...protectedLock, operationToken: 'operation' });
    expect(acquire(file, 'job-b', 'operation', observe)).toEqual(protectedLock);
    expect(seen).toHaveLength(1);
    releaseRestoreLock(file, 'job-b', protectedLock.token);
    expect(readRestoreLock(file)).toBeNull();
    expect(acquireCapturedRestoreLock(() => first, file, 'job-a', undefined, observe)).toBe(first);
    expect(seen).toHaveLength(1);
  });

  test('an observer failure closes the exclusive descriptor and preserves the unverified file', () => {
    const file = restoreLockPath(testDir);
    let descriptor;
    const observe = (_lock, fd) => {
      descriptor = fd;
      throw new Error('synthetic observation failure');
    };
    expect(() => acquire(file, 'job-a', undefined, observe)).toThrow('synthetic observation failure');
    expect(() => fs.fstatSync(descriptor)).toThrow(expect.objectContaining({ code: 'EBADF' }));
    expect(fs.statSync(file).size).toBe(0);
  });

  test('listeners wait for the first physical staging identity and propagate other failures', () => {
    const dir = `${testDir}/deferred`;
    const listener = jest.fn();
    const fence = stagingObservers(fs, dir);
    fence.observe(listener);
    expect(fence.stagingKey).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    fs.mkdirSync(dir);
    const peer = stagingObservers(fs, dir);
    expect(fence.stagingKey()).toBe(peer.stagingKey());
    expect([...peer.listeners()].map(ref => ref.deref())).toEqual([listener]);
    expect([...fence.listeners()]).toHaveLength(1);
    const denied = stagingObservers({ lstatSync() { throw new Error('denied'); } }, dir);
    expect(() => denied.observe(listener)).toThrow('denied');
  });
};

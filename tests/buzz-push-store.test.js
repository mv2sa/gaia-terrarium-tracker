'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBuzzService } = require('../lib/services/buzz');
const {
  VAPID_FILENAME,
  SUBSCRIPTIONS_FILENAME,
  createBuzzPushStore
} = require('../lib/buzz-push-store');
const {
  isAuthProtectedPath,
  filterAuthProtectedPaths,
  assertNotAuthProtectedPath,
  AuthProtectedPathError
} = require('../lib/auth-data-protection');

function makeKeys() {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    p256dh: Buffer.concat([
      Buffer.from([0x04]),
      Buffer.from(jwk.x, 'base64url'),
      Buffer.from(jwk.y, 'base64url')
    ]).toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url')
  };
}

function makeFixture(options = {}) {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-buzz-push-store-'));
  let clock = Date.UTC(2026, 11, 15, 10, 0, 0);
  const open = (overrides = {}) => createBuzzPushStore({
    fs,
    path,
    notesDir,
    now: () => clock,
    ...options,
    ...overrides
  });
  return {
    notesDir,
    authDir: path.join(notesDir, 'auth'),
    vapidPath: path.join(notesDir, 'auth', VAPID_FILENAME),
    subsPath: path.join(notesDir, 'auth', SUBSCRIPTIONS_FILENAME),
    store: open(),
    open,
    advance: ms => { clock += ms; },
    setClock: value => { clock = value; },
    close: () => fs.rmSync(notesDir, { recursive: true, force: true })
  };
}

describe('buzz-push-store (private auth storage, VAPID lifecycle, subscription CRUD)', () => {
  test.each(['before', 'after', 'removed', 'write failure'])('provider expiry fences handoff while another send waits: %s', async when => {
    const f = makeFixture();
    const expired = { endpoint: 'https://web.push.apple.com/gone', keys: makeKeys() };
    const answer = Promise.withResolvers();
    const peer = Promise.withResolvers();
    const ready = Promise.withResolvers();
    const snapshot = { monitoring: true, coverage: 'available', episodes: [] };
    const service = createBuzzService({
      store: { snapshot: () => snapshot, interrupt: jest.fn(), observe: () => {
        snapshot.episodes.push({ id: 'opening', kind: 'hub', openedAt: Date.UTC(2026, 11, 18),
          alertEligible: true, reviewedAt: null, recoveredAt: null, retiredAt: null });
        return snapshot;
      } },
      pushStore: f.store, acquire: async () => ({}), featureEnabled: () => true,
      readPushEligibleUsers: () => ({ verified: true, eligibleIds: new Set(['keeper', 'owner']) }),
      resolvePushHost: async () => [{ address: '142.250.185.78', family: 4 }],
      fetch: url => {
        if (url === expired.endpoint) return answer.promise;
        ready.resolve();
        return peer.promise;
      },
      setIntervalFn: () => 1, clearIntervalFn: jest.fn(), logger: { warn: jest.fn(), info: jest.fn() }
    });
    try {
      service.subscribePush('keeper', expired);
      service.subscribePush('keeper', { endpoint: 'https://web.push.apple.com/healthy', keys: makeKeys() });
      service.start();
      await ready.promise;
      const transfer = () => service.subscribePush('owner', { ...expired, reuse: true });
      if (when === 'before') transfer();
      if (when === 'removed') service.unsubscribePush('keeper', expired);
      if (when === 'write failure') jest.spyOn(f.store, 'pruneByHashes').mockImplementationOnce(() => { throw new Error('disk'); });
      answer.resolve({ status: when === 'removed' ? 404 : 410 });
      await new Promise(resolve => setImmediate(resolve));
      expect(() => transfer()).toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_EXPIRED' }));
      expect(service.pushStatus('owner').subscriptionCount).toBe(0);
      expect(service.pushStatus('keeper').subscriptionCount).toBe(1);
      if (when === 'write failure') service.unsubscribePush('keeper', expired);
      expect(() => f.open().subscribe('owner', expired)).toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_EXPIRED' }));
      peer.resolve({ status: 201 });
      await new Promise(resolve => setImmediate(resolve));
      expect(() => f.open().subscribe('owner', expired)).toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_EXPIRED' }));
    } finally {
      peer.resolve({ status: 201 });
      service.stop();
      await new Promise(resolve => setImmediate(resolve));
      f.close();
    }
  });

  test('successful expiry pruning remembers only bounded hashes across reopen and refuses stale re-enrollment', () => {
    const f = makeFixture({ maxTotal: 2 });
    try {
      const old = { endpoint: 'https://web.push.apple.com/expired-device', keys: makeKeys() };
      const [hash] = f.store.subscribe('keeper', old).endpointHashes;
      const [record] = f.store.listSubscriptions();
      // Existing version-one documents had no expiry history.
      fs.writeFileSync(f.subsPath, JSON.stringify({ version: 1, subscriptions: [record] }));
      expect(f.store.pruneByHashes([record.endpointHash])).toBe(1);
      const reopened = f.open();
      expect(reopened.listSubscriptions()).toEqual([]);
      expect(reopened.statusForUser('keeper').endpointHashes).toEqual([]);
      expect(() => reopened.subscribe('keeper', old)).toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_EXPIRED' }));
      expect(() => reopened.subscribe('other', old)).toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_EXPIRED' }));
      const saved = fs.readFileSync(f.subsPath, 'utf8');
      expect(saved).toContain(hash);
      for (const value of [old.endpoint, old.keys.auth, old.keys.p256dh, 'keeper']) expect(saved).not.toContain(value);
      const hashes = [];
      for (const name of ['next', 'newest']) {
        const input = { endpoint: `https://web.push.apple.com/${name}`, keys: makeKeys() };
        hashes.push(reopened.subscribe('keeper', input).endpointHashes[0]);
        reopened.pruneByHashes([reopened.listSubscriptions()[0].endpointHash]);
      }
      expect(JSON.parse(fs.readFileSync(f.subsPath, 'utf8')).expiredHashes).toEqual(hashes);
      expect(() => f.open().subscribe('keeper', { ...old, reuse: true }))
        .toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_EXPIRED' }));
    } finally { f.close(); }
  });

  test('known-expired endpoints cannot own alerts or be re-enrolled while cleanup repeatedly fails', async () => {
    const f = makeFixture();
    const store = f.store;
    const dead = { endpoint: 'https://web.push.apple.com/old', keys: makeKeys() };
    const live = { endpoint: 'https://web.push.apple.com/live', keys: makeKeys() };
    const episodes = [];
    const snapshot = () => ({ monitoring: true, coverage: 'available', episodes });
    const cleanup = jest.spyOn(store, 'pruneByHashes').mockImplementation(() => { throw new Error('write unavailable'); });
    const sent = [];
    let tick;
    const service = createBuzzService({
      store: { snapshot, interrupt: jest.fn(), observe: () => {
        episodes.push({ id: `ep-${episodes.length}`, kind: 'probe', alertEligible: true,
          openedAt: Date.UTC(2026, 11, 18), reviewedAt: null, recoveredAt: null, retiredAt: null });
        return snapshot();
      } },
      pushStore: store, acquire: async () => ({}), featureEnabled: () => true, logger: { warn: jest.fn() },
      readPushEligibleUsers: () => ({ verified: true, eligibleIds: new Set(['keeper', 'owner']) }),
      pushSender: { sendBatch: async (items, _keys, { canSend, onGone }) => {
        const allowed = items.filter(canSend);
        sent.push(...allowed.map(item => item.endpoint));
        const gone = allowed.filter(item => item.endpoint === dead.endpoint);
        for (const item of gone) onGone(item.endpointHash);
        return { goneIds: gone.map(item => item.id) };
      } },
      setIntervalFn: work => { tick = work; return 1; }, clearIntervalFn: jest.fn()
    });
    try {
      const [hash] = service.subscribePush('keeper', dead).endpointHashes;
      service.subscribePush('keeper', live);
      service.subscribePush('owner', { ...live, endpoint: 'https://web.push.apple.com/owner' });
      service.start();
      await new Promise(resolve => setImmediate(resolve));
      await tick();
      expect(cleanup).toHaveBeenCalledTimes(2);
      expect(sent.filter(url => url === dead.endpoint)).toHaveLength(1);
      expect(f.open().statusForUser('keeper').subscriptionCount).toBe(2);
      const status = service.pushStatus('keeper');
      expect(status.subscriptionCount).toBe(1);
      expect(status.endpointHashes).not.toContain(hash);
      expect(Object.keys(status.endpointCreatedAt)).toEqual(status.endpointHashes);
      const removed = service.unsubscribePush('keeper', { endpoint: live.endpoint });
      expect(removed.subscriptionCount).toBe(0);
      expect(removed.endpointHashes).toEqual([]);
      expect(removed.endpointCreatedAt).toEqual({});
      expect(removed.expiredEndpointHashes).toEqual([hash]);
      expect(service.pushStatus('keeper')).toMatchObject({ subscriptionCount: 0, endpointHashes: [], expiredEndpointHashes: [hash] });
      expect(service.pushStatus('owner')).toMatchObject({ subscriptionCount: 1, expiredEndpointHashes: [] });
      expect(() => service.subscribePush('keeper', dead)).toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_EXPIRED' }));
      expect(() => service.subscribePush('owner', dead)).toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_EXPIRED' }));
      expect(service.subscribePush('keeper', live)).toMatchObject({ subscriptionCount: 1, expiredEndpointHashes: [] });
      expect(service.unsubscribePush('keeper', { endpoint: live.endpoint }).subscriptionCount).toBe(0);
      expect(service.pushStatus('owner').subscriptionCount).toBe(1);
    } finally { service.stop(); f.close(); }
  });

  test.each(['single', 'all'])('confirms %s removal even with an unreadable VAPID record', mode => {
    const f = makeFixture();
    try {
      const service = createBuzzService({ store: {}, pushStore: f.store, featureEnabled: () => true, acquire: jest.fn() });
      const input = { endpoint: 'https://web.push.apple.com/lost', keys: makeKeys() };
      service.subscribePush('keeper', input);
      service.subscribePush('owner', { ...input, endpoint: 'https://web.push.apple.com/other' });
      fs.writeFileSync(f.vapidPath, '{corrupt');
      const remove = () => mode === 'single' ? service.unsubscribePush('keeper', input) : service.revokeUserPush('keeper');
      expect(remove()).toMatchObject({ publicKey: null, subscriptionCount: 0, subscribed: false });
      expect(remove()).toMatchObject({ publicKey: null, subscriptionCount: 0, subscribed: false });
      expect(f.open().listSubscriptions().map(sub => sub.userId)).toEqual(['owner']);
      expect(() => service.subscribePush('keeper', input)).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
      expect(fs.readFileSync(f.vapidPath, 'utf8')).toBe('{corrupt');
    } finally { f.close(); }
  });

  test.each(['unsubscribe', 'clear', 'disable', 'handoff', 'expired'])('invalidates pending delivery after %s rename even when directory sync fails', operation => {
    const storage = Object.create(fs);
    const f = makeFixture();
    const batch = new AbortController();
    try {
      const store = f.open({ fs: storage });
      const input = { endpoint: 'https://web.push.apple.com/lost', keys: makeKeys() };
      store.subscribe('keeper', input);
      store.subscribe('owner', { endpoint: 'https://web.push.apple.com/other', keys: makeKeys() });
      const [removed, retained] = store.listSubscriptions(batch.signal);
      storage.fsyncSync = fd => {
        if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync failed');
        fs.fsyncSync(fd);
      };
      const mutate = {
        unsubscribe: () => store.unsubscribe('keeper', input.endpoint),
        clear: () => store.revokeUser('keeper'),
        disable: () => store.pruneIneligibleUsers(new Set(['owner'])),
        handoff: () => store.subscribe('owner', input),
        expired: () => store.pruneByHashes([removed.endpointHash])
      };
      expect(mutate[operation]).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
      expect(f.store.statusForUser('keeper').subscriptionCount).toBe(0);
      expect(store.revokeUser('keeper').removed).toBe(0);
      expect(removed.deliverySignal.aborted).toBe(true);
      expect(store.hasActiveSubscription(removed.id, removed.userId, removed.endpointHash)).toBe(false);
      expect(retained.deliverySignal.aborted).toBe(false);
      expect(store.hasActiveSubscription(retained.id, retained.userId, retained.endpointHash)).toBe(true);
    } finally { batch.abort(); f.close(); }
  });

  test.each(['unsubscribe', 'clear', 'disable', 'handoff', 'restore'])('aborts affected HTTP sends on %s and releases the batch snapshot', async operation => {
    const f = makeFixture();
    try {
      const { createBuzzPushSender } = require('../lib/buzz-push-sender');
      const vapid = f.store.ensureVapidKeypair();
      const input = { endpoint: 'https://web.push.apple.com/first', keys: makeKeys() };
      f.store.subscribe('owner', input);
      f.store.subscribe('keeper', { ...input, endpoint: 'https://web.push.apple.com/second' });
      const signals = new Map();
      const started = Promise.withResolvers();
      const sender = createBuzzPushSender({
        resolveHost: async () => [{ address: '142.250.185.78', family: 4 }],
        fetchImpl: (url, { signal }) => new Promise((_resolve, reject) => {
          signals.set(url, signal);
          signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
          if (signals.size === 2) started.resolve();
        })
      });
      const batch = new AbortController();
      const items = f.store.listSubscriptions(batch.signal);
      const active = sub => f.store.hasActiveSubscription(sub.id, sub.userId, sub.endpointHash);
      const sending = sender.sendBatch(items, vapid, { signal: batch.signal, canSend: active });
      await started.promise;
      if (operation === 'unsubscribe') f.store.unsubscribe('owner', input.endpoint);
      if (operation === 'clear') f.store.revokeUser('owner');
      if (operation === 'disable') f.store.pruneIneligibleUsers(new Set(['keeper']));
      if (operation === 'handoff') f.store.subscribe('keeper', input);
      if (operation === 'restore') batch.abort();
      expect(signals.get(input.endpoint).aborted).toBe(true);
      expect(signals.get(items[1].endpoint).aborted).toBe(operation === 'restore');
      expect(active(items[0])).toBe(operation === 'restore');
      expect(active(items[1])).toBe(true);
      batch.abort();
      expect(await sending).toMatchObject({ skipped: 2, failed: 0 });
      f.open().revokeUser('keeper');
      expect(active(items[1])).toBe(false);
    } finally { f.close(); }
  });

  test('replacement keys invalidate subscriptions bound to the missing key', () => {
    const f = makeFixture();
    try {
      const original = f.store.ensureVapidKeypair();
      f.store.subscribe('owner', { endpoint: 'https://web.push.apple.com/device', keys: makeKeys() });
      fs.unlinkSync(f.vapidPath);
      expect(f.open().ensureVapidKeypair().publicKey).not.toBe(original.publicKey);
      expect(f.store.listSubscriptions()).toEqual([]);
    } finally { f.close(); }
  });
  test('stores VAPID keypair and subscriptions under NOTES_DIR/auth with 0700/0600 modes and backup exclusion', () => {
    const f = makeFixture();
    try {
      expect(f.store.readVapidKeypair()).toBeNull();
      expect(fs.existsSync(f.authDir)).toBe(false);

      const first = f.store.ensureVapidKeypair();
      expect(first.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
      expect(fs.statSync(f.authDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(f.vapidPath).mode & 0o777).toBe(0o600);

      // Re-reading from a fresh store instance returns the exact same keypair.
      const reopened = f.open().ensureVapidKeypair();
      expect(reopened.publicKey).toBe(first.publicKey);
      expect(reopened.createdAt).toBe(first.createdAt);

      const sub = f.store.subscribe('owner-1', {
        endpoint: 'https://fcm.googleapis.com/fcm/send/browser-1',
        keys: makeKeys()
      });
      expect(sub.subscriptionCount).toBe(1);
      expect(fs.statSync(f.subsPath).mode & 0o777).toBe(0o600);

      // Both files are automatically protected from backup export and restore overwrite.
      for (const file of [f.vapidPath, f.subsPath]) {
        expect(isAuthProtectedPath(f.notesDir, file)).toBe(true);
        expect(() => assertNotAuthProtectedPath(f.notesDir, file)).toThrow(AuthProtectedPathError);
      }
      expect(filterAuthProtectedPaths(f.notesDir, [f.vapidPath, f.subsPath, path.join(f.notesDir, 'fern', 'config.json')]))
        .toEqual([path.join(f.notesDir, 'fern', 'config.json')]);
    } finally {
      f.close();
    }
  });

  test('supports per-user upsert, shared-browser handoff, caps, scoped unsubscribe, revoke, and pruning', () => {
    const f = makeFixture({ maxPerUser: 2, maxTotal: 3 });
    try {
      const k1 = makeKeys();
      const k2 = makeKeys();
      const ep1 = 'https://fcm.googleapis.com/fcm/send/dev-1';
      const ep2 = 'https://updates.push.services.mozilla.com/wpush/v2/dev-2';
      const ep3 = 'https://web.push.apple.com/dev-3';
      const ep4 = 'https://web.push.apple.com/dev-4';

      const s1 = f.store.subscribe('user-a', { endpoint: ep1, keys: k1 });
      expect(s1.subscriptionCount).toBe(1);
      expect(s1.endpointHashes).toHaveLength(1);
      expect(s1.endpointCreatedAt).toEqual({ [s1.endpointHashes[0]]: f.store.listSubscriptions()[0].createdAt });

      // Upserting the same user + endpoint updates keys in place without consuming a slot.
      f.advance(5000);
      const s1Updated = f.store.subscribe('user-a', { endpoint: ep1, keys: k2 });
      expect(s1Updated.subscriptionCount).toBe(1);
      expect(f.store.listSubscriptions()[0].keys).toEqual(k2);

      // Second browser for user-a hits maxPerUser=2; third throws BUZZ_PUSH_LIMIT (409).
      f.store.subscribe('user-a', { endpoint: ep2, keys: makeKeys() });
      expect(() => f.store.subscribe('user-a', { endpoint: ep3, keys: makeKeys() }))
        .toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_LIMIT', status: 409 }));

      // Second user gets slot 3 (reaches maxTotal=3); fourth fails with BUZZ_PUSH_LIMIT.
      f.store.subscribe('user-b', { endpoint: ep3, keys: makeKeys() });
      expect(() => f.store.subscribe('user-c', { endpoint: ep4, keys: makeKeys() }))
        .toThrow(expect.objectContaining({ code: 'BUZZ_PUSH_LIMIT', status: 409 }));

      // Shared browser handoff: user-b subscribing with ep1 replaces user-a's record for ep1.
      const handedOff = f.open().subscribe('user-b', { endpoint: ep1, keys: k2, reuse: true });
      expect(handedOff.subscriptionCount).toBe(2);
      expect(f.store.statusForUser('user-a').subscriptionCount).toBe(1);

      // Unsubscribe is scoped strictly to the caller's own userId.
      expect(f.store.unsubscribe('user-a', ep1).subscriptionCount).toBe(1);
      expect(f.store.statusForUser('user-b').subscriptionCount).toBe(2);
      expect(f.store.unsubscribe('user-a', ep2).subscriptionCount).toBe(0);
      // Idempotent unsubscribe of absent endpoint does not fail.
      expect(f.store.unsubscribe('user-a', ep2).subscriptionCount).toBe(0);

      // Prune only the expired endpoint; pruneIneligibleUsers revokes removed users.
      const allSubs = f.store.listSubscriptions();
      expect(f.store.pruneByHashes([allSubs[0].endpointHash])).toBe(1);
      expect(f.store.pruneByHashes([])).toBe(0);
      expect(f.store.pruneIneligibleUsers('not-a-set')).toBe(0);

      f.store.subscribe('user-a', { endpoint: ep2, keys: makeKeys() });
      expect(f.store.pruneIneligibleUsers(new Set(['user-a']))).toBe(1);
      expect(f.store.statusForUser('user-b').subscriptionCount).toBe(0);
      expect(f.store.statusForUser('user-a').subscriptionCount).toBe(1);

      // revokeUser removes all subscriptions for that user.
      const revoked = f.store.revokeUser('user-a');
      expect(revoked).toMatchObject({ removed: 1, subscriptionCount: 0, endpointHashes: [] });
      expect(f.store.revokeUser('user-a').removed).toBe(0);
    } finally {
      f.close();
    }
  });

  test('fails closed on invalid inputs, corrupt files, tampered hashes, and unsafe permissions', () => {
    const f = makeFixture();
    try {
      expect(() => f.store.statusForUser('')).toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
      expect(() => f.store.revokeUser('')).toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
      expect(() => f.store.subscribe('', { endpoint: 'https://fcm.googleapis.com/a', keys: makeKeys() }))
        .toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
      expect(() => f.store.subscribe('user-a', { endpoint: 'http://127.0.0.1/a', keys: makeKeys() }))
        .toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
      expect(() => f.store.subscribe('user-a', { endpoint: 'https://fcm.googleapis.com/a', keys: {} }))
        .toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
      expect(() => f.store.unsubscribe('user-a', '')).toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));
      expect(() => f.store.unsubscribe('', 'https://fcm.googleapis.com/a'))
        .toThrow(expect.objectContaining({ code: 'BUZZ_INVALID' }));

      // Invalid clock fails closed.
      f.setClock(-1);
      expect(() => f.store.subscribe('user-a', { endpoint: 'https://fcm.googleapis.com/a', keys: makeKeys() }))
        .toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
      f.setClock(Date.UTC(2026, 11, 15, 10, 0, 0));

      // Corrupt VAPID JSON fails closed.
      f.store.ensureVapidKeypair();
      fs.writeFileSync(f.vapidPath, '{not-json', { mode: 0o600 });
      expect(() => f.store.readVapidKeypair()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));

      // Unsafe permissions on VAPID file fail closed.
      fs.chmodSync(f.vapidPath, 0o644);
      expect(() => f.store.readVapidKeypair()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));

      // Corrupt or tampered subscriptions file fails closed.
      f.store.subscribe('user-a', { endpoint: 'https://fcm.googleapis.com/a', keys: makeKeys() });
      const raw = JSON.parse(fs.readFileSync(f.subsPath, 'utf8'));
      fs.writeFileSync(f.subsPath, 'bad-json', { mode: 0o600 });
      expect(() => f.store.listSubscriptions()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));

      fs.writeFileSync(f.subsPath, JSON.stringify({ version: 2, subscriptions: [] }), { mode: 0o600 });
      expect(() => f.store.listSubscriptions()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));

      raw.subscriptions[0].endpointHash = '0'.repeat(64);
      fs.writeFileSync(f.subsPath, JSON.stringify(raw), { mode: 0o600 });
      expect(() => f.store.listSubscriptions()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));

      raw.subscriptions[0].endpoint = 'https://127.0.0.1/ssrf';
      fs.writeFileSync(f.subsPath, JSON.stringify(raw), { mode: 0o600 });
      expect(() => f.store.listSubscriptions()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));

    // Non-URL raw string in unsubscribe still exercises fallback safely when file is valid.
      fs.rmSync(f.subsPath);
      expect(f.store.unsubscribe('user-a', 'not-a-valid-url').subscriptionCount).toBe(0);
    } finally {
      f.close();
    }
  });

  test('covers malformed subscription records, non-array pruneByHashes, and storage failure propagation', () => {
    const f = makeFixture();
    try {
      const ep = 'https://fcm.googleapis.com/fcm/send/edge-sub';
      f.store.subscribe('user-a', { endpoint: ep, keys: makeKeys() });
      const base = JSON.parse(fs.readFileSync(f.subsPath, 'utf8'));
      const sub = base.subscriptions[0];

      for (const badDoc of [
        [],
        null,
        { version: 1, subscriptions: [null] },
        { ...base, expiredHashes: null },
        { ...base, expiredHashes: ['invalid'] },
        { ...base, expiredHashes: [sub.endpointHash] },
        { ...base, expiredHashes: ['a'.repeat(64), 'a'.repeat(64)] },
        { version: 1, subscriptions: [{ ...sub, id: '' }] },
        { version: 1, subscriptions: [{ ...sub, createdAt: -1 }] },
        { version: 1, subscriptions: [{ ...sub, keys: { p256dh: 'x', auth: 'y' } }] },
        { version: 1, subscriptions: [sub, { ...sub, id: 'dup-hash' }] }
      ]) {
        fs.writeFileSync(f.subsPath, JSON.stringify(badDoc), { mode: 0o600 });
        expect(() => f.store.listSubscriptions()).toThrow(expect.objectContaining({ code: 'BUZZ_UNAVAILABLE' }));
      }
      fs.writeFileSync(f.subsPath, JSON.stringify(base), { mode: 0o600 });
      expect(f.store.pruneByHashes('not-array')).toBe(0);
      expect(f.store.hasActiveSubscription('', 'user-a')).toBe(false);
      expect(f.store.hasActiveSubscription(sub.id, 'user-a', sub.endpointHash)).toBe(true);
      expect(f.store.hasActiveSubscription(sub.id, 'user-a', '0'.repeat(64))).toBe(false);
    } finally {
      f.close();
    }
  });
});

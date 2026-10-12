'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createReauthGrantStore, TTL_MS } = require('../lib/reauth-grants');
const { createLocalAuthService, createPasswordRecord, createSession, emptyState, loadState, saveState,
  normalizeState, validateDisplayLabel } = require('../lib/local-auth');
const { createPasskeyReauthService } = require('../lib/services/passkey-reauth');

const PASSWORD = 'long-enough-password';
const BINDING = { actorUserId: 'owner-1', sessionId: 'session-1', targetId: 'keeper-1',
  action: 'promote_owner', finalRole: 'owner', authorityRevision: 3 };

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev03a-'));
  const stateFile = path.join(root, 'auth', 'local-auth.json');
  const setupTokenFile = path.join(root, 'setup-token.txt');
  fs.writeFileSync(setupTokenFile, 'setup-token');
  const owner = { id: 'owner-1', username: 'owner', role: 'owner', password: createPasswordRecord(PASSWORD), createdAt: '2026-01-01T00:00:00.000Z' };
  const keeper = { id: 'keeper-1', username: 'keeper', role: 'keeper', password: createPasswordRecord(PASSWORD), createdAt: '2026-01-01T00:00:00.000Z' };
  const base = { ...emptyState(), authorityRevision: 3, users: [owner, keeper], resetTokens: [{ userId: keeper.id, tokenHash: 'reset', expiresAt: '2099-01-01T00:00:00.000Z' }] };
  const session = createSession(base, owner.id, new Date('2026-08-15T00:00:00.000Z'));
  session.state.sessions[0].id = 'session-1'; session.state.sessions[0].expiresAt = '2099-01-01T00:00:00.000Z';
  session.state.sessions.push({ id: 'keeper-session', userId: keeper.id, tokenHash: 'keeper-hash', createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z' });
  saveState(stateFile, session.state);
  return { root, stateFile, setupTokenFile, owner, keeper };
}

describe('EV-03A re-auth grants', () => {
  test.each([
    ['promote_owner', 'owner'], ['demote_owner', 'keeper'], ['remove_owner_access', 'keeper'], ['reenable_keeper', 'keeper']
  ])('accepts exact action pair %s -> %s', (action, finalRole) => {
    const store = createReauthGrantStore();
    expect(store.issue({ ...BINDING, action, finalRole })).toMatchObject({ grant: expect.any(String) });
  });

  test.each([
    ['promote_owner', 'keeper'], ['demote_owner', 'owner'], ['remove_owner_access', 'owner'], ['unknown', 'keeper']
  ])('rejects invalid action pair %s -> %s', (action, finalRole) => {
    expect(createReauthGrantStore().issue({ ...BINDING, action, finalRole })).toBeNull();
  });
  test('is bounded, expiring, single-use, and consumes a presented token on wrong binding', () => {
    let now = 1000; let sequence = 0;
    const store = createReauthGrantStore({ now: () => now, maxGrants: 1,
      randomBytes: () => Buffer.alloc(32, ++sequence) });
    const issued = store.issue(BINDING);
    expect(issued).toMatchObject({ grant: expect.any(String), expires_at: new Date(now + TTL_MS).toISOString() });
    expect(store.issue(BINDING)).toBeNull();
    expect(store.consume(issued.grant, { ...BINDING, targetId: 'other' })).toBe(false);
    expect(store.consume('', BINDING)).toBe(false);
    expect(store.consume(issued.grant, BINDING)).toBe(false);
    const expiring = store.issue(BINDING); now += TTL_MS;
    expect(store.consume(expiring.grant, BINDING)).toBe(false);
    expect(store.size()).toBe(0);
  });

  test.each([
    [{ ...BINDING, actorUserId: '' }], [{ ...BINDING, sessionId: '' }], [{ ...BINDING, targetId: '' }],
    [{ ...BINDING, action: 'remove' }], [{ ...BINDING, finalRole: 'keeper' }], [{ ...BINDING, authorityRevision: 1.5 }]
  ])('rejects malformed binding %#', binding => {
    expect(createReauthGrantStore().issue(binding)).toBeNull();
  });
});

describe('EV-03A Local Auth promotion authority', () => {
  afterEach(() => jest.restoreAllMocks());

  test('normalizes legacy state strictly and validates explicit labels', () => {
    expect(normalizeState({ users: [], sessions: [], resetTokens: [] })).toMatchObject({ version: 3, authorityRevision: 0 });
    expect(() => normalizeState({ version: 3 })).toThrow('missing');
    expect(() => normalizeState({ authorityRevision: -1 })).toThrow('revision');
    expect(() => normalizeState({ auditOutbox: {} })).toThrow('outbox');
    expect(() => normalizeState([])).toThrow('Invalid Local Auth state');
    expect(() => normalizeState({ auditOutbox: Array(1001).fill({}) })).toThrow('outbox exceeds');
    expect(() => normalizeState({ users: [null] })).toThrow('Invalid Local Auth user');
    for (const field of ['disabled', 'removed', 'revocation_pending']) {
      expect(() => normalizeState({ ...emptyState(), users: [{ id: 'u', [field]: 'true' }] }))
        .toThrow(`Invalid Local Auth user ${field}`);
    }
    expect(() => normalizeState({ ...emptyState(), continuityOutbox: [{ version: 1 }] })).toThrow('continuity outbox');
    expect(() => normalizeState({ ...emptyState(), auditOutbox: [{ version: 1 }] })).toThrow('audit outbox');
    expect(validateDisplayLabel('  Primary keeper  ')).toBe('Primary keeper');
    expect(validateDisplayLabel(null)).toBeNull();
    expect(validateDisplayLabel('   ')).toBeNull();
    expect(() => validateDisplayLabel('bad\nlabel')).toThrow('display label');
    expect(() => validateDisplayLabel('é'.repeat(61))).toThrow('display label');
  });

  test('password verification is bound to a live Owner session and authority revision', () => {
    const f = fixture();
    const service = createLocalAuthService({ notesDir: f.root, setupTokenFile: f.setupTokenFile, stateFile: f.stateFile });
    expect(service.verifyCurrentPassword({ sessionId: 'session-1', password: PASSWORD })).toMatchObject({
      user: { id: 'owner-1' }, session: { id: 'session-1' }, authorityRevision: 3
    });
    expect(service.verifyCurrentPassword({ sessionId: 'session-1', password: 'wrong' })).toBeNull();
    expect(service.verifyCurrentPassword({ sessionId: 'missing', password: PASSWORD })).toBeNull();
    expect(service.getAuthorityRevision()).toBe(3);
  });

  test('promotes a Keeper atomically, preserves credentials, and enqueues exact private/portable events', async () => {
    const f = fixture(); const grants = createReauthGrantStore();
    const published = [];
    const service = createLocalAuthService({ notesDir: f.root, setupTokenFile: f.setupTokenFile, stateFile: f.stateFile, reauthGrantStore: grants,
      publishContinuity: event => { published.push(structuredClone(event)); } });
    const issued = grants.issue(BINDING);
    const before = loadState(f.stateFile);
    const result = await service.promoteKeeper({ grant: issued.grant, authorityRevision: 3,
      actorLabel: 'Primary keeper', subjectLabel: 'Second keeper', actorUserId: 'owner-1',
      sessionId: 'session-1', targetUserId: 'keeper-1' });
    expect(result).toMatchObject({ status: 200, body: { authority_revision: 4,
      user: { id: 'keeper-1', role: 'owner', display_label: 'Second keeper' } } });
    const after = loadState(f.stateFile); const promoted = after.users.find(user => user.id === 'keeper-1');
    expect(promoted.password).toEqual(before.users.find(user => user.id === 'keeper-1').password);
    expect(after.sessions).toEqual(before.sessions); expect(after.resetTokens).toEqual(before.resetTokens);
    expect(after.auditOutbox).toEqual([{ version: 1, record: expect.objectContaining({ event: 'owner_authority_change',
      outcome: 'success', actorUserId: 'owner-1', targetUserId: 'keeper-1', fromRole: 'keeper', toRole: 'owner', authorityRevision: 4 }) }]);
    expect(after.continuityOutbox).toEqual([]);
    expect(published).toEqual([expect.objectContaining({ version: 1,
      event_id: expect.stringMatching(/^[0-9a-f-]{36}$/), transition: 'owner_promoted',
      actor_label: 'Primary keeper', subject_label: 'Second keeper' })]);
  });

  test('replays the identical promotion event after publication crashes before outbox checkpoint', async () => {
    const f = fixture(); const grants = createReauthGrantStore(); const authority = new Map(); let crash = true;
    const publish = jest.fn(async event => {
      const prior = authority.get(event.event_id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(event)) throw Object.assign(new Error('conflict'), { code: 'KEEPER_CONTINUITY_CONFLICT' });
      authority.set(event.event_id, structuredClone(event));
    });
    const service = createLocalAuthService({ notesDir: f.root, setupTokenFile: f.setupTokenFile,
      stateFile: f.stateFile, reauthGrantStore: grants, publishContinuity: publish,
      crashInjector: point => { if (crash && point === 'after_continuity_publication') { crash = false; throw new Error('crash:publication'); } } });
    await expect(service.promoteKeeper({ grant: grants.issue(BINDING).grant, authorityRevision: 3,
      actorLabel: 'Primary keeper', subjectLabel: 'Second keeper', actorUserId: 'owner-1',
      sessionId: 'session-1', targetUserId: 'keeper-1' })).rejects.toThrow('crash:publication');
    const retained = loadState(f.stateFile).continuityOutbox[0];
    expect(authority.get(retained.event_id)).toEqual(retained);
    const recovered = createLocalAuthService({ notesDir: f.root, setupTokenFile: f.setupTokenFile,
      stateFile: f.stateFile, publishContinuity: publish });
    await recovered.ready();
    expect(publish).toHaveBeenNthCalledWith(2, retained);
    expect(loadState(f.stateFile).continuityOutbox).toEqual([]);
  });

  test('retains promotion continuity evidence and marks human auth unavailable on publication conflict', async () => {
    const f = fixture(); const grants = createReauthGrantStore();
    const conflict = jest.fn(async () => { throw Object.assign(new Error('different content'), { code: 'KEEPER_CONTINUITY_CONFLICT' }); });
    const service = createLocalAuthService({ notesDir: f.root, setupTokenFile: f.setupTokenFile,
      stateFile: f.stateFile, reauthGrantStore: grants, publishContinuity: conflict });
    await expect(service.promoteKeeper({ grant: grants.issue(BINDING).grant, authorityRevision: 3,
      actorLabel: 'Primary keeper', subjectLabel: 'Second keeper', actorUserId: 'owner-1',
      sessionId: 'session-1', targetUserId: 'keeper-1' })).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
    expect(loadState(f.stateFile).continuityOutbox).toHaveLength(1);
    await expect(service.ready()).resolves.toEqual([]);
    expect(service.humanAuthAvailable()).toBe(false);
    expect(loadState(f.stateFile).continuityOutbox).toHaveLength(1);
  });

  test('detects a same-ID Local Auth outbox mutation after promotion publication', async () => {
    const f = fixture(); const grants = createReauthGrantStore();
    const service = createLocalAuthService({ notesDir: f.root, setupTokenFile: f.setupTokenFile,
      stateFile: f.stateFile, reauthGrantStore: grants, publishContinuity: async event => {
        const state = loadState(f.stateFile);
        state.continuityOutbox = state.continuityOutbox.map(item => item.event_id === event.event_id
          ? { ...item, actor_label: 'Changed after publication' } : item);
        saveState(f.stateFile, state);
      } });
    await expect(service.promoteKeeper({ grant: grants.issue(BINDING).grant, authorityRevision: 3,
      actorLabel: 'Primary keeper', subjectLabel: 'Second keeper', actorUserId: 'owner-1',
      sessionId: 'session-1', targetUserId: 'keeper-1' })).rejects.toMatchObject({ code: 'KEEPER_CONTINUITY_CONFLICT' });
    expect(loadState(f.stateFile).continuityOutbox[0].actor_label).toBe('Changed after publication');
  });

  test('preserves unrelated users while applying explicit actor/subject labels', async () => {
    const f = fixture(); const state = loadState(f.stateFile);
    state.users.push({ id: 'other', username: 'other', role: 'keeper', password: createPasswordRecord(PASSWORD) });
    saveState(f.stateFile, state);
    const grants = createReauthGrantStore(); const service = createLocalAuthService({ notesDir: f.root,
      setupTokenFile: f.setupTokenFile, stateFile: f.stateFile, reauthGrantStore: grants });
    const grant = grants.issue(BINDING).grant;
    await service.promoteKeeper({ grant, authorityRevision: 3, actorLabel: 'Actor', subjectLabel: 'Subject',
      actorUserId: 'owner-1', sessionId: 'session-1', targetUserId: 'keeper-1' });
    expect(loadState(f.stateFile).users.find(user => user.id === 'other')).toMatchObject({ role: 'keeper' });
  });

  test('serializes same-revision promotions so exactly one wins', async () => {
    const f = fixture(); const grants = createReauthGrantStore();
    const service = createLocalAuthService({ notesDir: f.root, setupTokenFile: f.setupTokenFile, stateFile: f.stateFile, reauthGrantStore: grants });
    const first = grants.issue(BINDING); const second = grants.issue(BINDING);
    const input = grant => ({ grant, authorityRevision: 3, actorLabel: 'Primary keeper', subjectLabel: 'Second keeper',
      actorUserId: 'owner-1', sessionId: 'session-1', targetUserId: 'keeper-1' });
    const results = await Promise.all([service.promoteKeeper(input(first.grant)), service.promoteKeeper(input(second.grant))]);
    expect(results.map(result => result.status).sort()).toEqual([200, 403]);
    const state = loadState(f.stateFile);
    expect(state.authorityRevision).toBe(4); expect(state.auditOutbox).toHaveLength(1); expect(state.continuityOutbox).toHaveLength(0);
  });

  test.each([
    ['demo role', state => { state.users[1].role = 'demo'; }],
    ['disabled target', state => { state.users[1].disabled = true; }],
    ['pending target', state => { state.users[1].revocation_pending = true; state.operations = []; }],
    ['removed target', state => { state.users[1].removed = true; }],
    ['wrong revision', state => { state.authorityRevision = 4; }],
    ['full audit outbox', state => { state.auditOutbox = Array.from({ length: 1000 }, (_, index) => ({ version: 1,
      record: { event: 'owner_authority_change', actorUserId: 'owner-1', targetUserId: 'keeper-1',
        outcome: 'success', timestamp: '2026-08-15T00:00:00.000Z',
        eventId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        fromRole: 'keeper', toRole: 'owner', authorityRevision: 3 } })); }]
  ])('fails closed for %s', async (_name, mutate) => {
    const f = fixture(); const state = loadState(f.stateFile); mutate(state);
    if (_name === 'pending target') expect(() => saveState(f.stateFile, state)).toThrow('pending linkage');
    if (_name === 'pending target') return;
    saveState(f.stateFile, state);
    const grants = createReauthGrantStore(); const service = createLocalAuthService({ notesDir: f.root,
      setupTokenFile: f.setupTokenFile, stateFile: f.stateFile, reauthGrantStore: grants });
    const issued = grants.issue(BINDING);
    const result = await service.promoteKeeper({ grant: issued.grant, authorityRevision: 3,
      actorLabel: 'Primary keeper', subjectLabel: 'Second keeper', actorUserId: 'owner-1',
      sessionId: 'session-1', targetUserId: 'keeper-1' });
    expect(result.status).not.toBe(200);
  });

  test('a thrown authority write does not poison later serialized promotions', async () => {
    const f = fixture(); const grants = createReauthGrantStore();
    const service = createLocalAuthService({ notesDir: f.root, setupTokenFile: f.setupTokenFile,
      stateFile: f.stateFile, reauthGrantStore: grants });
    const rename = jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('disk'); });
    const input = grant => ({ grant, authorityRevision: 3, actorLabel: 'Actor', subjectLabel: 'Subject',
      actorUserId: 'owner-1', sessionId: 'session-1', targetUserId: 'keeper-1' });
    try { await expect(service.promoteKeeper(input(grants.issue(BINDING).grant))).rejects.toThrow('disk'); }
    finally { rename.mockRestore(); }
    await expect(service.promoteKeeper(input(grants.issue(BINDING).grant))).resolves.toMatchObject({ status: 200 });
  });
});

describe('EV-03A passkey re-auth service', () => {
  function serviceFixture(overrides = {}) {
    const grants = Object.hasOwn(overrides, 'grants') ? overrides.grants : createReauthGrantStore();
    const authApi = { pruneExpiredVerifications: jest.fn(async () => {}),
      generateAuthenticationOptions: jest.fn(async () => ({ options: { challenge: 'c' }, setCookie: 'better-auth.better-auth-passkey=value; Path=/' })),
      verifyAuthentication: jest.fn(async () => ({ session: { token: 'ba-token', userId: 'localauth:owner-1' }, user: { id: 'localauth:owner-1' } })),
      revokeSession: jest.fn(async () => {}), ...overrides.authApi };
    let sequence = 6;
    const service = createPasskeyReauthService({ authApi, reauthGrantStore: grants, enabled: true,
      randomBytes: () => Buffer.alloc(32, ++sequence), logger: { error: jest.fn() } });
    return { service, grants, authApi };
  }
  const input = { ...BINDING, origin: 'https://example.test' };

  test('verifies actor binding, revokes transient session, and issues no login session', async () => {
    const { service, grants, authApi } = serviceFixture();
    const options = await service.generateOptions(input);
    const result = await service.verify({ ...input, ceremonyHandle: options.body.ceremonyHandle,
      response: { id: 'credential' } });
    expect(result).toMatchObject({ status: 200, body: { grant: expect.any(String), expires_at: expect.any(String) } });
    expect(authApi.revokeSession).toHaveBeenCalledWith('ba-token');
    expect(grants.consume(result.body.grant, BINDING)).toBe(true);
    expect(result.sessionToken).toBeUndefined();
  });

  test.each([
    ['revoke failure', { revokeSession: jest.fn(async () => { throw new Error('no'); }) }],
    ['wrong bridge actor', { verifyAuthentication: jest.fn(async () => ({ session: { token: 't', userId: 'localauth:other' }, user: { id: 'localauth:other' } })) }],
    ['missing token', { verifyAuthentication: jest.fn(async () => ({ session: { userId: 'localauth:owner-1' }, user: { id: 'localauth:owner-1' } })) }]
  ])('issues no grant on %s', async (_name, authApi) => {
    const f = serviceFixture({ authApi }); const options = await f.service.generateOptions(input);
    const result = await f.service.verify({ ...input, ceremonyHandle: options.body.ceremonyHandle, response: { id: 'credential' } });
    expect(result.status).not.toBe(200); expect(f.grants.size()).toBe(0);
  });

  test('consumes ceremony on wrong operation binding', async () => {
    const f = serviceFixture(); const options = await f.service.generateOptions(input);
    expect((await f.service.verify({ ...input, targetId: 'other', ceremonyHandle: options.body.ceremonyHandle,
      response: { id: 'credential' } })).status).toBe(401);
    expect((await f.service.verify({ ...input, ceremonyHandle: options.body.ceremonyHandle,
      response: { id: 'credential' } })).status).toBe(401);
  });

  test('covers disabled/default, capacity, expiry, option failures, missing cookie, and verify failures', async () => {
    expect((await createPasskeyReauthService().generateOptions()).status).toBe(503);
    expect((await createPasskeyReauthService().verify()).status).toBe(503);

    let now = 0;
    const capacity = createPasskeyReauthService({ enabled: true, capacity: 0, now: () => now,
      authApi: {}, reauthGrantStore: createReauthGrantStore(), logger: { error: jest.fn() } });
    expect((await capacity.generateOptions(input)).status).toBe(503);

    const throwing = serviceFixture({ authApi: { pruneExpiredVerifications: jest.fn(async () => { throw new Error('no'); }) } });
    expect((await throwing.service.generateOptions(input)).status).toBe(503);
    const missingCookie = serviceFixture({ authApi: { generateAuthenticationOptions: jest.fn(async () => ({ options: {} })) } });
    expect((await missingCookie.service.generateOptions(input)).status).toBe(503);

    const expiring = createPasskeyReauthService({ enabled: true, now: () => now, ttlMs: 1,
      randomBytes: () => Buffer.alloc(32, 8), reauthGrantStore: createReauthGrantStore(), logger: { error: jest.fn() },
      authApi: { pruneExpiredVerifications: async () => {}, generateAuthenticationOptions: async () => ({ options: {}, setCookie: 'better-auth.better-auth-passkey=v' }),
        verifyAuthentication: async () => { throw new Error('should not run'); } } });
    const options = await expiring.generateOptions(input); now = 2;
    expect((await expiring.verify({ ...input, ceremonyHandle: options.body.ceremonyHandle, response: { id: 'c' } })).status).toBe(401);

    const verifyThrows = serviceFixture({ authApi: { verifyAuthentication: jest.fn(async () => { throw new Error('no'); }) } });
    const verifyOptions = await verifyThrows.service.generateOptions(input);
    expect((await verifyThrows.service.verify({ ...input, ceremonyHandle: verifyOptions.body.ceremonyHandle,
      response: { id: 'c' } })).status).toBe(401);
    expect((await verifyThrows.service.verify({ ...input, ceremonyHandle: '', response: { id: '' } })).status).toBe(401);
    expect((await verifyThrows.service.verify({ ...input, ceremonyHandle: 'x', response: {} })).status).toBe(401);
    expect((await verifyThrows.service.verify({ ...input, ceremonyHandle: 'x', response: { id: 'x'.repeat(513) } })).status).toBe(401);

    const grantUnavailable = serviceFixture({ grants: null });
    const grantOptions = await grantUnavailable.service.generateOptions(input);
    expect((await grantUnavailable.service.verify({ ...input, ceremonyHandle: grantOptions.body.ceremonyHandle,
      response: { id: 'credential' } })).status).toBe(503);

    const queued = serviceFixture();
    const firstOptions = await queued.service.generateOptions(input);
    const secondOptions = await queued.service.generateOptions(input);
    const [first, second] = await Promise.all([
      queued.service.verify({ ...input, ceremonyHandle: firstOptions.body.ceremonyHandle, response: { id: 'a' } }),
      queued.service.verify({ ...input, ceremonyHandle: secondOptions.body.ceremonyHandle, response: { id: 'b' } })
    ]);
    expect(first.status).toBe(200); expect(second.status).toBe(200);

    const throwingGrant = serviceFixture({ grants: { issue: () => { throw new Error('grant failure'); } } });
    const throwingOptions = await throwingGrant.service.generateOptions(input);
    await expect(throwingGrant.service.verify({ ...input, ceremonyHandle: throwingOptions.body.ceremonyHandle,
      response: { id: 'credential' } })).rejects.toThrow('grant failure');
    const recoveryOptions = await throwingGrant.service.generateOptions(input);
    await expect(throwingGrant.service.verify({ ...input, ceremonyHandle: recoveryOptions.body.ceremonyHandle,
      response: { id: 'credential' } })).rejects.toThrow('grant failure');
  });

  test('reserves ceremony capacity before asynchronous option generation', async () => {
    let release;
    const service = createPasskeyReauthService({ enabled: true, capacity: 1,
      authApi: { pruneExpiredVerifications: async () => {}, generateAuthenticationOptions: () => new Promise(resolve => { release = resolve; }) },
      reauthGrantStore: createReauthGrantStore(), randomBytes: () => Buffer.alloc(32, 9), logger: { error: jest.fn() } });
    const first = service.generateOptions(input); await Promise.resolve();
    expect((await service.generateOptions(input)).status).toBe(503);
    release({ options: {}, setCookie: 'better-auth.better-auth-passkey=value' });
    expect((await first).status).toBe(200);
  });
});

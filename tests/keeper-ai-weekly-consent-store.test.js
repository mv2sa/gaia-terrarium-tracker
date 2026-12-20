'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createWeeklyConsentStore } = require('../lib/keeper-ai/weekly-consent-store');
const {
  scopeSegments,
  isDiskFullError,
  withScopeArtifactLock,
  readAnchoredJsonFile,
  writeAnchoredJsonFile,
  listAnchoredFilenames,
  unlinkAnchoredFileInCtx
} = require('../lib/keeper-ai/artifact-io');

describe('weekly consent store and artifact-io safety', () => {
  let dir, store, now;
  const scope = { id: 'arbitrary', kind: 'enclosure' };
  const refScope = { id: 'room-ambient', kind: 'reference' };
  const enable = {
    scope, activeProvider: 'google', actorId: 'owner', enabled: true, confirm_enrichment: true,
    expected_provider: 'google', expected_connection: null, expected_consent_revision: 0, expected_scope_kind: 'enclosure'
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'consent-'));
    now = Date.parse('2026-12-05T13:00:00.000Z');
    store = createWeeklyConsentStore({ notesDir: dir, fs, path, crypto, clock: () => now });
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('defaults off for arbitrary enclosure and reference scopes and enforces independent recipient-bound confirmations', () => {
    expect(store.evaluateScope({ scope, activeProvider: 'google' })).toMatchObject({
      enabled: false, effective_enabled: false, needs_reconfirm: false,
      include_notes: false, effective_include_notes: false, consent_revision: 0
    });
    expect(store.evaluateScope({ scope: refScope, activeProvider: 'google' }).effective_enabled).toBe(false);

    expect(() => store.updateScopePolicy({ scope })).toThrow(expect.objectContaining({ code: 'CONSENT_INVALID', status: 400 }));
    expect(() => store.updateScopePolicy({ scope, enabled: 'yes' })).toThrow(expect.objectContaining({ code: 'CONSENT_INVALID', status: 400 }));
    expect(() => store.updateScopePolicy({ ...enable, confirm_enrichment: false })).toThrow(expect.objectContaining({ code: 'CONSENT_REQUIRED', status: 400 }));
    expect(() => store.updateScopePolicy({ ...enable, activeProvider: 'unknown' })).toThrow(expect.objectContaining({ code: 'KEEPER_AI_UNCONFIGURED', status: 400 }));
    expect(() => store.updateScopePolicy({ ...enable, expected_provider: undefined })).toThrow(expect.objectContaining({ code: 'CONSENT_INVALID', status: 400 }));
    expect(() => store.updateScopePolicy({ ...enable, expected_consent_revision: undefined })).toThrow(expect.objectContaining({ code: 'CONSENT_INVALID', status: 400 }));
    expect(() => store.updateScopePolicy({ ...enable, expected_provider: 'openai' })).toThrow(expect.objectContaining({ code: 'CONSENT_STALE', status: 409 }));
    expect(() => store.updateScopePolicy({ ...enable, expected_consent_revision: 9 })).toThrow(expect.objectContaining({ code: 'CONSENT_STALE', status: 409 }));
    expect(() => store.updateScopePolicy({ ...enable, expected_scope_kind: undefined })).toThrow(expect.objectContaining({ code: 'CONSENT_INVALID', status: 400 }));
    expect(() => store.updateScopePolicy({ ...enable, expected_scope_kind: 'reference' })).toThrow(expect.objectContaining({ code: 'CONSENT_STALE', status: 409 }));
    expect(() => store.updateScopePolicy({ ...enable, providerConfigEpoch: 5, expected_provider_config_epoch: 4 })).toThrow(expect.objectContaining({ code: 'CONSENT_STALE', status: 409 }));
    expect(() => store.updateScopePolicy({ ...enable, providerConfigEpoch: 5 })).toThrow(expect.objectContaining({ code: 'CONSENT_INVALID', status: 400 }));
    expect(() => store.updateScopePolicy({ ...enable, expected_connection: { resource: 'r', deployment: 'd' } })).toThrow(expect.objectContaining({ code: 'CONSENT_STALE', status: 409 }));
    expect(() => store.updateScopePolicy({ scope, activeProvider: 'google', actorId: 'owner', include_notes: true, confirm_notes: true,
      expected_provider: 'google', expected_connection: null, expected_consent_revision: 0, expected_scope_kind: 'enclosure' }))
      .toThrow(expect.objectContaining({ code: 'WEEKLY_AI_OPT_IN_REQUIRED', status: 400 }));

    const enabledState = store.updateScopePolicy(enable);
    expect(enabledState).toMatchObject({ enabled: true, effective_enabled: true, include_notes: false, effective_include_notes: false, consent_revision: 1 });
    expect(() => store.updateScopePolicy({ scope, activeProvider: 'google', actorId: 'owner', include_notes: true }))
      .toThrow(expect.objectContaining({ code: 'NOTES_CONSENT_REQUIRED', status: 400 }));

    const withNotes = store.updateScopePolicy({ scope, activeProvider: 'google', actorId: 'owner', include_notes: true, confirm_notes: true,
      expected_provider: 'google', expected_connection: null, expected_consent_revision: 1, expected_scope_kind: 'enclosure' });
    expect(withNotes).toMatchObject({ effective_enabled: true, include_notes: true, effective_include_notes: true, consent_revision: 2 });

    const notesOff = store.updateScopePolicy({ scope, activeProvider: 'google', actorId: 'owner', include_notes: false });
    expect(notesOff).toMatchObject({ effective_enabled: true, include_notes: false, effective_include_notes: false, consent_revision: 3 });

    const disabled = store.updateScopePolicy({ scope, enabled: false });
    expect(disabled).toMatchObject({ enabled: false, effective_enabled: false, include_notes: false, consent_revision: 4 });
  });

  test('closing a pending revision preserves a committed grant and rejects a delayed opt-out or grant', () => {
    const withNotes = store.updateScopePolicy({ ...enable, include_notes: true, confirm_notes: true });
    store.settlePendingChange(scope, scope.kind, 0);
    expect(store.evaluateScope({ scope, activeProvider: 'google' })).toEqual(withNotes);
    store.settlePendingChange(scope, scope.kind, withNotes.consent_revision);
    expect(store.evaluateScope({ scope, activeProvider: 'google' })).toEqual({ ...withNotes, consent_revision: 3 });
    expect(() => store.updateScopePolicy({ scope, include_notes: false, expected_consent_revision: 2 })).toThrow('CONSENT_STALE');
    expect(() => store.updateScopePolicy({ ...enable, expected_consent_revision: 2 })).toThrow('CONSENT_STALE');
    expect(store.updateScopePolicy({ scope, enabled: false }).enabled).toBe(false);
  });

  test('provider-bound reconfirmation advances revision across round trips and Azure connection changes', () => {
    store.updateScopePolicy({ ...enable, include_notes: true, confirm_notes: true });
    const revBeforeSwitch = store.evaluateScope({ scope, activeProvider: 'google' }).consent_revision;
    store.markProviderChanged('openai');
    const revAfterOpenAi = store.evaluateScope({ scope, activeProvider: 'openai' }).consent_revision;
    expect(revAfterOpenAi).toBe(revBeforeSwitch + 1);
    expect(store.evaluateScope({ scope, activeProvider: 'openai' })).toMatchObject({
      enabled: true, effective_enabled: false, needs_reconfirm: true, notes_needs_reconfirm: true, effective_include_notes: false
    });
    // Switching back to google advances revision again and does not bypass required reconfirmation.
    store.markProviderChanged('google');
    expect(store.evaluateScope({ scope, activeProvider: 'google' })).toMatchObject({
      enabled: true, effective_enabled: false, needs_reconfirm: true, notes_needs_reconfirm: true, effective_include_notes: false
    });
    // Reconfirming enrichment for openai keeps notes paused until notes are also reconfirmed.
    const currentRev = store.evaluateScope({ scope, activeProvider: 'openai' }).consent_revision;
    const reconfirmed = store.updateScopePolicy({ scope, activeProvider: 'openai', actorId: 'owner', enabled: true, confirm_enrichment: true,
      expected_provider: 'openai', expected_connection: null, expected_consent_revision: currentRev, expected_scope_kind: 'enclosure' });
    expect(reconfirmed).toMatchObject({ effective_enabled: true, include_notes: true, notes_needs_reconfirm: true, effective_include_notes: false });

    const azureConn = { resource: 'res-a', deployment: 'dep-1' };
    const azure = { scope: refScope, activeProvider: 'azure_foundry', activeConnection: azureConn, actorId: 'owner',
      enabled: true, confirm_enrichment: true, expected_provider: 'azure_foundry', expected_connection: azureConn,
      expected_consent_revision: 0, expected_scope_kind: 'reference' };
    expect(() => store.updateScopePolicy({ ...azure, activeConnection: null })).toThrow(expect.objectContaining({ code: 'KEEPER_AI_UNCONFIGURED' }));
    expect(() => store.updateScopePolicy({ ...azure, expected_connection: null })).toThrow(expect.objectContaining({ code: 'CONSENT_INVALID', status: 400 }));
    expect(() => store.updateScopePolicy({ ...azure, expected_connection: { resource: 'res-a', deployment: 'dep-other' } }))
      .toThrow(expect.objectContaining({ code: 'CONSENT_STALE', status: 409 }));
    store.updateScopePolicy(azure);
    expect(store.evaluateScope({ scope: refScope, activeProvider: 'azure_foundry', activeConnection: { resource: 'res-a', deployment: 'dep-2' } }).needs_reconfirm).toBe(true);
    expect(store.evaluateScope({ scope: { ...refScope, kind: 'enclosure' }, activeProvider: 'azure_foundry', activeConnection: azureConn }).scope_kind_matches).toBe(false);
    store.markProviderChanged('google');
    expect(store.evaluateScope({ scope: refScope, activeProvider: 'google' }).needs_reconfirm).toBe(true);
  });

  test.each(['missing', 'mismatched', 'kind changed'])('a %s binding needs a new notes grant at the rebound revision', problem => {
    const prior = store.updateScopePolicy({ ...enable, include_notes: true, confirm_notes: true });
    const file = path.join(dir, scope.id, '.keeper-reports', '.consent-binding.json');
    const next = problem === 'kind changed' ? { ...scope, kind: 'reference' } : scope;
    if (problem === 'missing') fs.unlinkSync(file);
    else {
      const binding = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (problem === 'mismatched') binding.token = 'different';
      else binding.scope_kind = next.kind;
      fs.writeFileSync(file, JSON.stringify(binding));
    }
    const reconfirm = { ...enable, scope: next, expected_scope_kind: next.kind, expected_consent_revision: prior.consent_revision };
    const notes = { ...reconfirm, enabled: undefined, confirm_enrichment: false, include_notes: true, confirm_notes: true };
    expect(() => store.updateScopePolicy(notes)).toThrow(expect.objectContaining({ code: 'WEEKLY_AI_OPT_IN_REQUIRED' }));
    expect(() => store.updateScopePolicy({ ...reconfirm, include_notes: true, confirm_notes: true }))
      .toThrow(expect.objectContaining({ code: 'CONSENT_STALE' }));
    expect(fs.existsSync(file)).toBe(problem !== 'missing');
    expect(store.evaluateScope({ scope: next, activeProvider: 'google' })).toMatchObject({
      consent_revision: prior.consent_revision, effective_enabled: false, effective_include_notes: false
    });
    const rebound = store.updateScopePolicy(reconfirm);
    expect(rebound).toMatchObject({ effective_enabled: true, include_notes: false, effective_include_notes: false,
      consent_revision: prior.consent_revision + 1 });
    expect(store.readState().scopes[scope.id]).toMatchObject({ scope_kind: next.kind, include_notes: false,
      notes_consented_provider: null, notes_consented_connection: null, notes_consented_at: null, notes_granted_by: null });
    expect(() => store.updateScopePolicy(notes)).toThrow(expect.objectContaining({ code: 'CONSENT_STALE' }));
    expect(store.updateScopePolicy({ ...notes, expected_consent_revision: rebound.consent_revision }))
      .toMatchObject({ effective_include_notes: true, consent_revision: rebound.consent_revision + 1 });
  });

  test('a matching scope keeps active notes only for the same Azure recipient', () => {
    const connection = { resource: 'test-host', deployment: 'example' };
    const azure = { ...enable, activeProvider: 'azure_foundry', expected_provider: 'azure_foundry',
      activeConnection: connection, expected_connection: connection };
    const granted = store.updateScopePolicy({ ...azure, include_notes: true, confirm_notes: true });
    const unchanged = store.updateScopePolicy({ ...azure, expected_consent_revision: granted.consent_revision });
    expect(unchanged.effective_include_notes).toBe(true);
    const replacement = { ...connection, deployment: 'other' };
    const changed = { ...azure, activeConnection: replacement, expected_connection: replacement,
      expected_consent_revision: unchanged.consent_revision };
    expect(() => store.updateScopePolicy({ ...changed, include_notes: true, confirm_notes: true }))
      .toThrow(expect.objectContaining({ code: 'CONSENT_STALE' }));
    const renewed = store.updateScopePolicy(changed);
    expect(renewed).toMatchObject({ effective_enabled: true, effective_include_notes: false, notes_needs_reconfirm: true });
    expect(store.updateScopePolicy({ ...changed, enabled: undefined, confirm_enrichment: false,
      include_notes: true, confirm_notes: true, expected_consent_revision: renewed.consent_revision }).effective_include_notes).toBe(true);
  });

  test('scope deletion advances revision monotonically so stale first-time opt-in dialog cannot authorize replacement scope', () => {
    store.updateScopePolicy(enable);
    const bindingFile = path.join(dir, scope.id, '.keeper-reports', '.consent-binding.json');
    expect(fs.existsSync(bindingFile)).toBe(true);
    fs.unlinkSync(bindingFile);
    expect(store.evaluateScope({ scope, activeProvider: 'google' })).toMatchObject({
      binding_valid: false, effective_enabled: false, needs_reconfirm: true
    });
    fs.writeFileSync(bindingFile, JSON.stringify({ version: 1, scope_id: scope.id, scope_kind: scope.kind, token: 'wrong-token' }), { mode: 0o600 });
    expect(store.evaluateScope({ scope, activeProvider: 'google' })).toMatchObject({ binding_valid: false, effective_enabled: false });
    store.revokeScope(scope.id);
    // Revocation retains a non-repeating tombstone (consent_revision bumped from 1 -> 2, enabled: false).
    expect(store.readState().scopes[scope.id]).toMatchObject({ enabled: false, scope_token: null, consent_revision: 2 });
    expect(() => store.updateScopePolicy(enable)).toThrow(expect.objectContaining({ code: 'CONSENT_STALE', status: 409 }));

    // Even a never-opted-in scope (revision 0) deleted & recreated rejects a stale revision-0 opt-in dialog!
    const freshScope = { id: 'first-time-scope', kind: 'enclosure' };
    store.revokeScope(freshScope.id, { kind: 'enclosure' });
    expect(store.evaluateScope({ scope: freshScope, activeProvider: 'google' }).consent_revision).toBe(1);
    expect(() => store.updateScopePolicy({
      scope: freshScope, activeProvider: 'google', actorId: 'owner', enabled: true, confirm_enrichment: true,
      expected_provider: 'google', expected_connection: null, expected_consent_revision: 0, expected_scope_kind: 'enclosure'
    })).toThrow(expect.objectContaining({ code: 'CONSENT_STALE', status: 409 }));
  });

  test('missing notes confirmation leaves zero side effects and corrupt state is never overwritten', () => {
    expect(() => store.updateScopePolicy({ ...enable, include_notes: true })).toThrow(expect.objectContaining({ code: 'NOTES_CONSENT_REQUIRED' }));
    expect(fs.readdirSync(dir)).toEqual([]);

    store.updateScopePolicy({ ...enable, actorId: '   ', include_notes: true, confirm_notes: true });
    expect(store.readState().scopes[scope.id]).toMatchObject({ granted_by: null, notes_granted_by: null });

    const file = path.join(dir, 'auth', 'keeper-ai-weekly-consent.json');
    fs.writeFileSync(file, '{invalid');
    expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(() => store.updateScopePolicy(enable)).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
    expect(fs.readFileSync(file, 'utf8')).toBe('{invalid');

    fs.writeFileSync(file, JSON.stringify({ version: 2, scopes: {} }));
    expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
  });

  test('kernel flock lock contention fails closed and crash releases lock immediately without wedging storage', () => {
    const busyConsentStore = createWeeklyConsentStore({ notesDir: dir, fs, path, crypto, clock: () => now, lockFd: () => false });
    expect(() => busyConsentStore.updateScopePolicy(enable)).toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));

    const throwingConsentStore = createWeeklyConsentStore({
      notesDir: dir, fs, path, crypto, clock: () => now,
      lockFd: () => { throw new Error('flock failed'); }
    });
    expect(() => throwingConsentStore.updateScopePolicy(enable)).toThrow(expect.objectContaining({ code: 'STATE_MUTATION_CONFLICT' }));

    expect(() => withScopeArtifactLock({ fs, path, notesDir: dir, scope, lockFd: () => false, work: () => {} }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_LOCK_BUSY', status: 409 }));
    expect(() => withScopeArtifactLock({ fs, path, notesDir: dir, scope, lockFd: () => { throw new Error('flock failed'); }, work: () => {} }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_LOCK_BUSY', status: 409 }));

    // Real cross-process crash test: a child acquires flock on .keeper-reports and exits with SIGKILL;
    // kernel releases the flock immediately so the parent succeeds without any orphaned lock file.
    const { spawnSync } = require('child_process');
    const reportDir = path.join(dir, scope.id, '.keeper-reports');
    fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
    const child = spawnSync(process.execPath, ['-e', `
      const fs = require('fs');
      const { tryLockReportDirectory } = require('./lib/report-directory-lock');
      const fd = fs.openSync(${JSON.stringify(reportDir)}, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      if (!tryLockReportDirectory(fd)) process.exit(2);
      process.kill(process.pid, 'SIGKILL');
    `], { cwd: process.cwd() });
    expect(child.signal).toBe('SIGKILL');
    expect(withScopeArtifactLock({ fs, path, notesDir: dir, scope, work: () => 'recovered' })).toBe('recovered');
  });

  test('artifact-io rejects JSON null, prevents immutable overwrite on concurrent EEXIST, and classifies post-commit anchor failure as uncertain', () => {
    const reportsDir = path.join(dir, scope.id, '.keeper-reports');
    fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
    // Persisted JSON `null` or array must NEVER masquerade as missing (ENOENT).
    fs.writeFileSync(path.join(reportsDir, 'null.json'), 'null', { mode: 0o600 });
    expect(() => readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'null.json' }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_CORRUPT' }));
    fs.writeFileSync(path.join(reportsDir, 'arr.json'), '[]', { mode: 0o600 });
    expect(() => readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'arr.json' }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_CORRUPT' }));

    // Competing destination created concurrently before linkSync fails closed with ARTIFACT_EXISTS and preserves winner.
    const competingFs = {
      ...fs,
      linkSync: (src, dst) => {
        fs.writeFileSync(path.join(reportsDir, 'immutable.json'), JSON.stringify({ winner: 'existing' }), { mode: 0o600 });
        return fs.linkSync(src, dst);
      }
    };
    expect(() => writeAnchoredJsonFile({ fs: competingFs, path, crypto, notesDir: dir, scope, filename: 'immutable.json', value: { winner: 'late' }, noOverwrite: true }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_EXISTS', status: 409 }));
    expect(readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'immutable.json' })).toEqual({ winner: 'existing' });
    expect(fs.readdirSync(reportsDir).filter(name => name.startsWith('.ai-tmp-'))).toEqual([]);

    // Post-commit anchor recheck failure inside withScopeArtifactLock throws ARTIFACT_SAVE_UNCERTAIN.
    const failingRecheckFs = {
      ...fs,
      readlinkSync: (() => {
        let calls = 0;
        return (...args) => {
          calls++;
          const value = fs.readlinkSync(...args);
          // Fail the final recheck after commit has already succeeded.
          if (calls >= 12) return '/moved/elsewhere';
          return value;
        };
      })()
    };
    expect(() => withScopeArtifactLock({
      fs: failingRecheckFs, path, notesDir: dir, scope,
      work: ctx => {
        writeAnchoredJsonFile({ fs: failingRecheckFs, path, crypto, notesDir: dir, scope, filename: 'post-anchor.json', value: { ok: true }, noOverwrite: true, ctx });
      }
    })).toThrow(expect.objectContaining({ code: 'ARTIFACT_SAVE_UNCERTAIN', status: 503 }));
    expect(readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'post-anchor.json' })).toEqual({ ok: true });

    // Crash window between linkSync and unlinkSync leaves destination and .ai-tmp-*.tmp sharing
    // the same inode (nlink === 2): next reader/scanner/lock self-heals cleanly back to nlink === 1!
    const publishedFile = path.join(reportsDir, 'crashed-link.json');
    const orphanTemp = path.join(reportsDir, '.ai-tmp-11111111-1111-4111-8111-111111111111.tmp');
    fs.writeFileSync(orphanTemp, JSON.stringify({ recovered: true }), { mode: 0o600 });
    fs.linkSync(orphanTemp, publishedFile);
    expect(fs.lstatSync(publishedFile).nlink).toBe(2);
    expect(readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'crashed-link.json' })).toEqual({ recovered: true });
    expect(fs.lstatSync(publishedFile).nlink).toBe(1);
    expect(fs.existsSync(orphanTemp)).toBe(false);

    // Same crash-window self-healing during listAnchoredFilenames scan.
    const publishedFile2 = path.join(reportsDir, 'ai-review-crashed.json');
    const orphanTemp2 = path.join(reportsDir, '.ai-tmp-22222222-2222-4222-8222-222222222222.tmp');
    fs.writeFileSync(orphanTemp2, JSON.stringify({ recovered: 2 }), { mode: 0o600 });
    fs.linkSync(orphanTemp2, publishedFile2);
    expect(listAnchoredFilenames({ fs, path, notesDir: dir, scope, prefix: 'ai-review-' })).toContain('ai-review-crashed.json');
    expect(fs.lstatSync(publishedFile2).nlink).toBe(1);
    expect(fs.existsSync(orphanTemp2)).toBe(false);

    // An external non-temp hardlink (nlink === 2 with NO matching .ai-tmp-*.tmp) MUST STILL fail closed!
    const legitFile = path.join(reportsDir, 'hardlink-victim.json');
    const externalLink = path.join(dir, 'outside-link.json');
    fs.writeFileSync(legitFile, JSON.stringify({ secret: false }), { mode: 0o600 });
    fs.linkSync(legitFile, externalLink);
    expect(() => readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'hardlink-victim.json' }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_PATH_UNSAFE' }));
    fs.unlinkSync(externalLink);
  });

  test('artifact-io enforces scope, path, symlink, mode, size, ENOSPC and post-rename uncertainty', () => {
    expect(() => scopeSegments({ id: '../bad', kind: 'enclosure' })).toThrow(expect.objectContaining({ code: 'ARTIFACT_SCOPE_INVALID' }));
    expect(() => scopeSegments({ id: 'ok', kind: 'other' })).toThrow(expect.objectContaining({ code: 'ARTIFACT_SCOPE_INVALID' }));
    expect(isDiskFullError({ code: 'ENOSPC' })).toBe(true);
    expect(isDiskFullError({ cause: { code: 'EDQUOT' } })).toBe(true);
    expect(isDiskFullError({ code: 'EIO' })).toBe(false);

    expect(readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'missing.json' })).toBeNull();
    expect(listAnchoredFilenames({ fs, path, notesDir: dir, scope, prefix: 'ai-' })).toEqual([]);
    expect(() => readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: '../bad.json' }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_PATH_UNSAFE' }));

    writeAnchoredJsonFile({ fs, path, crypto, notesDir: dir, scope, filename: 'item.json', value: { ok: true }, noOverwrite: true });
    expect(readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'item.json' })).toEqual({ ok: true });
    expect(() => writeAnchoredJsonFile({ fs, path, crypto, notesDir: dir, scope, filename: 'item.json', value: { ok: false }, noOverwrite: true }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_EXISTS', status: 409 }));
    expect(() => writeAnchoredJsonFile({ fs, path, crypto, notesDir: dir, scope, filename: 'big.json', value: { text: 'x'.repeat(200) }, limit: 50 }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_TOO_LARGE' }));
    expect(() => readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'item.json', limit: 2 }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_TOO_LARGE' }));

    // Symlink target fails closed.
    const reportsDir = path.join(dir, scope.id, '.keeper-reports');
    fs.symlinkSync(path.join(reportsDir, 'item.json'), path.join(reportsDir, 'link.json'));
    expect(() => readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'link.json' }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_PATH_UNSAFE' }));
    fs.unlinkSync(path.join(reportsDir, 'link.json'));

    // ENOSPC on writeSync leaves temp unlinked and existing artifact untouched.
    const enospcFs = { ...fs, writeSync: () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } };
    expect(() => writeAnchoredJsonFile({ fs: enospcFs, path, crypto, notesDir: dir, scope, filename: 'item.json', value: { ok: false } }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_DISK_FULL', status: 503 }));
    expect(readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'item.json' })).toEqual({ ok: true });
    expect(fs.readdirSync(reportsDir).filter(name => name.startsWith('.ai-tmp-'))).toEqual([]);

    // Directory fsync failure after rename maps to ARTIFACT_SAVE_UNCERTAIN while preserving published bytes.
    let fsyncCount = 0;
    const uncertainFs = {
      ...fs,
      fsyncSync: fd => {
        fsyncCount += 1;
        if (fsyncCount === 2) throw Object.assign(new Error('dir sync failed'), { code: 'EIO' });
        return fs.fsyncSync(fd);
      }
    };
    expect(() => writeAnchoredJsonFile({ fs: uncertainFs, path, crypto, notesDir: dir, scope, filename: 'after.json', value: { saved: 1 } }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_SAVE_UNCERTAIN', status: 503 }));
    expect(readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'after.json' })).toEqual({ saved: 1 });

    // unlinkAnchoredFileInCtx removes only verified private file and is safe on missing file.
    withScopeArtifactLock({ fs, path, notesDir: dir, scope, lockName: '.unlink.lock', work: ctx => {
      unlinkAnchoredFileInCtx({ fs, ctx, filename: 'after.json' });
      unlinkAnchoredFileInCtx({ fs, ctx, filename: 'after.json' });
    } });
    expect(readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'after.json' })).toBeNull();

    // Missing-segment symlink, non-ENOENT lstat/open/unlink errors, invalid JSON, concurrent destination conflict, generic write error.
    const symlinkScope = { id: 'sym-scope', kind: 'enclosure' };
    fs.symlinkSync(path.join(dir, scope.id), path.join(dir, symlinkScope.id));
    expect(() => readAnchoredJsonFile({ fs, path, notesDir: dir, scope: symlinkScope, filename: 'item.json' }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_PATH_UNSAFE' }));

    const lstatErrFs = { ...fs, lstatSync: () => { throw Object.assign(new Error('io'), { code: 'EIO' }); } };
    expect(() => readAnchoredJsonFile({ fs: lstatErrFs, path, notesDir: dir, scope: { id: 'missing-eio', kind: 'enclosure' }, filename: 'item.json' }))
      .toThrow(expect.objectContaining({ code: 'EIO' }));

    const openErrFs = { ...fs, openSync: (p, ...rest) => {
      if (String(p).endsWith('/item.json')) throw Object.assign(new Error('eacces'), { code: 'EACCES' });
      return fs.openSync(p, ...rest);
    } };
    expect(() => readAnchoredJsonFile({ fs: openErrFs, path, notesDir: dir, scope, filename: 'item.json' }))
      .toThrow(expect.objectContaining({ code: 'EACCES' }));

    fs.writeFileSync(path.join(reportsDir, 'bad.json'), '{bad', { mode: 0o600 });
    expect(() => readAnchoredJsonFile({ fs, path, notesDir: dir, scope, filename: 'bad.json' }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_CORRUPT' }));

    let seenItemLstat = 0;
    const conflictFs = { ...fs, lstatSync: (p, ...rest) => {
      const stat = fs.lstatSync(p, ...rest);
      if (String(p).endsWith('/item.json')) {
        seenItemLstat += 1;
        if (seenItemLstat === 2) return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + 999 });
      }
      return stat;
    } };
    expect(() => writeAnchoredJsonFile({ fs: conflictFs, path, crypto, notesDir: dir, scope, filename: 'item.json', value: { changed: true } }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_CONFLICT', status: 409 }));

    const writeErrFs = { ...fs, writeSync: () => { throw Object.assign(new Error('eio'), { code: 'EIO' }); } };
    expect(() => writeAnchoredJsonFile({ fs: writeErrFs, path, crypto, notesDir: dir, scope, filename: 'item.json', value: { changed: true } }))
      .toThrow(expect.objectContaining({ code: 'ARTIFACT_SAVE_FAILED', status: 503 }));

    const unlinkErrFs = { ...fs, unlinkSync: () => { throw Object.assign(new Error('eperm'), { code: 'EPERM' }); } };
    expect(() => withScopeArtifactLock({ fs, path, notesDir: dir, scope, lockName: '.u2.lock', work: ctx => {
      unlinkAnchoredFileInCtx({ fs: unlinkErrFs, ctx, filename: 'item.json' });
    } })).toThrow(expect.objectContaining({ code: 'EPERM' }));
  });

  test('consent store covers default clock, non-STATE read error, unsafe auth dir, and invalid consent_revision', () => {
    const defaultClockStore = createWeeklyConsentStore({ notesDir: dir, fs, path, crypto });
    expect(defaultClockStore.updateScopePolicy(enable).effective_enabled).toBe(true);

    const file = path.join(dir, 'auth', 'keeper-ai-weekly-consent.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    parsed.scopes[scope.id].consent_revision = -1;
    fs.writeFileSync(file, JSON.stringify(parsed), { mode: 0o600 });
    expect(() => store.readState()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));

    const readErrStore = createWeeklyConsentStore({
      notesDir: dir,
      fs: { ...fs, openSync: (p, ...rest) => {
        if (String(p).endsWith('keeper-ai-weekly-consent.json')) throw Object.assign(new Error('boom'), { code: 'EIO' });
        return fs.openSync(p, ...rest);
      } },
      path, crypto
    });
    expect(() => readErrStore.readState()).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));

    fs.chmodSync(path.join(dir, 'auth'), 0o755);
    expect(() => store.updateScopePolicy(enable)).toThrow(expect.objectContaining({ code: 'STATE_PATH_UNSAFE' }));
    fs.chmodSync(path.join(dir, 'auth'), 0o700);
  });
});

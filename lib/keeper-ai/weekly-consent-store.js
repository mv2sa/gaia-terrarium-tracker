'use strict';

const { withAnchoredDirs } = require('../resident-care-anchor');
const { tryLockReportDirectory } = require('../report-directory-lock');
const { createStateFile } = require('./state-file');
const { scopeSegments, readAnchoredJsonFile, writeAnchoredJsonFile, withScopeArtifactLock, unlinkAnchoredFileInCtx } = require('./artifact-io');

const CONSENT_FILE_NAME = 'keeper-ai-weekly-consent.json';
const SCOPE_BINDING_FILE = '.consent-binding.json';
const MAX_CONSENT_BYTES = 256 * 1024;
const KNOWN_PROVIDERS = new Set(['google', 'openai', 'azure_foundry', 'opencode_zen', 'openrouter']);
const fail = (code, status = 503) => Object.assign(new Error(code), { code, status });
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nullableString = v => v === null || typeof v === 'string';
const validConnection = v => object(v) && Object.keys(v).length === 2 &&
  typeof v.resource === 'string' && !!v.resource.trim() && typeof v.deployment === 'string' && !!v.deployment.trim();
const connectionShape = v => v === null || validConnection(v);
const sameConnection = (provider, a, b) => provider === 'azure_foundry'
  ? validConnection(a) && validConnection(b) && a.resource === b.resource && a.deployment === b.deployment
  : a === null && b === null;
const sameRecipient = (record, provider, connection) => Boolean(provider && record.consented_provider === provider &&
  sameConnection(provider, record.consented_connection, connection));

const RECORD_KEYS = ['scope_kind', 'scope_token', 'enabled', 'reconfirm_required', 'consented_provider',
  'consented_connection', 'consent_revision', 'granted_at', 'granted_by', 'include_notes',
  'notes_reconfirm_required', 'notes_consented_provider', 'notes_consented_connection',
  'notes_consented_at', 'notes_granted_by', 'updated_at'];

function validateState(state) {
  if (!object(state) || Object.keys(state).length !== 2 || state.version !== 1 || !object(state.scopes)) throw fail('STATE_CORRUPT');
  for (const [id, r] of Object.entries(state.scopes)) {
    try { scopeSegments({ id, kind: r?.scope_kind }); } catch (_) { throw fail('STATE_CORRUPT'); }
    if (!object(r) || Object.keys(r).length !== RECORD_KEYS.length || !RECORD_KEYS.every(k => Object.hasOwn(r, k)) ||
        !['scope_token', 'consented_provider', 'granted_at', 'granted_by', 'notes_consented_provider',
          'notes_consented_at', 'notes_granted_by', 'updated_at'].every(k => nullableString(r[k])) ||
        !['enabled', 'reconfirm_required', 'include_notes', 'notes_reconfirm_required'].every(k => typeof r[k] === 'boolean') ||
        !connectionShape(r.consented_connection) || !connectionShape(r.notes_consented_connection) ||
        !Number.isSafeInteger(r.consent_revision) || r.consent_revision < 0) throw fail('STATE_CORRUPT');
  }
  return state;
}

function emptyRecord(scope) {
  return { scope_kind: scope.kind, scope_token: null, enabled: false, reconfirm_required: false,
    consented_provider: null, consented_connection: null, consent_revision: 0, granted_at: null, granted_by: null,
    include_notes: false, notes_reconfirm_required: false, notes_consented_provider: null,
    notes_consented_connection: null, notes_consented_at: null, notes_granted_by: null, updated_at: null };
}

function createWeeklyConsentStore({ notesDir, fs, path, crypto, clock = () => Date.now(), lockFd = tryLockReportDirectory }) {
  const file = createStateFile({ fs, path, crypto, notesDir, filename: CONSENT_FILE_NAME, limit: MAX_CONSENT_BYTES });
  function readState() {
    let text;
    try { text = file.read(); } catch (error) {
      if (error.code?.startsWith('STATE_')) throw error;
      throw fail('STATE_CORRUPT');
    }
    if (text === null) return { version: 1, scopes: {} };
    try { return validateState(JSON.parse(text)); } catch (_) { throw fail('STATE_CORRUPT'); }
  }
  // Kernel-managed flock on auth/ dirFd: released automatically on process crash/exit with zero disk allocation.
  function locked(work) {
    return withAnchoredDirs(fs, path, notesDir, ['auth'], true, ctx => {
      const stat = fs.fstatSync(ctx.dirFd);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) throw fail('STATE_PATH_UNSAFE');
      let acquired;
      try { acquired = lockFd(ctx.dirFd); }
      catch (_) { throw fail('STATE_MUTATION_CONFLICT'); }
      if (!acquired) throw fail('STATE_MUTATION_CONFLICT');
      ctx.recheck();
      const result = work();
      ctx.recheck();
      return result;
    }, 'KEEPER_AI');
  }
  function binding(scope) {
    const value = readAnchoredJsonFile({ fs, path, notesDir, scope, filename: SCOPE_BINDING_FILE });
    if (!object(value) || Object.keys(value).length !== 4 || value.version !== 1 ||
        value.scope_id !== scope.id || value.scope_kind !== scope.kind || typeof value.token !== 'string' || !value.token) return null;
    return value.token;
  }
  function bindForEnrichment(scope, previous, grantNotes) {
    return withScopeArtifactLock({ fs, path, notesDir, scope, lockFd, work: ctx => {
      const existing = binding(scope);
      if (existing && existing === previous.scope_token && previous.scope_kind === scope.kind) return previous;

      // A replacement scope inherits only the revision fence. Publish its new
      // binding and empty notes grant together in the locked consent write.
      if (previous.enabled && grantNotes) throw fail('CONSENT_STALE', 409);
      const token = existing || crypto.randomUUID();
      if (!existing) {
        writeAnchoredJsonFile({ fs, path, crypto, notesDir, scope, filename: SCOPE_BINDING_FILE,
          value: { version: 1, scope_id: scope.id, scope_kind: scope.kind, token }, ctx });
      }
      return { ...emptyRecord(scope), scope_token: token, consent_revision: previous.consent_revision };
    } });
  }
  function evaluateScope({ scope, activeProvider, activeConnection = null, state = null }) {
    scopeSegments(scope);
    const scopes = (state ? validateState(state) : readState()).scopes;
    const r = Object.hasOwn(scopes, scope.id) ? scopes[scope.id] : null;
    if (!r) return { enabled: false, effective_enabled: false, needs_reconfirm: false, include_notes: false,
      effective_include_notes: false, notes_needs_reconfirm: false, consented_provider: null,
      consented_connection: null, consent_revision: 0, granted_at: null, notes_consented_at: null,
      updated_at: null, binding_valid: true, scope_kind_matches: true };
    const kind = r.scope_kind === scope.kind;
    const bound = !r.enabled || Boolean(r.scope_token && binding(scope) === r.scope_token);
    const matches = sameRecipient(r, activeProvider, activeConnection);
    const reconfirm = Boolean(r.enabled && (r.reconfirm_required || !matches || !bound || !kind));
    const effective = Boolean(r.enabled && !reconfirm && matches && bound && kind);
    const notesMatch = Boolean(activeProvider && r.notes_consented_provider === activeProvider &&
      sameConnection(activeProvider, r.notes_consented_connection, activeConnection));
    const notesReconfirm = Boolean(r.include_notes && (r.notes_reconfirm_required || reconfirm || !notesMatch));
    return { enabled: r.enabled, effective_enabled: effective, needs_reconfirm: reconfirm,
      include_notes: r.include_notes, effective_include_notes: Boolean(effective && r.include_notes && !notesReconfirm && notesMatch),
      notes_needs_reconfirm: notesReconfirm, consented_provider: r.consented_provider,
      consented_connection: r.consented_connection, consent_revision: r.consent_revision, granted_at: r.granted_at,
      notes_consented_at: r.notes_consented_at, updated_at: r.updated_at, binding_valid: bound, scope_kind_matches: kind };
  }
  function updateScopePolicy({ scope, activeProvider, activeConnection = null, providerConfigEpoch, actorId, enabled, include_notes,
    confirm_enrichment = false, confirm_notes = false, expected_provider, expected_connection, expected_consent_revision,
    expected_scope_kind, expected_provider_config_epoch }) {
    scopeSegments(scope);
    if ((enabled === undefined && include_notes === undefined) ||
        (enabled !== undefined && typeof enabled !== 'boolean') ||
        (include_notes !== undefined && typeof include_notes !== 'boolean')) throw fail('CONSENT_INVALID', 400);
    const normalizedActor = typeof actorId === 'string' && actorId.trim() ? actorId.trim() : null;
    if (enabled === true && !confirm_enrichment) throw fail('CONSENT_REQUIRED', 400);
    if (include_notes === true && !confirm_notes) throw fail('NOTES_CONSENT_REQUIRED', 400);
    const enabling = enabled === true || include_notes === true;
    if (enabling) {
      if (!KNOWN_PROVIDERS.has(activeProvider) || (activeProvider === 'azure_foundry' && !validConnection(activeConnection))) {
        throw fail('KEEPER_AI_UNCONFIGURED', 400);
      }
      if (typeof expected_provider !== 'string' || !KNOWN_PROVIDERS.has(expected_provider)) throw fail('CONSENT_INVALID', 400);
      if (!Number.isSafeInteger(expected_consent_revision) || expected_consent_revision < 0) throw fail('CONSENT_INVALID', 400);
      if (!['enclosure', 'reference'].includes(expected_scope_kind)) throw fail('CONSENT_INVALID', 400);
      if (expected_scope_kind !== scope.kind) throw fail('CONSENT_STALE', 409);
      if (expected_provider !== activeProvider) throw fail('CONSENT_STALE', 409);
      if (providerConfigEpoch !== undefined) {
        if (!Number.isSafeInteger(expected_provider_config_epoch) || expected_provider_config_epoch < 0) throw fail('CONSENT_INVALID', 400);
        if (expected_provider_config_epoch !== providerConfigEpoch) throw fail('CONSENT_STALE', 409);
      }
      if (activeProvider === 'azure_foundry') {
        if (!validConnection(expected_connection)) throw fail('CONSENT_INVALID', 400);
        if (!sameConnection('azure_foundry', expected_connection, activeConnection)) throw fail('CONSENT_STALE', 409);
      } else if (expected_connection !== undefined && expected_connection !== null) {
        throw fail('CONSENT_STALE', 409);
      }
    }
    return locked(() => {
      const state = readState();
      let r = Object.hasOwn(state.scopes, scope.id) ? state.scopes[scope.id] : emptyRecord(scope);
      if ((expected_scope_kind !== undefined && expected_scope_kind !== scope.kind) ||
          (expected_consent_revision !== undefined && r.consent_revision !== expected_consent_revision)) {
        throw fail('CONSENT_STALE', 409);
      }
      const now = new Date(clock()).toISOString();
      if (enabled === false) {
        r.enabled = false; r.reconfirm_required = false; r.include_notes = false; r.notes_reconfirm_required = false;
        r.consent_revision++;
      }
      if (enabled === true) {
        if (r.enabled && include_notes === true && (r.reconfirm_required || !sameRecipient(r, activeProvider, activeConnection))) {
          throw fail('CONSENT_STALE', 409);
        }
        r = bindForEnrichment(scope, r, include_notes === true);
        const connection = activeProvider === 'azure_foundry' ? { resource: activeConnection.resource, deployment: activeConnection.deployment } : null;
        if (r.include_notes && (r.notes_consented_provider !== activeProvider ||
            !sameConnection(activeProvider, r.notes_consented_connection, connection))) r.notes_reconfirm_required = true;
        r.enabled = true; r.reconfirm_required = false;
        r.consented_provider = activeProvider; r.consented_connection = connection; r.granted_at = now; r.granted_by = normalizedActor;
        r.consent_revision++;
      }
      if (include_notes === true) {
        Object.defineProperty(state.scopes, scope.id, { value: r, writable: true, enumerable: true, configurable: true });
        if (!evaluateScope({ scope, activeProvider, activeConnection, state }).effective_enabled) throw fail('WEEKLY_AI_OPT_IN_REQUIRED', 400);
        r.include_notes = true; r.notes_reconfirm_required = false; r.notes_consented_provider = activeProvider;
        r.notes_consented_connection = activeProvider === 'azure_foundry'
          ? { resource: activeConnection.resource, deployment: activeConnection.deployment } : null;
        r.notes_consented_at = now; r.notes_granted_by = normalizedActor; r.consent_revision++;
      } else if (include_notes === false && enabled !== false) {
        r.include_notes = false; r.notes_reconfirm_required = false; r.consent_revision++;
      }
      r.updated_at = now;
      Object.defineProperty(state.scopes, scope.id, { value: r, writable: true, enumerable: true, configurable: true });
      validateState(state); file.write(JSON.stringify(state));
      return evaluateScope({ scope, activeProvider, activeConnection, state });
    });
  }
  // A timed-out write might still be in transit. Close only its original
  // revision under the same lock, without changing any grant or sending data.
  function settlePendingChange(scope, kind, revision) {
    scopeSegments(scope);
    if (!Number.isSafeInteger(revision) || revision < 0) throw fail('CONSENT_INVALID', 400);
    if (kind !== scope.kind) throw fail('CONSENT_STALE', 409);
    return locked(() => {
      const state = readState();
      const record = Object.hasOwn(state.scopes, scope.id) ? state.scopes[scope.id] : emptyRecord(scope);
      if (record.consent_revision < revision) throw fail('CONSENT_STALE', 409);
      if (record.consent_revision !== revision) return;
      record.consent_revision++;
      Object.defineProperty(state.scopes, scope.id, { value: record, enumerable: true });
      validateState(state);
      file.write(JSON.stringify(state));
    });
  }
  function markProviderChanged(nextProvider, nextConnection = null) {
    if (!fs.existsSync(path.join(notesDir, 'auth'))) return;
    return locked(() => {
      const state = readState();
      let changed = false;
      const now = new Date(clock()).toISOString();
      for (const r of Object.values(state.scopes)) {
        if (r.enabled && !sameRecipient(r, nextProvider, nextConnection)) {
          r.reconfirm_required = true;
          if (r.include_notes) r.notes_reconfirm_required = true;
          r.consent_revision += 1;
          r.updated_at = now;
          changed = true;
        }
      }
      if (changed) file.write(JSON.stringify(state));
    });
  }
  function removeScopeBinding(scopeId, scopeKind) {
    const scope = { id: scopeId, kind: scopeKind === 'reference' ? 'reference' : 'enclosure' };
    const existing = readAnchoredJsonFile({ fs, path, notesDir, scope, filename: SCOPE_BINDING_FILE });
    if (!existing) return;
    withScopeArtifactLock({ fs, path, notesDir, scope, lockFd, work: ctx => {
      unlinkAnchoredFileInCtx({ fs, ctx, filename: SCOPE_BINDING_FILE });
      fs.fsyncSync(ctx.dirFd);
    } });
  }
  function revokeScope(scopeId, info = {}) {
    const scopeKind = info?.kind === 'reference' ? 'reference' : 'enclosure';
    const hasAuthDir = fs.existsSync(path.join(notesDir, 'auth'));
    if (!hasAuthDir) {
      removeScopeBinding(scopeId, scopeKind);
      return;
    }
    return locked(() => {
      const state = readState();
      const existing = Object.hasOwn(state.scopes, scopeId) ? state.scopes[scopeId] : null;
      removeScopeBinding(scopeId, existing ? existing.scope_kind : scopeKind);
      // Preserve a monotonic revoked tombstone so deleting and recreating the same scope ID
      // (even a never-opted-in scope at revision 0) permanently invalidates any stale dialog.
      const nextRev = (existing ? existing.consent_revision : 0) + 1;
      const revoked = emptyRecord({ id: scopeId, kind: existing ? existing.scope_kind : scopeKind });
      revoked.consent_revision = nextRev;
      revoked.updated_at = new Date(clock()).toISOString();
      Object.defineProperty(state.scopes, scopeId, { value: revoked, writable: true, enumerable: true, configurable: true });
      validateState(state);
      file.write(JSON.stringify(state));
    });
  }
  return { readState, evaluateScope, updateScopePolicy, settlePendingChange, markProviderChanged, revokeScope };
}

module.exports = { createWeeklyConsentStore };

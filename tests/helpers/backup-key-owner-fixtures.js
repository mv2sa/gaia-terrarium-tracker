'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const NativeDatabase = require('better-sqlite3');
const { parseBackupKeyOwnerConfig } = require('../../lib/backup-key-owner-config');
const { createBackupKeysService } = require('../../lib/services/backup-keys');

const SCRATCH_PARENT = '/tmp/opencode';

function uuid(number) {
  return `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
}

function assertPrivateScratchParent() {
  const stat = fs.lstatSync(SCRATCH_PARENT);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== 0o700) throw new Error('C07_OWNER_SCRATCH_NOT_PRIVATE');
}

function mkdirPrivate(directory) { fs.mkdirSync(directory, { mode: 0o700 }); }

function makeBackupKeyOwnerFixture(options = {}) {
  assertPrivateScratchParent();
  const root = fs.mkdtempSync(path.join(SCRATCH_PARENT, 'backup-key-owner-'));
  const notesDir = path.join(root, 'notes');
  const authDir = path.join(notesDir, 'auth');
  const sourceRoot = path.join(root, 'source');
  const stagingRoot = path.join(root, 'staging');
  const optionalSourceRoot = path.join(root, 'optional-source');
  const deliveryParent = path.join(root, 'delivery-parent');
  const deliveryRoot = path.join(deliveryParent, 'recovery');
  mkdirPrivate(notesDir);
  mkdirPrivate(authDir);
  mkdirPrivate(sourceRoot);
  mkdirPrivate(stagingRoot);
  mkdirPrivate(deliveryParent);
  const modelId = options.modelId || uuid(8000);
  const env = options.enabled === false ? {} : {
    BACKUP_KEY_MANAGEMENT_ENABLED: '1',
    BACKUP_KEY_MODEL_ID: modelId,
    BACKUP_KEY_RECOVERY_DELIVERY_DIR: deliveryRoot,
    ...(options.env || {})
  };
  const dataRoots = options.dataRoots || [notesDir, sourceRoot, stagingRoot,
    ...(options.includeMissingDataRoot ? [optionalSourceRoot] : [])];
  const config = parseBackupKeyOwnerConfig({ env, notesDir, dataRoots });
  const cryptoImpl = options.crypto || crypto;
  const currentActor = { userId: uuid(8001), sessionId: uuid(8002), authorityRevision: 7 };
  const state = { actor: Object.freeze({ ...currentActor }), live: true, now: 1_800_000_000_000,
    verifyCalls: 0, rejectPassword: false, failNextLeaseAccounting: false, verifyHook: null,
    nativeOverride: null, liveCheckHook: null };
  const fsImpl = options.fsFactory ? options.fsFactory({ fs, root, notesDir, authDir, deliveryRoot, state })
    : (options.fs || fs);
  const Database = options.DatabaseFactory ? options.DatabaseFactory(NativeDatabase, state) : NativeDatabase;
  function serviceDependencies() { return { config, fs: fsImpl, Database, crypto: cryptoImpl,
    now: () => state.now,
    getOwner(req) {
      if (!state.live || req?.authDenied === true) return null;
      return state.actor;
    },
    isOwnerLive(actor) {
      if (state.liveCheckHook) return state.liveCheckHook(actor);
      return Boolean(state.live && actor && actor.userId === state.actor.userId &&
        actor.sessionId === state.actor.sessionId && actor.authorityRevision === state.actor.authorityRevision);
    },
    verifyPassword({ password, sessionId }) {
      state.verifyCalls++;
      const verifiedActor = state.actor;
      state.verifyHook?.();
      if (state.rejectPassword || password !== 'fixture-owner-password' || sessionId !== verifiedActor.sessionId) return null;
      if (state.nativeOverride !== null) return state.nativeOverride;
      return Object.freeze({ user: Object.freeze({ id: verifiedActor.userId, role: 'owner' }),
        session: Object.freeze({ id: verifiedActor.sessionId, userId: verifiedActor.userId }),
        authorityRevision: verifiedActor.authorityRevision });
    }
  }; }
  function createService() { return createBackupKeysService(serviceDependencies()); }
  const service = createService();
  let closed = false;
  return {
    service, config, root, notesDir, authDir, sourceRoot, stagingRoot, optionalSourceRoot, deliveryParent, deliveryRoot,
    state, createService, serviceDependencies,
    request(overrides = {}) { return { ip: '192.0.2.10', body: undefined, params: {}, ...overrides }; },
    artifactPath(exportId) { return path.join(deliveryRoot, `${exportId}.recovery.key`); },
    setActor(values) { state.actor = Object.freeze({ ...state.actor, ...values }); },
    async close() {
      if (!closed) {
        closed = true;
        try { service.close(); } catch (_) { /* generated scratch is still owned by this test */ }
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

module.exports = { makeBackupKeyOwnerFixture, uuid };

'use strict';

const { withFileMutationLock } = require('./fs-mutation-lock');
const { TERRARIUM_ID } = require('./resident-profile-schema');
const { measurementError } = require('./resident-measurement-core');

const DEFAULT_SUBJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

function matchesBinding(candidate, binding) {
  if (!candidate || typeof candidate !== 'object') return false;
  return candidate.terrariumId === binding.terrariumId &&
    candidate.notesDir === binding.notesDir &&
    candidate.baselineJsonFile === binding.baselineJsonFile &&
    (candidate.demo === true) === binding.demo &&
    (candidate.workspaceRoot ?? null) === binding.workspaceRoot &&
    (candidate.workspaceGeneration ?? null) === binding.workspaceGeneration;
}

function createResidentCareScopeFence({
  fs,
  lock = withFileMutationLock,
  resolveScope,
  authorize,
  restoreBlocked,
  assertRepairClearLocked,
  loadAuthority,
  withDemoFence,
  prefix = 'CARE',
  subjectIdPattern = DEFAULT_SUBJECT_ID_PATTERN
}) {
  return async function scoped(input, task) {
    const { terrarium, resident_id: residentId } = input?.query || {};
    if (!TERRARIUM_ID.test(terrarium) || !subjectIdPattern.test(residentId) ||
        typeof terrarium !== 'string' || typeof residentId !== 'string') {
      throw measurementError(prefix, 'SCOPE_REQUIRED', 400);
    }
    const p = resolveScope(input.request, terrarium);
    const initialBinding = Object.freeze({
      terrariumId: p.terrariumId,
      notesDir: p.notesDir,
      baselineJsonFile: p.baselineJsonFile,
      demo: p.demo === true,
      workspaceRoot: p.workspaceRoot ?? null,
      workspaceGeneration: p.workspaceGeneration ?? null
    });

    const work = () => lock(`${initialBinding.baselineJsonFile}.mutation-lock`, async () => {
      authorize(input.request, p);
      const pre = resolveScope(input.request, terrarium);
      if (!matchesBinding(pre, initialBinding) || !matchesBinding(p, initialBinding)) {
        throw measurementError(prefix, 'SCOPE_CHANGED', 409);
      }
      if (!initialBinding.demo && restoreBlocked()) throw measurementError(prefix, 'RESTORE_BLOCKED', 503);
      await assertRepairClearLocked(p);

      const post = resolveScope(input.request, terrarium);
      if (!matchesBinding(post, initialBinding) || !matchesBinding(p, initialBinding)) {
        throw measurementError(prefix, 'SCOPE_CHANGED', 409);
      }

      const actor = authorize(input.request, post);
      if (!initialBinding.demo && restoreBlocked()) throw measurementError(prefix, 'RESTORE_BLOCKED', 503);

      const authority = loadAuthority(post);
      if (!authority || !Array.isArray(authority.residents)) {
        throw measurementError(prefix, 'UNAVAILABLE', 503);
      }
      const resident = authority.residents.find(row => row.id === residentId);
      if (!resident) throw measurementError(prefix, 'RESIDENT_NOT_FOUND', 404);

      return task({ p: post, resident, residentId, authority, actor });
    }, { fsImpl: fs, busyError: () => measurementError(prefix, 'LOCK_BUSY', 409) });

    return initialBinding.demo ? withDemoFence(p, work) : work();
  };
}

module.exports = { createResidentCareScopeFence, matchesBinding };

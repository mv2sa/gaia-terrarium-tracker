'use strict';

const fs = require('fs');
const path = require('path');
const { sha256Hex } = require('./archive-helper');
const { writeFileAtomicDurable, fsyncDirectory } = require('./atomic-write');

const SIDE_FILES = Object.freeze({
  registry_preimage: 'registry.preimage', baseline_preimage: 'baseline.preimage', markdown_preimage: 'markdown.preimage',
  marker_preimage: 'marker.preimage', profile_preimage: 'profile.preimage', baseline_output: 'baseline.output',
  markdown_output: 'markdown.output', profile_output: 'profile.output'
});

function createProtectedRestoreApplyService(deps) {
  const { profileService, registryFile, notesDir, persistJob,
    acquireRestoreLock, releaseRestoreLock, readRestoreLock, lockPath, restoreLockState, now = Date.now } = deps;
  const fail = (code, message, status = 409) => { throw Object.assign(new Error(message), { code, status }); };
  const durable = job => persistJob(job);
  const digest = bytes => sha256Hex(bytes);
  const canonicalMetadata = files => JSON.stringify(Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))));
  const hashPlan = plan => { const { plan_hash: ignored, ...content } = plan; return digest(Buffer.from(JSON.stringify(content))); };

  function sidecarDir(stagingDir, job) { return path.join(stagingDir, `restore-protected-${job.id}.d`); }
  function writePrivate(file, bytes) { writeFileAtomicDurable(fs, file, bytes, { mode: 0o600 }); }
  function createSidecar(stagingDir, job, artifacts) {
    const dir = sidecarDir(stagingDir, job);
    fs.mkdirSync(dir, { mode: 0o700 }); fs.chmodSync(dir, 0o700);
    const files = {};
    try {
      for (const [key, filename] of Object.entries(SIDE_FILES)) {
        const bytes = artifacts[key];
        if (bytes == null) { files[filename] = { exists: false, size: 0, sha256: null }; continue; }
        writePrivate(path.join(dir, filename), bytes);
        files[filename] = { exists: true, size: bytes.length, sha256: digest(bytes) };
      }
      /* istanbul ignore next -- protected preview always supplies an explicit media array, including when empty. */
      for (const media of artifacts.media || []) {
        for (const [kind, bytes] of [['source', media.source], ['preimage', media.preimage]]) {
          const filename = `media-${media.slot}.${kind}`;
          if (bytes == null) files[filename] = { exists: false, size: 0, sha256: null };
          else { writePrivate(path.join(dir, filename), bytes); files[filename] = { exists: true, size: bytes.length, sha256: digest(bytes) }; }
        }
      }
      fsyncDirectory(fs, dir);
      fsyncDirectory(fs, stagingDir);
      job.protectedSidecar = { name: path.basename(dir), files };
      job.protectedPlan.sidecar_manifest_sha256 = digest(Buffer.from(canonicalMetadata(files)));
      job.protectedPlan.plan_hash = hashPlan(job.protectedPlan);
      delete job.protectedPendingArtifacts;
      durable(job);
      return dir;
    } catch (error) {
      try { fs.rmSync(dir, { recursive: true }); fsyncDirectory(fs, stagingDir); } catch (_) {}
      delete job.protectedSidecar;
      throw error;
    }
  }

  function verifySidecar(stagingDir, job) {
    const dir = sidecarDir(stagingDir, job);
    /* istanbul ignore next -- preflight requires the preview-created protectedSidecar object before verification. */
    for (const [filename, metadata] of Object.entries(job.protectedSidecar?.files || {})) {
      const file = path.join(dir, filename);
      if (!metadata.exists) { if (fs.existsSync(file)) fail('RESTORE_PROTECTED_SIDECAR_MISMATCH', 'Unexpected sidecar file.'); continue; }
      const stat = fs.lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink()) fail('RESTORE_PROTECTED_SIDECAR_MISMATCH', 'Unsafe sidecar file.');
      const bytes = fs.readFileSync(file); if (bytes.length !== metadata.size || digest(bytes) !== metadata.sha256) fail('RESTORE_PROTECTED_SIDECAR_MISMATCH', 'Sidecar bytes changed.');
    }
    const expected = new Set(Object.values(SIDE_FILES));
    /* istanbul ignore next -- strict protected plans always contain output.media, including when empty. */
    for (const media of job.protectedPlan.output?.media || []) {
      expected.add(`media-${media.slot}.source`); expected.add(`media-${media.slot}.preimage`);
    }
    /* istanbul ignore next -- preflight requires the preview-created protectedSidecar object before closure verification. */
    const actual = Object.keys(job.protectedSidecar?.files || {});
    if (actual.length !== expected.size || actual.some(name => !expected.has(name))) fail('RESTORE_PROTECTED_SIDECAR_MISMATCH', 'Protected sidecar closure changed.');
    /* istanbul ignore if -- every metadata mutation is already rejected by per-file hash/size/closure checks above; this binds canonical ordering defensively. */
    if (digest(Buffer.from(canonicalMetadata(job.protectedSidecar.files))) !== job.protectedPlan.sidecar_manifest_sha256) {
      fail('RESTORE_PROTECTED_SIDECAR_MISMATCH', 'Protected sidecar metadata changed.');
    }
    const bindings = [
      [SIDE_FILES.registry_preimage, job.protectedPlan.target.registry_sha256],
      [SIDE_FILES.baseline_preimage, job.protectedPlan.target.baseline_sha256],
      [SIDE_FILES.markdown_preimage, job.protectedPlan.target.markdown_sha256],
      [SIDE_FILES.marker_preimage, job.protectedPlan.target.marker_sha256],
      [SIDE_FILES.profile_preimage, job.protectedPlan.target.profile_sha256],
      [SIDE_FILES.baseline_output, job.protectedPlan.output.baseline_sha256],
      [SIDE_FILES.markdown_output, job.protectedPlan.output.markdown_sha256],
      [SIDE_FILES.profile_output, job.protectedPlan.source.persisted_profile_sha256]
    ];
    for (const [filename, hash] of bindings) if ((job.protectedSidecar.files[filename]?.sha256 ?? null) !== (hash ?? null)) {
      fail('RESTORE_PROTECTED_SIDECAR_MISMATCH', 'Protected sidecar is not bound to its plan.');
    }
    for (const media of job.protectedPlan.output.media) {
      const target = job.protectedPlan.target.media.find(item => item.slot === media.slot);
      /* istanbul ignore if -- source and preimage files were individually hash-verified above; this additionally binds their semantic slot assignment. */
      if (job.protectedSidecar.files[`media-${media.slot}.source`]?.sha256 !== media.sha256 ||
          (job.protectedSidecar.files[`media-${media.slot}.preimage`]?.sha256 ?? null) !== (target?.sha256 ?? null)) {
        fail('RESTORE_PROTECTED_SIDECAR_MISMATCH', 'Protected media sidecar is not bound to its plan.');
      }
    }
    return dir;
  }

  function bytesAt(dir, job, filename) {
    return job.protectedSidecar.files[filename]?.exists ? fs.readFileSync(path.join(dir, filename)) : null;
  }
  const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
  function openParent(root, file, create) {
    const relative = path.relative(root, file);
    /* istanbul ignore if -- every caller derives a target from the exact validated terrarium root and fixed filenames; retained as path containment defense. */
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail('PROTECTED_TARGET_PATH_UNSAFE', 'Protected target escaped its root.');
    let descriptor = fs.openSync(root, directoryFlags);
    try {
      for (const segment of path.dirname(relative).split(path.sep).filter(part => part && part !== '.')) {
        const child = `/proc/self/fd/${descriptor}/${segment}`;
        if (create) {
          try { fs.mkdirSync(child, { mode: 0o700 }); fs.fsyncSync(descriptor); }
          catch (error) { /* istanbul ignore if -- mkdir under an open product-owned parent can only race an EEXIST creator in supported deployment. */ if (error.code !== 'EEXIST') throw error; }
        }
        const next = fs.openSync(child, directoryFlags); fs.closeSync(descriptor); descriptor = next;
      }
      return { descriptor, basename: path.basename(relative) };
    } catch (error) { try { fs.closeSync(descriptor); } catch (_) {} /* istanbul ignore if -- O_DIRECTORY/O_NOFOLLOW reject these before a descriptor is adopted. */ if (['ELOOP', 'ENOTDIR'].includes(error.code)) fail('PROTECTED_TARGET_PATH_UNSAFE', 'Protected target directory is unsafe.'); throw error; }
  }
  function anchoredSnapshot(root, file) {
    let parent;
    try {
      parent = openParent(root, file, false); const descriptor = fs.openSync(`/proc/self/fd/${parent.descriptor}/${parent.basename}`, readFlags);
      try { const stat = fs.fstatSync(descriptor); /* istanbul ignore if -- product files are opened O_NOFOLLOW from an anchored directory; non-files fail open first. */ if (!stat.isFile()) fail('PROTECTED_TARGET_PATH_UNSAFE', 'Protected target is not a regular file.');
        const bytes = fs.readFileSync(descriptor); return { exists: true, bytes, sha256: digest(bytes) }; }
      finally { fs.closeSync(descriptor); }
    } catch (error) { if (error.code === 'ENOENT') return { exists: false, bytes: null, sha256: null };
      /* istanbul ignore next -- anchored O_DIRECTORY/O_NOFOLLOW traversal turns this kernel-specific substitution into a typed path failure; direct symlink tests cover the boundary. */
      if (['ELOOP', 'ENOTDIR'].includes(error.code)) fail('PROTECTED_TARGET_PATH_UNSAFE', 'Protected target is unsafe.');
      throw error; }
    finally { if (parent) try { fs.closeSync(parent.descriptor); } catch (_) {} }
  }
  function anchoredWrite(root, file, bytes) {
    const parent = openParent(root, file, true); const target = `/proc/self/fd/${parent.descriptor}/${parent.basename}`;
    try { writePrivate(target, bytes); fs.fsyncSync(parent.descriptor); }
    finally { fs.closeSync(parent.descriptor); }
  }
  function anchoredRestore(root, file, bytes) {
    if (bytes != null) return anchoredWrite(root, file, bytes);
    const parent = openParent(root, file, false);
    try { try { fs.unlinkSync(`/proc/self/fd/${parent.descriptor}/${parent.basename}`); fs.fsyncSync(parent.descriptor); }
      catch (error) { /* istanbul ignore if -- deletion is attempted only for an exact anchored product file; ENOENT is the idempotent case. */ if (error.code !== 'ENOENT') throw error; } }
    finally { fs.closeSync(parent.descriptor); }
  }
  function snapshot(file) { return anchoredSnapshot(notesDir, file); }
  function checkpoint(job, phase) { job.protectedCheckpoint = { phase, at: now() }; durable(job); if (deps.fault) deps.fault(phase, job); }
  function mediaFile(tPaths, residentId, slot) { return path.join(tPaths.notesDir, 'residents', residentId, `${slot}.jpg`); }
  function publishFile(file, bytes) { anchoredWrite(notesDir, file, bytes); }
  function restoreFile(file, bytes) { anchoredRestore(notesDir, file, bytes); }

  async function withLocks(job, callback) {
    if (!job.protectedOperationToken) fail('RESTORE_PROTECTED_OPERATION_FENCE_REQUIRED', 'Protected operation ownership is missing.');
    const lock = acquireRestoreLock(lockPath, job.id, job.protectedOperationToken);
    /* istanbul ignore if -- acquireRestoreLock either returns this exact token or throws RestoreLockedError. */
    if (lock.operationToken !== job.protectedOperationToken) fail('RESTORE_PROTECTED_OPERATION_FENCE_REQUIRED', 'Protected operation ownership changed.');
    job.protectedLockToken = lock.token; restoreLockState.activeJobId = job.id;
    return profileService.withRestoreTarget({ terrariumId: job.protectedPlan.subject.terrarium_id, residentId: job.protectedPlan.subject.resident_id }, callback);
  }
  function release(job) { releaseRestoreLock(lockPath, job.id, job.protectedLockToken); delete job.protectedLockToken; delete job.protectedOperationToken;
    /* istanbul ignore else -- withLocks records this exact job id before any protected publication or rollback. */
    if (restoreLockState.activeJobId === job.id) restoreLockState.activeJobId = null; }

  function stagePreview({ job, stagingDir, artifacts }) {
    if (job.protectedSidecar) return verifySidecar(stagingDir, job);
    if (!artifacts) fail('RESTORE_PROTECTED_ARTIFACTS_REQUIRED', 'Protected restore artifacts are unavailable.');
    return createSidecar(stagingDir, job, artifacts);
  }

  function preflight({ job, stagingDir }) {
    if (!job?.protectedPlan || !/^[a-f0-9]{64}$/.test(job.protectedPlan.plan_hash || '')) {
      fail('PROTECTED_PLAN_MISMATCH', 'Protected restore plan is invalid.');
    }
    if (hashPlan(job.protectedPlan) !== job.protectedPlan.plan_hash) fail('PROTECTED_PLAN_MISMATCH', 'Protected restore plan changed.');
    return verifySidecar(stagingDir, job);
  }

  function stepIndex(plan, phase) {
    const slots = plan.output.media.map(item => item.slot).sort();
    if (!phase) return -1;
    if (phase.startsWith('media:')) return slots.indexOf(phase.slice('media:'.length).replace(':started', ''));
    const fixed = { 'profile:started': slots.length, profile: slots.length,
      'baseline:marker': slots.length + 1, 'baseline:json': slots.length + 1,
      'baseline:markdown': slots.length + 1, baseline: slots.length + 1, publication: slots.length + 2 };
    return fixed[phase] ?? -1;
  }

  async function apply({ job, stagingDir, uploadPath, mode }) {
    if (!job?.protectedPlan || !job.previewedAt) fail('PROTECTED_RESTORE_PLAN_REQUIRED', 'Protected restore requires preview.');
    if (mode !== 'additive') fail('UNSUPPORTED_RESTORE_MODE', 'Protected restore uses additive mode.', 400);
    if (job.mode && job.mode !== mode) fail('RESTORE_JOB_MODE_MISMATCH', 'Protected restore mode cannot change.');
    job.mode = mode;
    /* istanbul ignore if -- every protected job persists its sidecar atomically during mandatory preview before apply becomes reachable. */
    if (!job.protectedSidecar) {
      if (!job.protectedPendingArtifacts) fail('RESTORE_PROTECTED_ARTIFACTS_REQUIRED', 'Protected restore artifacts are unavailable.');
      stagePreview({ job, stagingDir, artifacts: job.protectedPendingArtifacts });
    }
    const dir = preflight({ job, stagingDir });
    return withLocks(job, async context => {
      const plan = job.protectedPlan, tPaths = context.tPaths;
      if (anchoredSnapshot(path.dirname(registryFile), registryFile).sha256 !== plan.target.registry_sha256) fail('PROTECTED_RESTORE_CAS_CONFLICT', 'Registry changed after preview.');
      const baselineCurrent = snapshot(tPaths.baselineJsonFile), markdownCurrent = snapshot(tPaths.baselineFile);
      const markerPath = `${tPaths.baselineFile}.regeneration-required`; const markerCurrent = snapshot(markerPath);
      const currentPhase = job.protectedCheckpoint?.phase;
      const appliedIndex = stepIndex(plan, currentPhase);
      const profileIndex = plan.output.media.length;
      const baselineIndex = profileIndex + 1;
      const baselineStarted = ['baseline:marker', 'baseline:json', 'baseline:markdown'].includes(currentPhase);
      const profileStarted = currentPhase === 'profile:started';
      const baselineAllowed = baselineStarted ? [plan.target.baseline_sha256, plan.output.baseline_sha256]
        : [appliedIndex < baselineIndex ? plan.target.baseline_sha256 : plan.output.baseline_sha256];
      const markdownAllowed = baselineStarted ? [plan.target.markdown_sha256, plan.output.markdown_sha256]
        : [appliedIndex < baselineIndex ? plan.target.markdown_sha256 : plan.output.markdown_sha256];
      const profileAllowed = profileStarted ? [plan.target.profile_sha256, plan.output.profile_sha256]
        : [appliedIndex < profileIndex ? plan.target.profile_sha256 : plan.output.profile_sha256];
      const markerAllowed = baselineStarted ? [plan.target.marker_sha256, digest(Buffer.from('Baseline Markdown must be regenerated from authoritative JSON.\n'))]
        : [appliedIndex < baselineIndex ? plan.target.marker_sha256 : null];
      if (!baselineAllowed.includes(baselineCurrent.sha256) || !markdownAllowed.includes(markdownCurrent.sha256) || !markerAllowed.includes(markerCurrent.sha256) ||
          !profileAllowed.includes(context.profilePreimage.sha256)) {
        fail('PROTECTED_RESTORE_CAS_CONFLICT', 'Protected restore target changed after preview.');
      }
      const sortedMedia = plan.output.media.slice().sort((a, b) => a.slot.localeCompare(b.slot));
      for (let index = 0; index < sortedMedia.length; index += 1) {
        const media = sortedMedia[index]; const current = snapshot(mediaFile(tPaths, plan.subject.resident_id, media.slot));
        const target = plan.target.media.find(item => item.slot === media.slot);
        const started = currentPhase === `media:${media.slot}:started`;
        const allowed = started ? [target.sha256, media.sha256] : [index <= appliedIndex ? media.sha256 : target.sha256];
        const allowedExists = started ? [target.exists, true] : [index <= appliedIndex ? true : target.exists];
        if (!allowedExists.includes(current.exists) || !allowed.includes(current.sha256)) fail('PROTECTED_RESTORE_CAS_CONFLICT', 'Protected media changed after preview.');
      }
      job.status = 'applying'; durable(job);
      for (let index = 0; index < sortedMedia.length; index += 1) {
        const media = sortedMedia[index]; const phase = `media:${media.slot}`; const file = mediaFile(tPaths, plan.subject.resident_id, media.slot);
        if (index < appliedIndex || (index === appliedIndex && currentPhase === phase)) continue;
        if (currentPhase !== `${phase}:started`) checkpoint(job, `${phase}:started`);
        if (snapshot(file).sha256 !== media.sha256) publishFile(file, bytesAt(dir, job, `media-${media.slot}.source`));
        checkpoint(job, phase);
      }
      if (!['profile', 'baseline', 'publication'].includes(job.protectedCheckpoint?.phase)) {
        if (job.protectedCheckpoint?.phase !== 'profile:started') checkpoint(job, 'profile:started');
        if (plan.profile_action === 'write' && context.readProfileSnapshot().preimage.sha256 !== plan.output.profile_sha256) context.writeProfileBytes(bytesAt(dir, job, SIDE_FILES.profile_output));
        checkpoint(job, 'profile');
      }
      if (!['baseline', 'publication'].includes(job.protectedCheckpoint?.phase)) {
        /* istanbul ignore else -- baseline substate resumes must retain their later durable checkpoint rather than move backward to marker intent. */
        if (!['baseline:marker', 'baseline:json', 'baseline:markdown'].includes(job.protectedCheckpoint?.phase)) checkpoint(job, 'baseline:marker');
        const marker = markerPath;
        if (!snapshot(marker).exists) publishFile(marker, Buffer.from('Baseline Markdown must be regenerated from authoritative JSON.\n'));
        if (snapshot(tPaths.baselineJsonFile).sha256 !== plan.output.baseline_sha256) publishFile(tPaths.baselineJsonFile, bytesAt(dir, job, SIDE_FILES.baseline_output));
        checkpoint(job, 'baseline:json');
        if (snapshot(tPaths.baselineFile).sha256 !== plan.output.markdown_sha256) publishFile(tPaths.baselineFile, bytesAt(dir, job, SIDE_FILES.markdown_output));
        checkpoint(job, 'baseline:markdown');
        restoreFile(marker, null);
        checkpoint(job, 'baseline');
      }
      if (anchoredSnapshot(path.dirname(registryFile), registryFile).sha256 !== plan.target.registry_sha256 || snapshot(tPaths.baselineJsonFile).sha256 !== plan.output.baseline_sha256 ||
          snapshot(tPaths.baselineFile).sha256 !== plan.output.markdown_sha256 || snapshot(`${tPaths.baselineFile}.regeneration-required`).exists ||
          context.readProfileSnapshot().preimage.sha256 !== plan.output.profile_sha256 ||
          plan.output.media.some(media => snapshot(mediaFile(tPaths, plan.subject.resident_id, media.slot)).sha256 !== media.sha256)) {
        fail('RESTORE_PROTECTED_OUTPUT_MISMATCH', 'Protected restore output verification failed.');
      }
      checkpoint(job, 'publication'); job.status = 'applied'; job.appliedAt = now(); job.error = null;
      job.result = { success: true, archive_scope: plan.archive_scope, subject: plan.subject,
        actions: { baseline: plan.action, profile: plan.profile_action, media: plan.media_actions },
        restored: { profile: plan.profile_action === 'write' ? 1 : 0, media: plan.media_actions.filter(item => item.action === 'write').length } };
      durable(job);
      try {
        release(job);
      } catch (releaseError) {
        job.protectedLockCleanupPending = true;
        /* istanbul ignore next -- terminal applied proof was already durably persisted; a second persistence fault must not demote or reject the completed restore. */
        try { durable(job); } catch (_) {}
        deps.logger?.error?.('[backup/restore/protected] Applied restore lock cleanup remains pending:', releaseError.message);
      }
      return job.result;
    }).catch(error => { job.status = 'interrupted'; job.recoveryRequired = true;
      job.error = { code: error.code || 'RESTORE_APPLY_INTERRUPTED', message: 'Protected restore was interrupted and requires recovery.' };
      durable(job); throw error; });
  }

  async function abort({ job, stagingDir }) {
    if (!job.protectedCheckpoint) { job.status = 'aborted'; job.error = null; durable(job);
      const lock = readRestoreLock(lockPath);
      if (lock?.jobId === job.id) {
        if (!job.protectedOperationToken || lock.operationToken !== job.protectedOperationToken) {
          fail('RESTORE_PROTECTED_OPERATION_FENCE_REQUIRED', 'Protected restore ownership changed.');
        }
        job.protectedLockToken = lock.token;
        release(job);
      }
      return { success: true, status: 'aborted' }; }
    const dir = preflight({ job, stagingDir });
    return withLocks(job, async context => {
      const plan = job.protectedPlan, tPaths = context.tPaths;
      if (!job.protectedRollbackFrom) job.protectedRollbackFrom = job.protectedCheckpoint.phase;
      const appliedIndex = stepIndex(plan, job.protectedRollbackFrom);
      const profileIndex = plan.output.media.length, baselineIndex = profileIndex + 1;
      job.status = 'aborting'; durable(job);
      const rollbackPhase = job.protectedCheckpoint?.phase;
      const baselineRolledBack = rollbackPhase === 'rollback:baseline' || rollbackPhase === 'rollback:profile' || rollbackPhase?.startsWith('rollback:media:');
      const profileRolledBack = rollbackPhase === 'rollback:profile' || rollbackPhase?.startsWith('rollback:media:');
      const rolledBackMedia = rollbackPhase?.startsWith('rollback:media:') ? rollbackPhase.slice('rollback:media:'.length) : null;
      if (appliedIndex >= baselineIndex && !baselineRolledBack) {
        const currentJson = snapshot(tPaths.baselineJsonFile).sha256, currentMarkdown = snapshot(tPaths.baselineFile).sha256;
        const jsonPreimage = currentJson === plan.target.baseline_sha256;
        const jsonOutput = currentJson === plan.output.baseline_sha256;
        const markdownPreimage = currentMarkdown === plan.target.markdown_sha256;
        const markdownOutput = currentMarkdown === plan.output.markdown_sha256;
        const rollbackJsonStarted = ['rollback:baseline:marker', 'rollback:baseline:json'].includes(rollbackPhase);
        const rollbackMarkdownStarted = rollbackPhase === 'rollback:baseline:markdown';
        let allowedPair;
        if (rollbackMarkdownStarted) {
          allowedPair = jsonPreimage && markdownPreimage;
        } else if (rollbackJsonStarted) {
          const jsonAllowed = jsonOutput || jsonPreimage;
          const markdownAllowed = rollbackPhase === 'rollback:baseline:json'
            ? markdownOutput || markdownPreimage
            : markdownOutput;
          allowedPair = jsonAllowed && markdownAllowed;
        } else {
          allowedPair = (jsonOutput && markdownOutput) || (jsonPreimage && markdownPreimage);
        }
        if (!allowedPair) {
          fail('RESTORE_PROTECTED_ROLLBACK_CONFLICT', 'Published baseline changed before rollback.');
        }
        const marker = `${tPaths.baselineFile}.regeneration-required`;
        const rollbackState = job.protectedCheckpoint?.phase;
        const rollbackMarker = Buffer.from('Baseline Markdown rollback is in progress.\n');
        const markerSnapshot = snapshot(marker);
        const rollbackMarkerHash = digest(rollbackMarker);
        const markerIsPreimage = markerSnapshot.exists === plan.target.marker_exists && markerSnapshot.sha256 === plan.target.marker_sha256;
        const markerIsRollback = markerSnapshot.exists && markerSnapshot.sha256 === rollbackMarkerHash;
        const markerWasRestoredBeforeCheckpoint = rollbackPhase === 'rollback:baseline:markdown' && markerIsPreimage;
        const markerAllowed = rollbackPhase === 'rollback:baseline:markdown'
          ? markerIsRollback || markerIsPreimage
          : rollbackPhase === 'rollback:baseline:marker' || rollbackPhase === 'rollback:baseline:json'
            ? markerIsRollback
            : markerIsRollback || markerIsPreimage;
        if (!markerAllowed) {
          fail('RESTORE_PROTECTED_ROLLBACK_CONFLICT', 'Rollback marker changed before recovery.');
        }
        /* istanbul ignore else -- false means a durable baseline rollback substate already records marker intent and must not be replaced. */
        if (!rollbackState?.startsWith('rollback:baseline:')) {
          if (!markerIsRollback) publishFile(marker, rollbackMarker);
          checkpoint(job, 'rollback:baseline:marker');
        }
        /* istanbul ignore else -- false means JSON rollback completion is already durably checkpointed. */
        if (!['rollback:baseline:json', 'rollback:baseline:markdown'].includes(job.protectedCheckpoint?.phase)) {
          if (!jsonPreimage) restoreFile(tPaths.baselineJsonFile, bytesAt(dir, job, SIDE_FILES.baseline_preimage));
          checkpoint(job, 'rollback:baseline:json');
        }
        /* istanbul ignore else -- false means Markdown rollback completion is already durably checkpointed. */
        if (job.protectedCheckpoint?.phase !== 'rollback:baseline:markdown') {
          if (!markdownPreimage) restoreFile(tPaths.baselineFile, bytesAt(dir, job, SIDE_FILES.markdown_preimage));
          checkpoint(job, 'rollback:baseline:markdown');
        }
        if (!markerWasRestoredBeforeCheckpoint) restoreFile(marker, bytesAt(dir, job, SIDE_FILES.marker_preimage));
        checkpoint(job, 'rollback:baseline');
      }
      if (appliedIndex >= profileIndex && !profileRolledBack) {
        const currentProfile = context.readProfileSnapshot().preimage.sha256;
        if (![plan.target.profile_sha256, plan.output.profile_sha256].includes(currentProfile)) fail('RESTORE_PROTECTED_ROLLBACK_CONFLICT', 'Published profile changed before rollback.');
        if (currentProfile === plan.output.profile_sha256) { const preimage = bytesAt(dir, job, SIDE_FILES.profile_preimage);
          if (preimage == null) context.deleteProfile(); else context.writeProfileBytes(preimage); }
        checkpoint(job, 'rollback:profile');
      }
      const sorted = plan.output.media.slice().sort((a, b) => a.slot.localeCompare(b.slot));
      for (let index = sorted.length - 1; index >= 0; index -= 1) {
        if (index > appliedIndex) continue;
        const media = sorted[index]; const file = mediaFile(tPaths, plan.subject.resident_id, media.slot);
        if (rolledBackMedia && media.slot >= rolledBackMedia) continue;
        const current = snapshot(file), target = plan.target.media.find(item => item.slot === media.slot);
        const isPreimage = current.exists === target.exists && current.sha256 === target.sha256;
        if (!isPreimage && current.sha256 !== media.sha256) fail('RESTORE_PROTECTED_ROLLBACK_CONFLICT', 'Published media changed before rollback.');
        if (!isPreimage) restoreFile(file, bytesAt(dir, job, `media-${media.slot}.preimage`));
        checkpoint(job, `rollback:media:${media.slot}`);
      }
      const marker = snapshot(`${tPaths.baselineFile}.regeneration-required`);
      if (anchoredSnapshot(path.dirname(registryFile), registryFile).sha256 !== plan.target.registry_sha256 ||
          snapshot(tPaths.baselineJsonFile).sha256 !== plan.target.baseline_sha256 ||
          snapshot(tPaths.baselineFile).sha256 !== plan.target.markdown_sha256 ||
          marker.exists !== plan.target.marker_exists || marker.sha256 !== plan.target.marker_sha256 ||
          context.readProfileSnapshot().preimage.sha256 !== plan.target.profile_sha256 ||
          plan.target.media.some(media => { const current = snapshot(mediaFile(tPaths, plan.subject.resident_id, media.slot));
            return current.exists !== media.exists || current.sha256 !== media.sha256; })) {
        fail('RESTORE_PROTECTED_ROLLBACK_MISMATCH', 'Protected rollback verification failed.');
      }
      job.status = 'aborted'; job.error = null; job.recoveryRequired = false; durable(job); release(job); return { success: true, status: 'aborted' };
    }).catch(error => { job.status = 'interrupted'; job.recoveryRequired = true;
      job.error = { code: error.code || 'RESTORE_PROTECTED_ABORT_REQUIRED', message: 'Protected restore rollback requires recovery.' };
      durable(job); throw error; });
  }

  return { apply, abort, preflight, sidecarDir, stagePreview };
}

module.exports = { createProtectedRestoreApplyService };

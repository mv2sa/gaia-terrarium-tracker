'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isValidRegistryPlan } = require('../../lib/restore-jobs');
const { hasTargetReview } = require('../../lib/restore-job/target-review');
const { reviewRestoreZones, zoneSnapshots } = require('../../lib/restore-job/zone-policy');
const { makeRegistryPlan, canonicalRegistryFromPreparedPlan } = require('../../lib/restore-job/registry-plan');
const { registryPlanSha256, validateRegistryRestoreBinding } = require('../../lib/restore-job/registry-publication-proof');
const { buildRestorePreview, fileTargetPath, RestorePreviewError, assertRestoreManifestPathAllowed, validateManifest } = require('../../lib/restore-preview');
const { createRestoreApplyEngine } = require('../../lib/restore-apply');
const { listZipEntries, readZipEntryBuffer, assertNoSymlinkPathComponents } = require('../../lib/archive-helper');
const { assertNotAuthProtectedPath } = require('../../lib/auth-data-protection');
const { createBaselineService } = require('../../lib/services/baseline');
const { formatScheduleEntry } = require('../../lib/environment-events');
const { createBaselineResidentHelpers } = require('../../lib/baseline-residents');
const { CAMERA_LOCATION_VALUES, CAMERA_LOCATION_LABELS } = require('../../lib/resident-baseline-constants');
const { careSnapshots } = require('../../lib/resident-care-backup');
const { cameraConfigurationValidation } = require('../../lib/camera-filename');
const { check, keys, same, validHash, parse, digest, fingerprint, fileAt, MiB } = require('./files');

const baseFields = ['id', 'createdAt', 'status', 'sha256', 'size', 'previewedAt', 'appliedAt',
  'mode', 'error', 'filesWritten', 'result'];
const previewFields = [...baseFields, 'protectedArchiveDetected', 'careFileSnapshots', 'baselineJsonSnapshots',
  'zoneSnapshots', 'targetSnapshots', 'reviewId'];
const ordinaryFields = [...previewFields, 'rewriteDigest', 'observationBaselines', 'migrationInstant',
  'installationTimezone', 'registryPlan', 'restoredEpochs', 'registryChange'];
const rows = registry => registry.terrariums;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const registryName = 'notes/terrariums.json';

function jobFields(job, fields) {
  if (Object.hasOwn(job, 'originalReviewId')) {
    check(job.originalReviewId === job.reviewId);
    keys(job, [...fields, 'originalReviewId']);
  } else keys(job, fields);
  check(hasTargetReview(job) && job.protectedArchiveDetected === false &&
    Number.isSafeInteger(job.previewedAt) && job.previewedAt >= job.createdAt);
}

async function completedManifest(job, upload) {
  check(job.size <= 512 * MiB && ['additive', 'overwrite'].includes(job.mode) && job.mode === job.result.mode &&
    job.error === null && Number.isSafeInteger(job.appliedAt) && job.appliedAt >= job.createdAt && Array.isArray(job.filesWritten));
  same(job.filesWritten, job.result.files_written);
  const manifest = await source(upload, job.registryPlan.repairIds, false);
  const names = new Set(manifest.files.map(file => file.path).filter(name => name !== registryName));
  const written = new Set(job.filesWritten);
  check(written.size === job.filesWritten.length && job.filesWritten.every(name => names.has(name)));
  // A missing standalone Markdown target must have been written. Identical
  // retained companions and archives carrying a notice are separate cases.
  for (const name of names) {
    if (name.endsWith('/enclosure_baseline.txt') && job.targetSnapshots[name] === null &&
        !names.has(`${name}.regeneration-required`)) check(written.has(name));
  }
  return manifest;
}

// No-change Apply can propose aliases and a fallback default without publishing
// either. Recover the reviewed rows before replaying the writer's merge in memory.
function unpublishedRegistry(plan) {
  const original = plan.topLevel.default_terrarium;
  const terrariums = rows(plan.targetRegistry).map(row => Object.hasOwn(plan.expected, row.id) ? plan.expected[row.id] : row);
  const before = { ...plan.targetRegistry, terrariums };
  if (original.exists) before.default_terrarium = original.value;
  else delete before.default_terrarium;
  if (before.default_terrarium == null) check(terrariums.every(row => row.role === 'reference'));
  else check(terrariums.some(row => row.id === before.default_terrarium));
  return before;
}

async function verifyUnpublishedPlan(job, upload, manifest, notesDir) {
  const plan = job.registryPlan;
  const before = unpublishedRegistry(plan);
  const { apply } = engine();
  const incoming = await apply.restoreRegistryFromArchive(upload, manifest, { logger: { error: () => check(false) } });
  same(rows(incoming).map(row => row.id).sort(), plan.repairIds);
  same(zoneSnapshots(incoming, before), job.zoneSnapshots);
  for (const row of rows(incoming)) same(row, plan.expected[row.id]);
  const proposal = apply.mergeRegistryForRestore(before, rows(incoming), job.mode, incoming.default_terrarium);
  same(proposal.created, []);
  same(proposal.updated, []);
  // Only written JSON contributes aliases or epochs. Use the original upload
  // and frozen review, never a possibly newer baseline from the installation.
  const writes = manifest.files.filter(file => {
    if (!file.path.endsWith('/enclosure_baseline.json')) return false;
    const original = job.targetSnapshots[file.path];
    check(original === null || original === file.sha256);
    same(job.baselineJsonSnapshots[file.path], { exists: original !== null, sha256: original });
    check(job.filesWritten.includes(file.path) === (original === null));
    return original === null;
  });
  const prepared = await apply.preflightRestoreFiles({ buffer: upload, notesDir, writes,
    legacyPathRewrites: [], incomingTerrariums: rows(incoming), comparisonOnly: true,
    migrationInstant: job.migrationInstant, installationTimezone: job.installationTimezone });
  const canonical = canonicalRegistryFromPreparedPlan(proposal.registry, rows(incoming), prepared, rows);
  same(job.restoredEpochs, preparedEpochs(prepared.entries, plan.repairIds));
  same(JSON.parse(JSON.stringify(makeRegistryPlan(before, canonical, plan.repairIds, rows))), plan);
}

// A refused later Apply may have left an unrelated preview, and an unrelated
// restore can already have finished beside an old direct intent. Leave them alone.
async function unrelated(job, enclosures, upload, notesDir) {
  if (job.status === 'applied') {
    check(job.result?.success === true && job.result.job_id === job.id && isValidRegistryPlan(job.registryPlan) &&
      job.registryPlan.repairIds.every(id => !enclosures.includes(id)));
    const published = Object.hasOwn(job, 'registryChange');
    jobFields(job, published ? [...ordinaryFields, 'registryPublication'] : ordinaryFields.filter(key => key !== 'registryChange'));
    const manifest = await completedManifest(job, upload);
    if (!published) {
      // The writer only records publication when a registry mutation ran.
      check(job.mode === 'additive' && !job.registryPlan.publication.completed &&
        job.registryPlan.repairIds.every(id => job.registryPlan.target[id].role === 'reference'));
      same(job.result.terrariums_created, []);
      same(job.result.terrariums_updated, []);
      await verifyUnpublishedPlan(job, upload, manifest, notesDir);
    } else {
      check(job.registryPlan.publication.completed && job.registryPublication?.completed === true);
      same(job.result.terrariums_created, job.registryChange.created);
      same(job.result.terrariums_updated, job.registryChange.updated);
    }
    return;
  }
  check(job.mode === null && job.appliedAt === null && job.result === null && job.error === null);
  same(job.filesWritten, []);
  if (job.status === 'uploaded') {
    keys(job, baseFields);
    check(job.previewedAt === null);
    return;
  }
  check(job.status === 'previewed');
  jobFields(job, previewFields);
}

async function readStage({ files, json, config, roots }) {
  const { origin, enclosures } = config;
  const lockName = 'stage/restore.lock';
  const staged = origin.kind === 'staged';
  const names = new Set([...files.keys()].filter(key => key.startsWith('stage/')));
  check(names.size <= 201 && names.has(lockName) === staged);
  let lock, active;
  if (staged) {
    check(files.get(lockName).sha256 === origin.lock);
    lock = json(lockName, 4096);
    keys(lock, ['jobId', 'token', 'pid', 'startedAt']);
    check(typeof lock.jobId === 'string' && uuid.test(lock.jobId) && Number.isSafeInteger(lock.pid) &&
      lock.pid > 0 && Number.isSafeInteger(lock.startedAt) && lock.startedAt > 0);
    names.delete(lockName);
  }
  for (const name of names) {
    const match = /^stage\/restore-job-([a-f0-9-]+)\.(json|upload)$/.exec(name);
    check(match && uuid.test(match[1]));
    const base = `stage/restore-job-${match[1]}`;
    const upload = base + '.upload';
    check(names.has(upload) && names.has(base + '.json'));
    if (name === upload) continue;
    const job = json(name, 4 * MiB);
    check(job.id === match[1] && Number.isSafeInteger(job.createdAt) && job.createdAt > 0 &&
      validHash(job.sha256) && files.get(upload).sha256 === job.sha256 && files.get(upload).size === job.size);
    if (job.id !== lock?.jobId) {
      await unrelated(job, enclosures, fileAt(roots, upload), roots.notes);
      continue;
    }
    // A later read-only Preview refreshes previewedAt. jobFields checks the
    // persisted review, which must still bind the original authorization.
    check(job.id === origin.jobId && job.mode === origin.mode && job.sha256 === origin.archive &&
      files.get(name).sha256 === origin.job && job.size <= 512 * MiB &&
      job.createdAt <= lock.startedAt && job.status === 'interrupted' && job.result === null && job.appliedAt === null);
    if (job.error !== null) {
      keys(job.error, ['code', 'message']);
      check(['REGISTRY_PUBLICATION_PENDING', 'REGISTRY_CAS_MISMATCH'].includes(job.error.code) &&
        typeof job.error.message === 'string');
    }
    jobFields(job, ordinaryFields);
    check(isValidRegistryPlan(job.registryPlan) && job.registryPlan.publication.completed === false &&
      job.rewriteDigest === fingerprint([]) && typeof job.installationTimezone === 'string' &&
      new Date(job.migrationInstant).toISOString() === job.migrationInstant);
    check(new Intl.DateTimeFormat('en', { timeZone: job.installationTimezone }).resolvedOptions().timeZone);
    const binding = validateRegistryRestoreBinding({ jobId: job.id, archiveSha256: job.sha256, mode: job.mode,
      lockToken: lock.token, planSha256: registryPlanSha256(job.registryPlan) });
    active = { job, binding, moves: [name, upload, lockName] };
  }
  check(Boolean(active) === staged);
  return active;
}

function engine() {
  const { cameraLocationLabel } = createBaselineResidentHelpers({
    cameraLocationValues: CAMERA_LOCATION_VALUES, cameraLocationLabels: CAMERA_LOCATION_LABELS
  });
  const { generateBaselineMarkdown } = createBaselineService({ cameraLocationLabel, formatScheduleEntry });
  const apply = createRestoreApplyEngine({ fs, path, readZipEntryBuffer, getRegistryTerrariums: rows,
    RestorePreviewError, fileTargetPath, assertNoSymlinkPathComponents, assertNotAuthProtectedPath,
    authorityRestoreEnabled: true, generateBaselineMarkdown });
  return { apply, generateBaselineMarkdown };
}

async function source(upload, enclosures, direct) {
  const limits = { maxEntries: 5000, maxEntryBytes: 50 * MiB, maxTotalBytes: 512 * MiB };
  const archive = await listZipEntries(upload, { limits });
  const entries = new Map(archive.map(entry => [entry.name, entry]));
  check(archive.length === entries.size && archive.every(entry => !entry.isDirectory && !entry.isSymlink));
  const name = 'backup-manifest.json';
  check(entries.get(name).uncompressedSize <= 4 * MiB);
  const manifest = validateManifest(parse(await readZipEntryBuffer(upload, name, { limits })));
  const allowed = ['format', 'version', 'generated_at', 'default_terrarium', 'terrariums', 'exclusions', 'excluded_roots', 'files'];
  check(manifest.version === 1 && Object.keys(manifest).every(key => allowed.includes(key)));
  same(manifest.terrariums.map(item => item.id).sort(), enclosures);
  same([name, ...manifest.files.map(file => file.path)].sort(), [...entries.keys()].sort());
  for (const file of manifest.files) {
    keys(file, ['path', 'size', 'sha256']);
    assertRestoreManifestPathAllowed(file.path, manifest);
    check(validHash(file.sha256) && entries.get(file.path).uncompressedSize === file.size);
    check(file.path === registryName || enclosures.includes(file.path.split('/')[1]));
    if (file.path === registryName || file.path.endsWith('/enclosure_baseline.json')) {
      check(file.size <= 16 * MiB);
      const bytes = await readZipEntryBuffer(upload, file.path, { limits });
      check(digest(bytes) === file.sha256);
      const value = parse(bytes);
      if (file.path === registryName) same(value.terrariums.map(item => item.id).sort(), enclosures);
      else if (direct) check(value.schema_version === 2);
    }
  }
  return manifest;
}

function verifySnapshots(job, preview, entries, files) {
  const writes = new Set(job.filesWritten);
  check(Array.isArray(job.filesWritten) && writes.size === job.filesWritten.length);
  check(job.filesWritten.every(key => Object.hasOwn(entries, key)));
  keys(job.targetSnapshots, preview.files.filter(item => item.path !== registryName).map(item => item.path));
  const baseline = {}, observation = {};
  for (const item of preview.files) {
    const key = item.path;
    if (key === registryName) continue;
    const current = files.get(key)?.sha256 ?? null;
    const original = job.targetSnapshots[key];
    const retained = item.action === 'keep';
    const target = retained ? original : digest(entries[key].buffer);
    check(original === null || validHash(original));
    if (original !== null && (job.mode === 'additive' || /\.jsonl$/i.test(key))) check(original === target);
    const snapshot = { exists: original !== null, sha256: original };
    if (item.baseline_json_snapshot !== undefined) baseline[key] = snapshot;
    // Legacy observation snapshots are captured at Apply. A byte-identical
    // log arriving since Preview is retained without a write checkpoint.
    const arrived = item.observation_baseline !== undefined && original === null &&
      !writes.has(key) && current === target;
    if (item.observation_baseline !== undefined) observation[key] = arrived ? { exists: true, sha256: target } : snapshot;
    if (retained) check(!writes.has(key) && current === original);
    else if (writes.has(key)) check(current === target);
    else {
      const id = key.split('/')[1];
      const absent = job.registryPlan.expected[id] === null && !preview.visible.has(id);
      check(arrived || (current === original && (absent || (/\.jsonl$/i.test(key) && original === target))));
    }
  }
  same(job.baselineJsonSnapshots, baseline);
  same(job.observationBaselines, observation);
  const care = careSnapshots(preview.files);
  for (const key of Object.keys(care)) {
    if (Object.hasOwn(entries, key)) {
      const sha256 = job.targetSnapshots[key];
      care[key] = { exists: sha256 !== null, sha256 };
    } else if (!Object.hasOwn(job.careFileSnapshots, key) && care[key].exists === false &&
        !Object.hasOwn(job.targetSnapshots, key) && !files.has(key)) {
      // Older reviews could omit only absent, unarchived retained siblings.
      delete care[key];
    }
  }
  same(job.careFileSnapshots, care);
}

async function reviewStagedFiles(apply, notes, preview, manifest, incoming, before, job) {
  reviewRestoreZones(preview, incoming, before);
  if (job.mode === 'additive') check(preview.terrariums.every(item => ['create', 'keep'].includes(item.action)));
  const references = new Set(preview.terrariums.filter(item => item.action === 'keep').map(item => item.id));
  const archived = new Map(manifest.files.map(file => [file.path, file.sha256]));
  await apply.reviewRestoreTargets(notes, preview, manifest);
  for (const item of preview.files) {
    if (item.path === registryName) continue;
    check(!item.target_unverified);
    const original = job.targetSnapshots[item.path];
    // A file that matches today may have been written by the job. Only the
    // original target review can establish that the live writer retained it.
    if (references.has(item.path.split('/')[1]) && original === archived.get(item.path)) {
      check(item.action === 'keep');
    } else if (item.action === 'keep') item.action = original === null ? 'write' : 'replace_conflict';
  }
}

// Direct attribution and the absence of prior registrations come from the
// independent request record. Unrelated current rows are only merge context.
function directContext({ data, direct, config }) {
  check(data.default_terrarium === direct.default_terrarium);
  const additions = new Set(config.enclosures);
  check(!additions.has(direct.default_terrarium));
  return { ...data, terrariums: rows(data).filter(row => !additions.has(row.id)) };
}

function directEffects({ direct, visible, files }, entries) {
  keys(direct.preimages, Object.keys(entries));
  for (const [key, entry] of Object.entries(entries)) {
    const current = files.get(key)?.sha256 ?? null;
    const original = direct.preimages[key];
    const target = digest(entry.buffer);
    if (original && /\.jsonl$/i.test(key)) check(original === target);
    check(current === target || (!visible.has(key.split('/')[1]) && current === original));
  }
}

function preparedEpochs(entries, ids) {
  const epochs = {};
  for (const id of ids) {
    const entry = entries[`notes/${id}/enclosure_baseline.json`];
    if (entry) epochs[id] = parse(entry.buffer).context_epoch;
  }
  return epochs;
}

// Both paths use the independently retained archive. For staged work its
// digest must also match the upload and the historical target review.
async function reconstruct(context, active) {
  const { config, roots, files, direct, archive: upload } = context;
  const job = active?.job;
  const mode = job ? job.mode : direct.mode;
  const manifest = await source(upload, config.enclosures, direct);
  const before = job ? job.registryChange.registry : directContext(context);
  check(Array.isArray(before.terrariums) && before.terrariums.every(row => row && typeof row.id === 'string'));
  if (job && before.default_terrarium == null) check(before.terrariums.every(row => row.role === 'reference'));
  else check(before.terrariums.some(row => row.id === before.default_terrarium));
  for (const id of config.enclosures) {
    const baseline = files.get(`notes/${id}/enclosure_baseline.json`);
    if (baseline) check(baseline.size <= 16 * MiB && validHash(baseline.sha256));
  }
  for (const file of manifest.files) {
    const target = files.get(file.path);
    if (target) check(target.size <= 50 * MiB && validHash(target.sha256));
  }
  const preview = await buildRestorePreview({ buffer: upload, notesDir: roots.notes, existingRegistry: before });
  if (job) same(zoneSnapshots(preview, before), job.zoneSnapshots);
  const { apply, generateBaselineMarkdown } = engine();
  const incoming = await apply.restoreRegistryFromArchive(upload, manifest, { logger: { error: () => check(false) } });
  same(rows(incoming).map(row => row.id).sort(), config.enclosures);
  if (job) await reviewStagedFiles(apply, roots.notes, preview, manifest, rows(incoming), before, job);
  const merged = apply.mergeRegistryForRestore(before, rows(incoming), mode, incoming.default_terrarium);
  if (!job) check(merged.created.length === config.enclosures.length);
  check(!cameraConfigurationValidation(rows(before), rows(merged.registry)));
  if (job) same(job.registryChange, { registry: before, created: merged.created, updated: merged.updated });
  const reviewed = preview.files.filter(item => item.path !== registryName);
  check(reviewed.every(item => !item.auth_protected));
  same(reviewed.map(item => item.path).sort(), manifest.files.map(item => item.path).filter(key => key !== registryName).sort());
  const writes = reviewed.filter(item => item.action !== 'keep');
  const companions = new Set(writes.filter(item => item.path.endsWith('/enclosure_baseline.txt'))
    .map(item => item.path.replace(/\.txt$/, '.json')));
  const retained = reviewed.filter(item => item.action === 'keep' && companions.has(item.path));
  const prepared = await apply.preflightRestoreFiles({
    buffer: upload, notesDir: roots.notes, writes: [...writes, ...retained], legacyPathRewrites: [], incomingTerrariums: rows(incoming),
    comparisonOnly: true, requireBaselineFor: new Set(merged.created),
    migrationInstant: job?.migrationInstant, installationTimezone: job?.installationTimezone
  });
  // A kept authority can generate a companion, but never supplies a new
  // registry alias or epoch. Preflight applies the direct writer's fallback
  // aliases to incoming rows; staged publication uses the raw resident fields.
  for (const item of retained) delete prepared.entries[item.path];
  const canonical = job ? canonicalRegistryFromPreparedPlan(merged.registry, rows(incoming), prepared, rows)
    : apply.mergeRegistryForRestore(before, rows(incoming), mode, incoming.default_terrarium).registry;
  const plan = JSON.parse(JSON.stringify(makeRegistryPlan(before, canonical, config.enclosures, rows)));
  const entries = prepared.entries;
  keys(entries, writes.map(item => item.path));
  const epochs = preparedEpochs(entries, config.enclosures);
  same(Object.keys(config.repairs).sort(), Object.keys(epochs).filter(id => plan.target[id].role !== 'reference').sort());
  if (job) {
    same(job.registryPlan, plan);
    same(job.restoredEpochs, epochs);
    verifySnapshots(job, { ...preview, visible: context.visible }, entries, files);
  } else directEffects(context, entries);
  return { entries, plan, generateBaselineMarkdown };
}

module.exports = { readStage, reconstruct };

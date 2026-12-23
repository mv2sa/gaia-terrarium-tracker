'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { buffer } = require('node:stream/consumers');
const { isValidRegistryPlan } = require('../../lib/restore-jobs');
const { hasTargetReview, requiresMarkdownPreimage, isLedger } = require('../../lib/restore-job/target-review');
const { OBSERVATION_FILE_RE } = require('../../lib/observation-lock');
const { reviewRestoreZones, zoneSnapshots, requiresRestoreBaseline } = require('../../lib/restore-job/zone-policy');
const { makeRegistryPlan, canonicalRegistryFromPreparedPlan } = require('../../lib/restore-job/registry-plan');
const { registryPlanSha256, validateRegistryRestoreBinding } = require('../../lib/restore-job/registry-publication-proof');
const { buildRestorePreview, effectiveBaselineManifestFiles, fileTargetPath, RestorePreviewError,
  assertRestoreManifestPathAllowed, validateManifest } = require('../../lib/restore-preview');
const { createRestoreApplyEngine } = require('../../lib/restore-apply');
const { listZipEntries, readZipEntryBuffer, assertNoSymlinkPathComponents, iterateZipEntries, sha256Hex } = require('../../lib/archive-helper');
const { canonicalizeBaseline } = require('../../lib/legacy-baseline-classifier');
const { bioactiveState } = require('../../lib/bioactive');
const { assertNotAuthProtectedPath } = require('../../lib/auth-data-protection');
const { createBaselineService } = require('../../lib/services/baseline');
const { formatScheduleEntry } = require('../../lib/environment-events');
const { createBaselineResidentHelpers } = require('../../lib/baseline-residents');
const { CAMERA_LOCATION_VALUES, CAMERA_LOCATION_LABELS } = require('../../lib/resident-baseline-constants');
const { careSnapshots, residentCareTerrarium, validateRestorePreferences } = require('../../lib/resident-care-backup');
const { readWeightEvents, projectResidentWeights } = require('../../lib/resident-weight-ledger');
const { readLengthEvents, projectResidentLengths } = require('../../lib/resident-length-ledger');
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
const observation = name => OBSERVATION_FILE_RE.test(path.basename(name));

function jobFields(job, fields) {
  if (Object.hasOwn(job, 'originalReviewId')) {
    check(job.originalReviewId === job.reviewId);
    keys(job, [...fields, 'originalReviewId']);
  } else keys(job, fields);
  check(hasTargetReview(job) && job.protectedArchiveDetected === false &&
    Number.isSafeInteger(job.previewedAt) && job.previewedAt >= job.createdAt);
}

function checkCareFile(job, file, archived, original) {
  const frozen = job.careFileSnapshots[file.path];
  if (original === null || validHash(original)) same(frozen, { exists: original !== null, sha256: original });
  else check(frozen.exists === true && validHash(frozen.sha256) && frozen.sha256 !== archived);
  const current = file.care_file_snapshot;
  if (file.action === 'write') same(current, { exists: false, sha256: null });
  else if (file.action === 'keep' || isLedger(file.path) || original === null) same(current, { exists: true, sha256: archived });
  else check(current.exists === true && [original, archived].includes(current.sha256));
}

// Ordinary Apply samples the file before comparing its bytes. A missing row
// can land between those reads. Resume keeps the first sample but replaces
// the preview, so neither sample is a digest of the later ledger comparison.
function observedLog(snapshot) {
  keys(snapshot, ['exists', 'sha256']);
  check(typeof snapshot.exists === 'boolean' && (snapshot.exists ? validHash(snapshot.sha256) : snapshot.sha256 === null));
  return snapshot.exists;
}

function checkOrdinaryFile(job, file, archived, written, reference) {
  const name = file.path;
  const original = job.targetSnapshots[name];
  const create = file.action === 'write', keep = file.action === 'keep';
  const care = residentCareTerrarium(name);
  if (create) check(written);
  if (care) checkCareFile(job, file, archived, original);
  if (isLedger(name)) {
    check(original === null || original === archived || ['divergent', 'local_append'].includes(original));
    if (create) check(file.ledger === undefined);
    else check(file.ledger === 'identical' && keep === reference);
    if (observation(name)) {
      check(observedLog(file.observation_baseline) === !create);
      // An existing log is retained. An absent one can land before its
      // checkpoint, leaving a later identical comparison and no write claim.
      if (observedLog(job.observationBaselines[name])) check(!written);
      return;
    }
    if (care && keep && !written) return;
    if (original === archived) check(!written && !create);
    else {
      // An interrupted link can be kept on Resume before its first checkpoint.
      check(original === null && (written || keep));
    }
    return;
  }
  // An identical care preference can arrive after Preview and be kept.
  if (care && keep && !written) return;
  if (reference && original === archived) return check(keep && !written);
  check(written && (original === null || job.mode === 'overwrite'));
  if (create) check(original === null);
  if (file.action === 'replace_conflict' && reference) check(original !== null);
}

function checkCompletedJson(job, file, archived, original, matchingReference, replay) {
  const name = file.path;
  same(job.baselineJsonSnapshots[name], { exists: original !== null, sha256: original });
  const atApply = file.baseline_json_snapshot;
  if (file.action === 'write') {
    check(original === null);
    same(atApply, { exists: false, sha256: null });
  } else if (file.action === 'keep') {
    same(atApply, { exists: true, sha256: archived });
  } else {
    check(atApply.exists === true && validHash(atApply.sha256));
    if (matchingReference) check(atApply.sha256 !== archived);
    if (atApply.sha256 !== original) replay.set(name, atApply.sha256);
  }
}

function checkRetainedCare(job, file, written) {
  if (!written.has(file.path) || file.action === 'keep') return;
  for (const kind of ['weight', 'length']) {
    const name = file.path.replace('enclosure_baseline.json', `care/resident-${kind}s.jsonl`);
    if (written.has(name)) continue;
    const snapshot = file[`retained_${kind}_snapshot`];
    const reviewed = job.careFileSnapshots[name];
    if (snapshot === undefined && !reviewed?.exists) continue;
    if (reviewed === undefined) same(snapshot, { exists: false, sha256: null });
    else same(snapshot, reviewed);
  }
}

// The completed result records Apply's preview. A later inspection of the
// installation cannot establish what this unrelated job kept or wrote.
function completedFiles(job, manifest, references) {
  const effective = effectiveBaselineManifestFiles(manifest.files);
  const preview = job.result.preview;
  check(preview.checksum_verified === true && preview.archive.files === effective.length);
  same(preview.files.map(file => file.path), effective.map(file => file.path));
  const targets = effective.map(file => file.path).filter(name => name !== registryName);
  keys(job.targetSnapshots, targets);
  keys(job.observationBaselines, targets.filter(observation));
  keys(job.baselineJsonSnapshots, targets.filter(name => name.endsWith('/enclosure_baseline.json')));
  same(job.filesWritten, job.result.files_written);
  const written = new Set(job.filesWritten);
  check(written.size === job.filesWritten.length && job.filesWritten.every(name => Object.hasOwn(job.targetSnapshots, name)));
  const replay = new Map();
  for (const [index, file] of preview.files.entries()) {
    const name = file.path;
    if (name === registryName) { check(file.action === 'registry_merge'); continue; }
    const original = job.targetSnapshots[name];
    check(!file.target_unverified && file.auth_protected === false);
    if (!isLedger(name)) check(original === null || validHash(original));
    const kept = file.action === 'keep';
    const matchingReference = references.has(name.split('/')[1]);
    if (kept) check(matchingReference);
    else check(file.action === 'write' || file.action === 'replace_conflict');
    const archived = effective[index].sha256;
    const json = name.endsWith('/enclosure_baseline.json');
    const sibling = name.replace(/\.txt$/, '.json');
    const companion = name.endsWith('/enclosure_baseline.txt') && Object.hasOwn(job.baselineJsonSnapshots, sibling);
    if (!json && !companion) {
      checkOrdinaryFile(job, file, archived, written.has(name), matchingReference);
      continue;
    }
    check(written.has(name) || kept);
    if (companion && written.has(name) && !written.has(sibling)) {
      // Only a reviewed, retained authority can authorize a new companion.
      check(job.baselineJsonSnapshots[sibling].exists === true);
      if (file.action === 'write') check(original === null);
      if (matchingReference) check(original !== archived);
    }
    // On Resume the last preview can say keep for an earlier checkpoint.
    // Require a possible original write and its exact prepared generation.
    if (written.has(name) && kept) {
      check(original !== archived);
      replay.set(name, archived);
    }
    if (json) {
      checkCompletedJson(job, file, archived, original, matchingReference, replay);
      checkRetainedCare(job, file, written);
    } else if (!written.has(name) && requiresMarkdownPreimage(name, job.baselineJsonSnapshots, replay)) {
      check(original === archived);
    }
  }
  return { written, replay };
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

// A completed job cannot authorize reads of today's destination. Derive only
// the generations that supplied aliases, epochs or checkpoint comparisons.
function historicalEntries(job, archive, incoming, created, decisions, render) {
  const { written, replay } = decisions;
  const entries = {};
  for (const row of incoming) {
    const name = `notes/${row.id}/enclosure_baseline.json`;
    const md = name.replace(/\.json$/, '.txt');
    const kept = !written.has(name);
    if (kept) check(!requiresRestoreBaseline(row, created));
    if (kept && !replay.has(md)) continue;
    const value = parse(archive.get(name));
    const roomOnly = kept && value.schema_version === undefined && value.residents === undefined && value.resident === undefined;
    const authority = roomOnly ? value : canonicalizeBaseline(value, {
      migrationInstant: job.migrationInstant, installationTimezone: job.installationTimezone
    });
    if (!kept) entries[name] = { buffer: Buffer.from(JSON.stringify(authority, null, 2)) };
    if (replay.has(name)) check(digest(entries[name].buffer) === replay.get(name));
    if (replay.has(md)) check(digest(render(authority, row)) === replay.get(md));
  }
  return entries;
}

async function verifyCompletedPlan(job, upload, published) {
  const plan = job.registryPlan;
  const before = published ? job.registryChange.registry : unpublishedRegistry(plan);
  const archive = new Map();
  const manifest = await source(upload, plan.repairIds, false, archive);
  const { apply, generateBaselineMarkdown } = engine();
  const incoming = await apply.restoreRegistryFromArchive(upload, manifest, { logger: { error: () => check(false) } });
  same(rows(incoming).map(row => row.id).sort(), plan.repairIds);
  same(zoneSnapshots(incoming, before), job.zoneSnapshots);
  const zones = { terrariums: manifest.terrariums.map(({ id }) => ({ id, action: plan.expected[id] ? 'conflict' : 'create' })) };
  reviewRestoreZones(zones, rows(incoming), before);
  same(job.result.preview.terrariums.map(({ id, action }) => ({ id, action })), zones.terrariums);
  const references = new Set(zones.terrariums.filter(row => row.action === 'keep').map(row => row.id));
  const decisions = completedFiles(job, manifest, references);
  const proposal = apply.mergeRegistryForRestore(before, rows(incoming), job.mode, incoming.default_terrarium);
  same(proposal.created, job.result.terrariums_created);
  same(proposal.updated, job.result.terrariums_updated);
  check(published === Boolean(proposal.created.length || proposal.updated.length));
  if (job.mode === 'additive') check(zones.terrariums.every(row => row.action !== 'conflict'));
  const entries = historicalEntries(job, archive, rows(incoming), new Set(proposal.created), decisions, generateBaselineMarkdown);
  const canonical = canonicalRegistryFromPreparedPlan(proposal.registry, rows(incoming), { entries }, rows);
  same(job.restoredEpochs, preparedEpochs(entries, plan.repairIds));
  const reconstructed = makeRegistryPlan(before, canonical, plan.repairIds, rows);
  reconstructed.publication.completed = published;
  same(JSON.parse(JSON.stringify(reconstructed)), plan);
}

// A refused later Apply may have left an unrelated preview, and an unrelated
// restore can already have finished beside an old direct intent. Leave them alone.
async function unrelated(job, enclosures, upload) {
  if (job.status === 'applied') {
    check(job.result?.success === true && job.result.job_id === job.id && isValidRegistryPlan(job.registryPlan) &&
      job.registryPlan.repairIds.every(id => !enclosures.includes(id)));
    const published = Object.hasOwn(job, 'registryChange');
    jobFields(job, published ? [...ordinaryFields, 'registryPublication'] : ordinaryFields.filter(key => key !== 'registryChange'));
    check(job.size <= 512 * MiB && ['additive', 'overwrite'].includes(job.mode) && job.mode === job.result.mode &&
      job.error === null && Number.isSafeInteger(job.appliedAt) && job.appliedAt >= job.createdAt && Array.isArray(job.filesWritten));
    if (!published) {
      // The writer only records publication when a registry mutation ran.
      check(job.mode === 'additive' && !job.registryPlan.publication.completed &&
        job.registryPlan.repairIds.every(id => job.registryPlan.target[id].role === 'reference'));
      same(job.result.terrariums_created, []);
      same(job.result.terrariums_updated, []);
    } else {
      check(job.registryPlan.publication.completed && job.registryPublication?.completed === true);
      same(job.result.terrariums_created, job.registryChange.created);
      same(job.result.terrariums_updated, job.registryChange.updated);
    }
    return verifyCompletedPlan(job, upload, published);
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
      await unrelated(job, enclosures, fileAt(roots, upload));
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

// Reuse the writer's parsers and whole-ledger projections. An omitted roster
// has no recoverable membership information; never fill it from current notes.
function archivedCare(name, bytes) {
  const id = residentCareTerrarium(name);
  const weight = path.basename(name).startsWith('resident-weight');
  if (!isLedger(name)) return validateRestorePreferences(bytes, weight ? 'weight' : 'length');
  const { events } = weight ? readWeightEvents(bytes, { rejectLegacy: true }) : readLengthEvents(bytes);
  const project = weight ? projectResidentWeights : projectResidentLengths;
  project(events, id, null);
  return { id, subjects: new Set(events.map(event => event.resident_id)) };
}

async function verifyHistoricalContent(upload, manifest, limits, historical) {
  const expected = new Map(manifest.files.map(file => [file.path, file.sha256]));
  const ledgers = [];
  for await (const entry of iterateZipEntries(upload, { limits })) {
    const name = entry.name;
    if (name === 'backup-manifest.json') continue;
    const stream = await entry.openReadStream();
    const baseline = name.endsWith('/enclosure_baseline.json');
    const care = residentCareTerrarium(name);
    const content = baseline || care ? await buffer(stream) : stream;
    check(await sha256Hex(content) === expected.get(name) && expected.delete(name));
    if (baseline) {
      check(bioactiveState(parse(content)).valid);
      historical.set(name, content);
    } else if (care) {
      const ledger = archivedCare(name, content);
      if (ledger) ledgers.push(ledger);
    }
  }
  check(!expected.size);
  for (const { id, subjects } of ledgers) {
    const bytes = historical.get(`notes/${id}/enclosure_baseline.json`);
    if (!bytes || !subjects.size) continue;
    const value = parse(bytes);
    const residents = new Set((value.residents || [value.resident]).map(row => row?.id));
    for (const subject of subjects) check(residents.has(subject));
  }
}

async function source(upload, enclosures, direct, historical) {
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
      if (historical && file.path !== registryName) continue;
      const bytes = await readZipEntryBuffer(upload, file.path, { limits });
      check(digest(bytes) === file.sha256);
      const value = parse(bytes);
      if (file.path === registryName) same(value.terrariums.map(item => item.id).sort(), enclosures);
      else if (direct) check(value.schema_version === 2);
    }
  }
  // Active reconstruction checks these in buildRestorePreview. Completed
  // histories use the persisted Apply preview, so verify the upload here.
  if (historical) await verifyHistoricalContent(upload, manifest, limits, historical);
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

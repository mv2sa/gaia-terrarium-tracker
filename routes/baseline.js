'use strict';

const express = require('express');
const { randomUUID } = require('crypto');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { bioactiveState } = require('../lib/bioactive');
const { contextEpoch } = require('../lib/occupancy-authority');
const { checkBaselineRevision, readLegacySettings, assertReadableLegacyUpdate, submittedPhotoScores } = require('../lib/baseline-settings');
const { ARCADIA_DEMO_ACTIVE } = require('../lib/middleware/arcadia-scope-policy');

const REVISION = 'X-Baseline-Revision';
const revisionRequired = { code: 'BASELINE_REVISION_REQUIRED', error: 'Read the saved settings and send X-Baseline-Revision before updating.' };
const scheduleConflict = { code: 'BASELINE_SCHEDULE_AMBIGUOUS', error: 'Check the saved schedule for duplicate or missing row IDs before retrying.' };

// A flat baseline can show one interval for several original ON, intensity
// and OFF transitions. That display interval cannot authorize a binary timer.
// Keep this signal on the response only, outside the saved data and revision.
function hasCollapsedLighting(source, wire) {
  if (Array.isArray(source?.hardware)) return false;
  const raw = source?.schedules;
  const projected = wire?.schedules;
  return (Array.isArray(raw?.main_lights) && raw.main_lights.length !== projected?.main_lights?.length) ||
    (Array.isArray(raw?.uvb_lights?.timer) && raw.uvb_lights.timer.length !== projected?.uvb_lights?.timer?.length);
}

function setBaselineHeaders(res, revision, collapsedLighting) {
  res.setHeader(REVISION, revision);
  if (collapsedLighting) res.setHeader('X-Baseline-Hardware-Import', 'lighting-transitions');
}

function createBaselineRouter(deps) {
  const {
    fs,
    normalizeBaselineResidents,
    canonicalizeBaselineSchedules,
    writeBaselineFiles,
    attachEnclosureChangeLog,
    syncRegistryPrimaryResident,
    mutateRegistryDurably,
    logger,
    baselineService
  } = deps;
  const nullableEnabled = deps.capabilities?.nullable_wire_contract === true;
  const withBaselineMutationLock = deps.withBaselineMutationLock || withFileMutationLock;
  const router = (deps.createRouter || express.Router)();
  const assertLifecycleRepairClear = tPaths => typeof baselineService.assertRepairClear === 'function'
    ? baselineService.assertRepairClear(tPaths)
    : undefined;
  const isDemo = req => req.tPaths.demo === true || req[ARCADIA_DEMO_ACTIVE] === true;
  async function guardedCommit(req, baseline, commit) {
    if (isDemo(req) || typeof deps.smartPlugSync?.mutateBaseline !== 'function') return commit();
    const owner = typeof deps.authorizeSmartPlugOwner === 'function' && await deps.authorizeSmartPlugOwner(req) === true;
    return deps.smartPlugSync.mutateBaseline({ terrariumId: req.tPaths.terrariumId, baseline, owner }, commit);
  }
  function assignNewFanIds(req, data) {
    const rows = data.schedules?.ventilation?.timer;
    if (isDemo(req) || typeof deps.smartPlugTimingIdsEnabled !== 'function' ||
        deps.smartPlugTimingIdsEnabled(req) !== true || !Array.isArray(rows)) return data;
    return { ...data, schedules: { ...data.schedules, ventilation: { ...data.schedules.ventilation,
      timer: rows.map(row => row && typeof row === 'object' && (row.id == null || (typeof row.id === 'string' && row.id.trim() === ''))
        ? { ...row, id: randomUUID() } : row) } } };
  }

  async function careProfileMutation(req, res, operation, id) {
    const scope = req.query.terrarium;
    if (typeof scope !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(scope)) {
      return res.status(400).json({ error: 'An explicit terrarium is required.', code: 'TERRARIUM_SCOPE_REQUIRED' });
    }
    if (!req.tPaths || req.tPaths.terrariumId !== scope) return res.status(404).json({ error: 'Terrarium not found.', code: 'TERRARIUM_NOT_FOUND' });
    // Canonical actions already carry the saved epoch. Legacy confirmations
    // need the GET revision too: a display ID may be reused after a reload.
    const revision = req.get(REVISION);
    if (!revision && req.body?.context_epoch == null) return res.status(428).json(revisionRequired);
    try {
      return res.json(await baselineService.mutateCareProfile(req.tPaths, { operation, id, body: req.body, revision }));
    } catch (error) {
      const conflict = ['BASELINE_EPOCH_CONFLICT', 'FILE_LOCK_BUSY', 'LIFECYCLE_REPAIR_PENDING', 'LIFECYCLE_LOCK_BUSY', 'DEMO_WORKSPACE_STALE'].includes(error.code);
      const status = error.status || (conflict ? 409 : error.code === 'ENOENT' ? 404 : 503);
      const code = error.code?.startsWith('CARE_PROFILE_') || conflict || error.code === 'RESIDENT_CONTEXT_UNAVAILABLE'
        ? error.code : 'CARE_PROFILE_MUTATION_FAILED';
      return res.status(status).json({ error: 'Care profile could not be changed.', code, ...error.fields });
    }
  }

  router.delete('/api/care-profiles/:profileId', (req, res) => careProfileMutation(req, res, 'delete', req.params.profileId));
  router.delete('/api/residents/:residentId/care-profile', (req, res) => careProfileMutation(req, res, 'detach', req.params.residentId));
  function lifecycleFailure(res, err) {
    if (err?.code === 'LIFECYCLE_REPAIR_PENDING' || err?.code === 'LIFECYCLE_LOCK_BUSY') { res.status(409).json({ error: err.message, code: err.code, retryable: true }); return true; }
    if (err?.code?.startsWith('LIFECYCLE_')) { res.status(503).json({ error: err.message, code: err.code }); return true; }
    return false;
  }

  // Reference-score provenance comes only from the server-side score route. Settings posts carry
  // editable score fields, so accepting their attribution would let a client forge a provider tag.
  // Preserve existing normalized provenance only when the same resident still owns the same photo
  // slot; uploading/replacing/removing a photo clears the association until it is scored again.
  function preserveResidentScoreProvenance(nextBaseline, previousBaseline, submitted, stored) {
    const roster = Array.isArray(nextBaseline.residents);
    const rows = roster ? nextBaseline.residents : [nextBaseline.resident].filter(Boolean);
    const priorResidents = new Map((previousBaseline?.residents || []).map(resident => [resident.id, resident]));
    const originals = new Map((stored?.residents || []).map(resident => [resident.id, resident]));
    const primaryId = nextBaseline.primary_resident_id ?? nextBaseline.resident?.id;
    const edits = new Map((submitted?.residents || []).map(row => [row.id, row]));
    const preserve = (resident, alias) => {
      if (!Object.hasOwn(resident, 'reference_photo_scores')) return resident;
      // A complete roster echo can contain empty scores while its independent
      // alias retains a score that was never displayed. Trust only saved bytes.
      if (alias && alias.id === resident.id &&
          JSON.stringify(alias.reference_photo_scores) === JSON.stringify(resident.reference_photo_scores)) return resident;
      const prior = priorResidents.get(resident.id);
      // A sparse edit must not round-trip other slots through the display
      // projection. Only skip attribution checks for untouched saved records.
      const edit = submitted?.residents ? edits.get(resident.id) : resident.id === primaryId ? submitted?.resident : {};
      if (submitted && prior && edit && !Object.hasOwn(edit, 'reference_photo_scores')) return resident;
      return { ...resident, reference_photo_scores: submittedPhotoScores(prior, resident) };
    };
    const residents = rows.map(row => {
      // Compare historical records by their stored ID, not a generated display
      // ID. Keep server-held scores when the entire saved row was restored.
      if (submitted && row.reference_photo_scores && JSON.stringify(originals.get(row.id)) === JSON.stringify(row)) return row;
      return preserve(row);
    });
    if (!roster) return residents.length ? { ...nextBaseline, resident: residents[0] } : nextBaseline;
    // The versioned merge already reconciled the alias against its own raw
    // fields. Sanitize it without replacing it with the narrower roster row.
    const primary = submitted && nextBaseline.resident && nextBaseline.resident.id === primaryId
      ? preserve(nextBaseline.resident, stored?.resident)
      : residents.find(resident => resident.id === primaryId) || nextBaseline.resident;
    return { ...nextBaseline, residents, resident: primary };
  }

  function legacyWire(data) {
    if (data.schema_version !== undefined) return baselineService.authorityWire(data).data;
    return typeof baselineService.normalizeBaselineForWire === 'function'
      ? baselineService.normalizeBaselineForWire(data, canonicalizeBaselineSchedules)
      : normalizeBaselineResidents(canonicalizeBaselineSchedules(data));
  }

  function markdownOnly({ baselineJsonFile, baselineFile }) {
    // Only a regular legacy record and proven absence count. In particular,
    // a broken link, failed read or pending regeneration is not a fallback.
    try {
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
      if (!O_NOFOLLOW || !O_NONBLOCK || !fs.lstatSync(baselineFile).isFile()) return false;
      const fd = fs.openSync(baselineFile, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const opened = fs.fstatSync(fd);
        if (!opened.isFile() || fs.readSync(fd, Buffer.alloc(1), 0, 1, 0) !== Math.min(opened.size, 1)) return false;
        const current = fs.lstatSync(baselineFile);
        if (current.ino !== opened.ino || current.dev !== opened.dev || current.ctimeMs !== opened.ctimeMs) return false;
      } finally { fs.closeSync(fd); }
    } catch { return false; }
    return [baselineJsonFile, `${baselineFile}.regeneration-required`].every(file => {
      try { fs.lstatSync(file); return false; } catch (error) { return error.code === 'ENOENT'; }
    });
  }

  router.get('/api/baseline', (req, res) => {
    try {
      const value = nullableEnabled ? baselineService.authorityRead(req.tPaths, fs) : readLegacySettings(fs, req.tPaths.baselineJsonFile);
      const body = nullableEnabled ? value : legacyWire(value);
      const revision = nullableEnabled ? value.data.context_epoch ?? contextEpoch(value.data) : contextEpoch(value);
      setBaselineHeaders(res, revision, !nullableEnabled && hasCollapsedLighting(value, body));
      return res.json(body);
    } catch (err) {
      if (err?.code === scheduleConflict.code) return res.status(409).json(scheduleConflict);
      if (err?.code === 'RESIDENT_CONTEXT_AMBIGUOUS') return res.status(503).json({ outcome: 'ambiguous', data: null, code: err.code, reason: err.reason });
      if (err?.code === 'RESIDENT_CONTEXT_UNAVAILABLE') {
        if (err.reason === 'authority_unavailable' && markdownOnly(req.tPaths)) res.setHeader('X-Baseline-State', 'markdown-only');
        return res.status(503).json({ outcome: 'unavailable', data: null, code: err.code, reason: err.reason });
      }
      logger.error('Error fetching baseline:', err);
      res.status(500).json({ error: 'Failed to read baseline: ' + err.message });
    }
  });

  async function legacyMutation(req, data, revision) {
    const versioned = revision !== undefined;
    // Only a legacy caller explicitly supplying the initial roster can seed an absent file.
    const creation = !versioned && (Array.isArray(data.residents) || (data.resident && typeof data.resident === 'object' && !Array.isArray(data.resident)));
    const previous = readLegacySettings(fs, req.tPaths.baselineJsonFile, { creation });
    // Only ENOENT under the mutation lock admits a seed. A competing creator or a
    // canonical file behind the flat API must never supply the caller's revision.
    if (previous && !versioned) throw Object.assign(new Error(revisionRequired.error), { code: revisionRequired.code });
    if (previous?.schema_version !== undefined) {
      const merged = await authorityMutation(req, data, revision);
      return { ...merged, envelope: merged.envelope.data };
    }
    checkBaselineRevision(previous, revision);
    const candidate = baselineService.prepareLegacyBaselineMutation(previous || {}, data, canonicalizeBaselineSchedules,
      { terrariumId: req.tPaths.terrariumId, versioned });
    const priorWire = previous && legacyWire(previous);
    const prepared = data.residents || data.resident ? preserveResidentScoreProvenance(candidate, priorWire, versioned && data, previous) : candidate;
    const authority = attachEnclosureChangeLog(prepared, previous, new Date().toISOString());
    if (versioned) assertReadableLegacyUpdate(authority);
    const envelope = versioned ? legacyWire(authority) : authority;
    return { authority, envelope, primary: envelope.resident };
  }

  async function authorityMutation(req, data, revision) {
    await assertLifecycleRepairClear(req.tPaths);
    const merged = baselineService.mergeAuthority(req.tPaths, fs, data, new Date(), revision);
    const { primary_resident_id: id, residents } = merged.authority;
    return { ...merged, primary: id ? residents.find(r => r.id === id) : null };
  }
  const prepareMutation = nullableEnabled ? authorityMutation : legacyMutation;

  router.post('/api/baseline', async (req, res) => {
    const BASELINE_JSON_FILE = req.tPaths.baselineJsonFile;
    let data = req.body;
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) {
      return res.status(400).json({ error: 'Data is required' });
    }
    if (!bioactiveState(data).valid) return res.status(400).json({ error: 'Bioactive must be a boolean.', code: 'BASELINE_BIOACTIVE_INVALID' });
    const revision = req.get(REVISION);
    if (!revision && (nullableEnabled || revision === '' || req.get('Sec-Fetch-Mode') || req.get('Origin'))) return res.status(428).json(revisionRequired);
    data = assignNewFanIds(req, data);

    try {
      let result;
      const save = () => withBaselineMutationLock(`${BASELINE_JSON_FILE}.mutation-lock`, async () => {
        const { authority, envelope, primary } = await prepareMutation(req, data, revision);
        let markdownStatus = 'current';
        await guardedCommit(req, authority, () => {
          if (!nullableEnabled && !fs.existsSync(req.tPaths.notesDir)) fs.mkdirSync(req.tPaths.notesDir, { recursive: true });
          try {
            writeBaselineFiles(req.tPaths, authority, { lockHeld: true, ...(nullableEnabled ? { authority: true } : { prepared: true }) });
          } catch (writeError) {
            if (writeError.authoritativeCommitted !== true) throw writeError;
            logger.error('[baseline] Baseline Markdown regeneration is required:', writeError);
            markdownStatus = 'regeneration_required';
          }
        });
        if (!isDemo(req)) await publishResidentAlias(req.tPaths, primary);
        result = { envelope, markdownStatus, revision: contextEpoch(authority),
          collapsedLighting: !nullableEnabled && hasCollapsedLighting(authority, envelope) };
      });
      if (req.tPaths.demo === true) await baselineService.withDemoBaseline(req.tPaths, save);
      else await save();
      setBaselineHeaders(res, result.revision, result.collapsedLighting);
      res.json(nullableEnabled ? { ...result.envelope, ok: true, ...(result.markdownStatus === 'current' ? {} : { baseline_markdown_status: result.markdownStatus }) }
        : { ok: true, baseline: result.envelope, baseline_markdown_status: result.markdownStatus });
    } catch (err) {
      if (err?.code === 'DEMO_WORKSPACE_STALE') {
        return res.status(409).json({ code: err.code, error: 'The workspace changed. Reload before saving.' });
      }
      if (err?.code?.startsWith('SMART_PLUG_SYNC_')) {
        const status = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 ? err.status : 409;
        return res.status(status).json({ error: 'Smart plug synchronization does not permit this baseline change.', code: err.code });
      }
      if (lifecycleFailure(res, err)) return;
      if (err?.code === revisionRequired.code) return res.status(428).json(revisionRequired);
      if (err?.code === scheduleConflict.code) return res.status(409).json(scheduleConflict);
      if (err?.code === 'BASELINE_EPOCH_CONFLICT') return res.status(409).json({ outcome: 'conflict', code: err.code, data: null });
      if (err?.code === 'BASELINE_TOPOLOGY_CONFLICT') return res.status(409).json({ outcome: 'conflict', data: null, code: err.code, reason: err.reason });
      if (err?.code === 'RESIDENT_CONTEXT_AMBIGUOUS') return res.status(503).json({ outcome: 'ambiguous', data: null, code: err.code, reason: err.reason });
      if (err?.code === 'RESIDENT_CONTEXT_UNAVAILABLE') return res.status(503).json({ outcome: 'unavailable', data: null, code: err.code, reason: err.reason });
      if (err?.status === 400 && err?.code) return res.status(400).json({ error: err.message, code: err.code, field: err.field });
      if (/at most \d+ active residents/i.test(err.message || '')) {
        return res.status(400).json({ error: err.message });
      }
      logger.error('Error saving baseline:', err);
      res.status(500).json({ error: 'Failed to save baseline: ' + err.message });
    }
  });

  async function publishResidentAlias(tPaths, resident) {
    if (typeof mutateRegistryDurably !== 'function') return syncRegistryPrimaryResident(tPaths, resident);
    return mutateRegistryDurably(current => {
      const terrariums = current.terrariums.map(item => {
        if (!item || item.id !== tPaths.terrariumId) return item;
        const next = { ...item };
        if (resident) { next.resident = resident.name; next.species = resident.species; }
        else { delete next.resident; delete next.species; }
        return next;
      });
      const updated = terrariums.find(item => item?.id === tPaths.terrariumId);
      return { registry: { ...current, terrariums }, publish: (_registry, add) => add(updated) };
    });
  }
  return router;
}

module.exports = { createBaselineRouter };

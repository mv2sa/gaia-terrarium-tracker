'use strict';

const express = require('express');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');
const { bioactiveState, mergeBaselineInventory } = require('../lib/bioactive');

function createBaselineRouter(deps) {
  const {
    fs,
    normalizeBaselineResidents,
    canonicalizeBaselineSchedules,
    emptyBaseline,
    sanitizeEnvironmentTargets,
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

  async function careProfileMutation(req, res, operation, id) {
    const scope = req.query.terrarium;
    if (typeof scope !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(scope)) {
      return res.status(400).json({ error: 'An explicit terrarium is required.', code: 'TERRARIUM_SCOPE_REQUIRED' });
    }
    if (!req.tPaths || req.tPaths.terrariumId !== scope) return res.status(404).json({ error: 'Terrarium not found.', code: 'TERRARIUM_NOT_FOUND' });
    try {
      return res.json(await baselineService.mutateCareProfile(req.tPaths, { operation, id, body: req.body }));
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
  function preserveResidentScoreProvenance(nextBaseline, previousBaseline) {
    const priorResidents = new Map((previousBaseline?.residents || []).map(resident => [resident.id, resident]));
    const residents = (nextBaseline.residents || []).map(resident => {
      const prior = priorResidents.get(resident.id);
      const priorScores = prior?.reference_photo_scores || {};
      const nextScores = resident.reference_photo_scores || {};
      const scores = {};
      for (const [slot, score] of Object.entries(nextScores)) {
        const scoreOnly = { ...(score || {}) };
        delete scoreOnly.generation_source;
        delete scoreOnly.oracle_provider;
        delete scoreOnly.safety_outcome;
        delete scoreOnly.cached;
        delete scoreOnly.demo;
        const sameProfile = prior && slot === 'profile' && resident.photo && resident.photo === prior.photo;
        const sameReference = prior && slot !== 'profile' && resident.reference_photos?.[slot] && resident.reference_photos[slot] === prior.reference_photos?.[slot];
        const provenance = priorScores[slot] && {
          generation_source: priorScores[slot].generation_source,
          oracle_provider: priorScores[slot].oracle_provider,
          safety_outcome: priorScores[slot].safety_outcome,
          recognition_namespace: priorScores[slot].recognition_namespace
        };
        scores[slot] = (sameProfile || sameReference) && provenance
          ? { ...scoreOnly, ...Object.fromEntries(Object.entries(provenance).filter(([, value]) => value !== undefined)) }
          : scoreOnly;
      }
      return { ...resident, reference_photo_scores: scores };
    });
    const primary = residents.find(resident => resident.id === nextBaseline.primary_resident_id) || nextBaseline.resident;
    return { ...nextBaseline, residents, resident: primary };
  }

  router.get('/api/baseline', (req, res) => {
    const BASELINE_JSON_FILE = req.tPaths.baselineJsonFile;
    try {
      if (nullableEnabled) return res.json(baselineService.authorityRead(req.tPaths, fs));
      if (fs.existsSync(BASELINE_JSON_FILE)) {
        const data = fs.readFileSync(BASELINE_JSON_FILE, 'utf8');
        return res.json(normalizeBaselineResidents(canonicalizeBaselineSchedules(JSON.parse(data))));
      }
      return res.json(emptyBaseline());
    } catch (err) {
      if (err?.code === 'RESIDENT_CONTEXT_AMBIGUOUS') return res.status(503).json({ outcome: 'ambiguous', data: null, code: err.code, reason: err.reason });
      if (err?.code === 'RESIDENT_CONTEXT_UNAVAILABLE') return res.status(503).json({ outcome: 'unavailable', data: null, code: err.code, reason: err.reason });
      logger.error('Error fetching baseline:', err);
      res.status(500).json({ error: 'Failed to read baseline: ' + err.message });
    }
  });

  router.post('/api/baseline', async (req, res) => {
    const BASELINE_JSON_FILE = req.tPaths.baselineJsonFile;
    const data = req.body;
    if (!data) {
      return res.status(400).json({ error: 'Data is required' });
    }
    if (!bioactiveState(data).valid) return res.status(400).json({ error: 'Bioactive must be a boolean.', code: 'BASELINE_BIOACTIVE_INVALID' });

    try {
      let responseBaseline;
      let markdownStatus = 'current';
      await withBaselineMutationLock(`${BASELINE_JSON_FILE}.mutation-lock`, async () => {
      if (nullableEnabled) await assertLifecycleRepairClear(req.tPaths);
      if (nullableEnabled) {
        const sanitized = {
          ...data,
          enclosure: deps.normalizeBaselineEnclosure(data.enclosure),
          environment_targets: sanitizeEnvironmentTargets(data.environment_targets || {})
        };
        const merged = baselineService.mergeAuthority(req.tPaths, fs, sanitized, new Date());
        responseBaseline = merged.envelope;
        writeBaselineFiles(req.tPaths, merged.authority, { lockHeld: true, authority: true });
        await publishResidentAlias(req.tPaths, merged.authority.primary_resident_id ? merged.authority.residents.find(r => r.id === merged.authority.primary_resident_id) : null);
        return;
      }
      let previousBaseline = null;
      if (fs.existsSync(BASELINE_JSON_FILE)) {
        try {
          previousBaseline = JSON.parse(fs.readFileSync(BASELINE_JSON_FILE, 'utf8'));
        } catch (err) {
          logger.error('[baseline] Failed to read previous baseline for change log:', err);
        }
      }
      const now = new Date();
      if (previousBaseline && !bioactiveState(previousBaseline).valid) throw Object.assign(new Error('Invalid Bioactive flag'), { code: 'RESIDENT_CONTEXT_UNAVAILABLE', reason: 'invalid_bioactive' });
      const inventoryMerged = mergeBaselineInventory(previousBaseline || {}, data);
      const sanitizedData = {
        ...data,
        environment_targets: sanitizeEnvironmentTargets(data.environment_targets || {})
      };
      if (previousBaseline) {
        if (!Object.prototype.hasOwnProperty.call(data, 'soil') && previousBaseline.soil) {
          sanitizedData.soil = previousBaseline.soil;
        } else if (Object.prototype.hasOwnProperty.call(data, 'soil')) {
          sanitizedData.soil = inventoryMerged.soil;
        }
        if (!Object.prototype.hasOwnProperty.call(data, 'plants') && previousBaseline.plants) {
          sanitizedData.plants = previousBaseline.plants;
        } else if (Object.prototype.hasOwnProperty.call(data, 'plants')) {
          sanitizedData.plants = inventoryMerged.plants;
        }
        if (!Object.prototype.hasOwnProperty.call(data, 'cleanup_crew') && previousBaseline.cleanup_crew) {
          sanitizedData.cleanup_crew = previousBaseline.cleanup_crew;
        } else if (Object.prototype.hasOwnProperty.call(data, 'cleanup_crew')) {
          sanitizedData.cleanup_crew = inventoryMerged.cleanup_crew;
        }
        if (!Object.prototype.hasOwnProperty.call(data, 'bioactive') && Object.prototype.hasOwnProperty.call(previousBaseline, 'bioactive')) {
          sanitizedData.bioactive = previousBaseline.bioactive;
        }
        for (const key of Object.keys(previousBaseline)) {
          if (!Object.prototype.hasOwnProperty.call(sanitizedData, key) &&
              !['resident', 'residents', 'primary_resident_id', 'care_profiles', 'care_sheet', 'schedules', 'enclosure', 'general_instructions', 'environment_targets', 'enclosure_change_log', 'schema_version', 'installation_timezone', 'periods', 'provenance', 'context_epoch'].includes(key)) {
            sanitizedData[key] = previousBaseline[key];
          }
        }
      }
      const canonicalData = normalizeBaselineResidents(canonicalizeBaselineSchedules(sanitizedData), { enforceActiveLimit: true });
      const previousForChangeLog = previousBaseline
        ? normalizeBaselineResidents(canonicalizeBaselineSchedules(previousBaseline))
        : null;
      const provenancePreserved = preserveResidentScoreProvenance(canonicalData, previousForChangeLog);
      const dataToSave = attachEnclosureChangeLog(provenancePreserved, previousForChangeLog, now.toISOString());
      responseBaseline = dataToSave;

      if (!fs.existsSync(req.tPaths.notesDir)) {
        fs.mkdirSync(req.tPaths.notesDir, { recursive: true });
      }

      try {
        writeBaselineFiles(req.tPaths, dataToSave, { lockHeld: true });
      } catch (writeError) {
        if (writeError.authoritativeCommitted !== true) throw writeError;
        logger.error('[baseline] Baseline Markdown regeneration is required:', writeError);
        markdownStatus = 'regeneration_required';
      }
      await publishResidentAlias(req.tPaths, dataToSave.resident);

      logger.log('[baseline] Enclosure baseline JSON and TXT synchronized successfully');

      });

      res.json(nullableEnabled ? { ...responseBaseline, ok: true } : { ok: true, baseline: responseBaseline, baseline_markdown_status: markdownStatus });
    } catch (err) {
      if (lifecycleFailure(res, err)) return;
      if (err?.code === 'BASELINE_TOPOLOGY_CONFLICT') return res.status(409).json({ outcome: 'conflict', data: null, code: err.code, reason: err.reason });
      if (err?.code === 'RESIDENT_CONTEXT_AMBIGUOUS') return res.status(503).json({ outcome: 'ambiguous', data: null, code: err.code, reason: err.reason });
      if (err?.code === 'RESIDENT_CONTEXT_UNAVAILABLE') return res.status(503).json({ outcome: 'unavailable', data: null, code: err.code, reason: err.reason });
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

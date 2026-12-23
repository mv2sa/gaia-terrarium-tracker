'use strict';

const {
  cameraConfigurationValidation
} = require('../camera-filename');
const { migrateLegacyOccupancy } = require('../occupancy-authority');
const { readBaselineText } = require('../baseline-settings');
const { withFileMutationLock } = require('../fs-mutation-lock');

function createTerrariumsService(deps) {
  const {
    fs,
    path,
    notesDir,
    loadRegistry,
    mutateRegistryDurablySync,
    getRegistryTerrariums,
    isReferenceZone,
    findPreservedTerrariumByName,
    slugifyTerrariumId,
    isReservedOperationalRootName,
    reservedTerrariumIds,
    referenceRole,
    terrariumDataExistsOnDisk,
    readTerrariumManifest,
    singleEmojiPattern,
    terrariumThemes,
    terrariumThemeError,
    getTerrariumPaths,
    buildSeedBaseline,
    writeBaselineFiles,
    getTerrariumTimelapseOutputDir,
    renderStates,
    isDemoTerrariumId = () => false,
    getDemoTerrariumForSession = () => null,
    logger
  } = deps;
  const residentlessEnabled = deps.evergreenCutover?.residentless_creation === true;
  const authorityCutoverEnabled = deps.evergreenCutover?.baseline_migration === true;
  const residentlessPublication = deps.residentlessPublication;

  function cameraFailure(code) {
    const busy = code === 'CAMERA_BUSY';
    if (code === 'CAMERA_REVIEW_REQUIRED') return { status: 409, body: {
      code, error: 'An Owner must review the stored camera settings for this enclosure before continuing.'
    } };
    if (code === 'CAMERA_RECOVERY_REQUIRED') return { status: 503, body: {
      code, error: 'Removal could not be verified. Check the enclosure list and live camera storage before retrying.'
    } };
    return { status: busy ? 409 : 503, body: {
      code: busy ? 'CAMERA_BUSY' : 'CAMERA_RETIREMENT_FAILED', retryable: true,
      error: busy ? 'A camera update is in progress. Try again when it finishes.'
        : 'Could not clear the live camera configuration. Check camera storage and try again.'
    } };
  }

  // Creation happens before the new id is visible to the registry resolver.  Never use
  // getTerrariumPaths here: its unresolved-id fallback is allowed for legacy callers, but
  // would make a pending creation target the current/default terrarium.
  function pendingTerrariumPaths(id, terrarium) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id)) {
      throw new Error('Invalid terrarium id for pending creation');
    }
    const root = path.resolve(notesDir);
    const directory = path.join(notesDir, id);
    const resolvedDirectory = path.resolve(directory);
    const relative = path.relative(root, resolvedDirectory);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('Pending terrarium path escapes notes directory');
    }
    return {
      terrariumId: id,
      terrarium,
      notesDir: directory,
      configFile: path.join(directory, 'config.json'),
      baselineFile: path.join(directory, 'enclosure_baseline.txt'),
      baselineJsonFile: path.join(directory, 'enclosure_baseline.json')
    };
  }

  function residentlessRequest(body) {
    const requestBody = Object(body);
    const requested = requestBody.occupancy === 'residentless';
    if (!residentlessEnabled || !requested) return null;
    const identityFields = ['resident', 'species', 'gender', 'gender_confirmed', 'diet', 'careSheet', 'generalInstructions', 'origin', 'dob', 'dob_confirmed'];
    const error = identityFields.some(key => Object.prototype.hasOwnProperty.call(requestBody, key))
      ? { status: 400, body: { error: 'Resident-less creation cannot include resident identity fields' } } : null;
    return { requestBody, requested, error };
  }

  function registryWithTerrarium(current, terrarium, items) {
    const animal = !isReferenceZone(terrarium);
    const hasAnimal = getRegistryTerrariums(current).some(item => !isReferenceZone(item));
    let defaultId = current.default_terrarium || null;
    if (animal && (!hasAnimal || !defaultId || isReferenceZone(defaultId))) defaultId = terrarium.id;
    return { ...current, default_terrarium: defaultId, terrariums: [...items, terrarium] };
  }

  async function publishCreatedTerrarium({ residentlessRequested, newTerrarium, registry, requestBody, restoredData }) {
    const { id } = newTerrarium;
    if (residentlessRequested) {
      if (!residentlessPublication) throw new Error('Resident-less creation publisher is unavailable');
      if (typeof deps.mutateRegistryDurably !== 'function') throw new Error('Resident-less durable registry mutator is unavailable');
      const updatedRegistry = registryWithTerrarium(registry, newTerrarium, registry.terrariums);
      await residentlessPublication.publish({ id, terrarium: newTerrarium, registry: updatedRegistry, baseline: residentlessPublication.emptyAuthority(deps.installationTimezone || 'UTC') });
      return updatedRegistry;
    }
    const preparePublication = prepareOccupiedBaseline(id, newTerrarium, requestBody, restoredData);
    return mutateRegistryDurablySync(current => {
      const items = Array.isArray(current.terrariums) ? current.terrariums : [];
      if (items.some(item => item && item.id === id)) throw Object.assign(new Error(`A terrarium with id "${id}" already exists`), { code: 'REGISTRY_CAS_MISMATCH', retryable: true });
      const next = registryWithTerrarium(current, newTerrarium, items);
      const cameraError = cameraConfigurationValidation(items, next.terrariums);
      if (cameraError) throw Object.assign(new Error(cameraError.body.error), { code: cameraError.body.code, retryable: true });
      return { registry: next, ...preparePublication() };
    });
  }

  function seedInitialBaseline(newTerrarium, requestBody, restoredData) {
    const seededBaseline = buildSeedBaseline({
      residentName: newTerrarium.resident || '', species: newTerrarium.species || '',
      gender: requestBody.gender, gender_confirmed: requestBody.gender_confirmed,
      origin: requestBody.origin, dob: requestBody.dob, dob_confirmed: requestBody.dob_confirmed,
      diet: requestBody.diet, careSheet: requestBody.careSheet, generalInstructions: requestBody.generalInstructions
    });
    if (!restoredData) seededBaseline.bioactive = false;
    return seededBaseline;
  }

  function readPendingBaseline(file) {
    try { return readBaselineText(fs, file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }

  function prepareOccupiedBaseline(id, newTerrarium, requestBody, restoredData) {
    const paths = pendingTerrariumPaths(id, newTerrarium);
    const snapshot = readPendingBaseline(paths.baselineJsonFile);
    const existing = snapshot != null;
    const baseline = existing ? JSON.parse(snapshot) : seedInitialBaseline(newTerrarium, requestBody, restoredData);
    if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) throw new Error('Invalid preserved baseline');
    const prepared = authorityCutoverEnabled ? migrateLegacyOccupancy({
      baseline, installationTimezone: deps.installationTimezone || 'UTC', migrationInstant: new Date().toISOString()
    }) : baseline;
    return () => {
      if (snapshot !== readPendingBaseline(paths.baselineJsonFile) || (!restoredData && terrariumDataExistsOnDisk(id))) {
        throw Object.assign(new Error('Terrarium data changed before creation.'), { code: 'REGISTRY_CAS_MISMATCH' });
      }
      if (!existing && !restoredData) {
        const occupiedCreation = writeBaselineFiles(paths, prepared, { authority: authorityCutoverEnabled, forCreationJournal: true });
        return { occupiedCreation };
      }
      if (!existing || authorityCutoverEnabled) {
        try { writeBaselineFiles(paths, prepared, { authority: authorityCutoverEnabled }); }
        catch (error) {
          if (error.authoritativeCommitted !== true) throw error;
          logger.error('[terrariums] Baseline Markdown regeneration is required:', error);
        }
      }
      return { publish: (_, publishManifest) => publishManifest(newTerrarium) };
    };
  }

  // Older registries can identify the Room Reference by reserved ID alone.
  // Project the same public role on reads and writes without changing storage.
  function publicTerrariums(registry) {
    return getRegistryTerrariums(registry).map(item =>
      referenceRole && isReferenceZone(item) ? { ...item, role: referenceRole } : item);
  }

  function registryPayload(sessionId) {
    try {
      const demoTerrarium = getDemoTerrariumForSession(sessionId);
      // Trusted session workspace resolution is authority, not an ID prefix. Demo
      // projection never reads or merges the real registry, even on identifier collision.
      if (demoTerrarium) return { body: { scope: 'demo', default_terrarium: demoTerrarium.id,
        terrariums: [{ ...demoTerrarium, demo: true }], needs_setup: false } };
      // Strict mode preserves the distinction between a first-run missing file and an
      // unreadable/corrupt registry. Do not preflight with existsSync: it also returns false
      // for permission and path errors.
      const registry = loadRegistry({ strict: true });
      const terrariums = publicTerrariums(registry);
      return {
        body: {
          ...registry,
          default_terrarium: registry.default_terrarium || null,
          terrariums,
          needs_setup: terrariums.filter(t => !isReferenceZone(t)).length === 0
        }
      };
    } catch (err) {
      logger.error('Failed to load terrarium registry:', err);
      return { status: 500, body: { error: 'Terrarium registry is unavailable', code: 'REGISTRY_UNAVAILABLE' } };
    }
  }

  function resolveValidatedTerrariumIdentity({
    name, requestedId, preservedByName, existingRegistryItems
  }) {
    if (!name) return { error: { status: 400, body: { error: 'Terrarium name is required' } } };
    const id = preservedByName ? preservedByName.id : (requestedId ? slugifyTerrariumId(requestedId) : slugifyTerrariumId(name));
    if (!id) return { error: { status: 400, body: { error: 'Terrarium name must contain letters or numbers to build an identifier' } } };
    if (isDemoTerrariumId(id)) {
      return { error: { status: 400, body: { error: `"${id}" collides with the reserved Demo Mode id prefix and cannot be used as a terrarium id` } } };
    }
    if (isReservedOperationalRootName(id) || id === 'auth') {
      return { error: { status: 400, body: { error: `"${id}" is reserved for app operations and cannot be used as a terrarium id` } } };
    }
    if (existingRegistryItems.some(t => t && t.id === id)) {
      return { error: { status: 409, body: { error: `A terrarium with id "${id}" already exists` } } };
    }
    if (reservedTerrariumIds.has(id) && !(preservedByName && preservedByName.role === referenceRole)) {
      return { error: { status: 400, body: { error: `"${id}" is a reserved Room Reference id` } } };
    }
    return { id };
  }

  function constructNewTerrariumEntry({
    id, name, requestBody, restoredManifest, nameMatchesManifest, residentlessRequested
  }) {
    if (restoredManifest && nameMatchesManifest) {
      return { newTerrarium: { ...restoredManifest, id, name } };
    }
    const hasIcon = Object.prototype.hasOwnProperty.call(requestBody, 'icon');
    const icon = typeof requestBody.icon === 'string' ? requestBody.icon.trim() : '';
    if (icon && !singleEmojiPattern.test(icon)) return { error: { status: 400, body: { error: 'Terrarium icon must be a single emoji' } } };

    const theme = typeof requestBody.theme === 'string' && requestBody.theme.trim() ? requestBody.theme.trim() : 'tropical';
    if (!terrariumThemes.has(theme)) return { error: { status: 400, body: { error: terrariumThemeError } } };

    const species = typeof requestBody.species === 'string' ? requestBody.species.trim() : '';
    if (!species && !(residentlessEnabled && residentlessRequested)) return { error: { status: 400, body: { error: 'Resident species is required' } } };

    const hasCamera = requestBody.hasCamera === true;
    const hasSensors = requestBody.hasSensors === true;
    const resident = typeof requestBody.resident === 'string' ? requestBody.resident.trim() : '';
    const cameraPrefix = typeof requestBody.cameraPrefix === 'string' ? requestBody.cameraPrefix.trim() : '';
    const newTerrarium = (residentlessEnabled && residentlessRequested) ? {
      id, name, theme, has_camera: hasCamera, has_sensors: hasSensors,
      ...(hasIcon && icon ? { icon } : {})
    } : {
      id,
      name,
      theme,
      has_camera: hasCamera,
      has_sensors: hasSensors,
      ...(resident ? { resident } : {}),
      species,
      ...(cameraPrefix ? { camera_prefix: cameraPrefix } : {}),
      ...(hasIcon && icon ? { icon } : {})
    };
    return { newTerrarium };
  }

  async function createTerrarium(body) {
    const parsedResidentless = residentlessRequest(body);
    const requestBody = parsedResidentless?.requestBody || Object(body);
    const residentlessRequested = parsedResidentless?.requested === true;
    try {
      if (parsedResidentless?.error) return parsedResidentless.error;
      const registry = loadRegistry({ strict: true });
      const existingRegistryItems = Array.isArray(registry.terrariums) ? registry.terrariums : [];
      const name = typeof requestBody.name === 'string' ? requestBody.name.trim() : '';
      const preservedByName = findPreservedTerrariumByName(name, existingRegistryItems);
      const requestedId = typeof requestBody.id === 'string' ? requestBody.id.trim() : '';

      const identity = resolveValidatedTerrariumIdentity({
        name, requestedId, preservedByName, existingRegistryItems
      });
      if (identity.error) return identity.error;
      const id = identity.id;

      const restoredManifest = preservedByName || readTerrariumManifest(id);
      const nameMatchesManifest = !!restoredManifest && typeof restoredManifest.name === 'string'
        && restoredManifest.name.trim().toLowerCase() === name.trim().toLowerCase();
      const restoredData = !!preservedByName || terrariumDataExistsOnDisk(id);
      if (residentlessEnabled && residentlessRequested && restoredData) return { status: 409, body: { error: 'Existing terrarium data cannot be reclassified as resident-less' } };

      const constructed = constructNewTerrariumEntry({
        id, name, requestBody, restoredManifest, nameMatchesManifest, residentlessRequested
      });
      if (constructed.error) return constructed.error;
      const newTerrarium = constructed.newTerrarium;

      const cameraValidation = cameraConfigurationValidation(existingRegistryItems, [...existingRegistryItems, newTerrarium]);
      if (cameraValidation) return cameraValidation;
      // Legacy removals could leave an orphaned camera outside the preserved data directory.
      try { deps.cameraRetirement?.assertVacant(id); }
      catch (error) { return cameraFailure(error.code); }
      const committedRegistry = await publishCreatedTerrarium({
        residentlessRequested, newTerrarium, registry, restoredData,
        // A preserved identity must never inherit the wizard's unrelated resident details.
        requestBody: nameMatchesManifest ? {} : requestBody
      });

      return {
        status: 201,
        body: {
          ...committedRegistry,
          created: id,
          restoredData,
          terrariums: publicTerrariums(committedRegistry)
        }
      };
    } catch (err) {
      if (err.code === 'CAMERA_REVIEW_REQUIRED') return cameraFailure(err.code);
      logger.error('Failed to create terrarium:', err);
      if (err.code === 'REGISTRY_CAS_MISMATCH') return { status: 409, body: { error: err.message, code: err.code, retryable: true } };
      if (err.code === 'REGISTRY_PUBLICATION_PENDING') return { status: 503, body: {
        code: err.code, error: 'The enclosure list is pending recovery. Check it before trying again.'
      } };
      return { status: 500, body: { error: 'Failed to create terrarium: ' + err.message } };
    }
  }

  function updateTerrarium(id, body) {
    const requestBody = Object(body);
    try {
      const registry = loadRegistry({ strict: true });
      const terrariums = getRegistryTerrariums(registry);
      const index = terrariums.findIndex(t => t.id === id);
      if (index === -1) return { status: 404, body: { error: 'Terrarium not found' } };

      const hasName = Object.hasOwn(requestBody, 'name');
      const name = typeof requestBody.name === 'string' ? requestBody.name.trim() : '';
      const hasIcon = Object.prototype.hasOwnProperty.call(requestBody, 'icon');
      const icon = typeof requestBody.icon === 'string' ? requestBody.icon.trim() : '';
      const theme = typeof requestBody.theme === 'string' ? requestBody.theme.trim() : (terrariums[index].theme || 'tropical');
      const hasCameraPrefix = Object.prototype.hasOwnProperty.call(requestBody, 'cameraPrefix');
      const cameraPrefix = typeof requestBody.cameraPrefix === 'string' ? requestBody.cameraPrefix.trim() : '';
      if (hasName && !name) return { status: 400, body: { error: 'Terrarium name is required' } };
      if (!hasName && !['theme', 'cameraPrefix', 'icon', 'hasCamera', 'hasSensors'].some(key => Object.hasOwn(requestBody, key))) {
        return { status: 400, body: { error: 'Choose a dashboard setting to update.' } };
      }
      if (icon && !singleEmojiPattern.test(icon)) return { status: 400, body: { error: 'Terrarium icon must be a single emoji' } };
      if (!terrariumThemes.has(theme)) return { status: 400, body: { error: terrariumThemeError } };

      const updatedTerrarium = {
        ...terrariums[index],
        ...(hasName ? { name } : {}),
        theme,
        ...(hasIcon ? (icon ? { icon } : { icon: undefined }) : {}),
        ...(hasCameraPrefix ? (cameraPrefix ? { camera_prefix: cameraPrefix } : { camera_prefix: undefined }) : {})
      };
      if (hasIcon && !icon) delete updatedTerrarium.icon;
      if (hasCameraPrefix && !cameraPrefix) delete updatedTerrarium.camera_prefix;
      if (typeof requestBody.hasCamera === 'boolean') updatedTerrarium.has_camera = requestBody.hasCamera;
      if (typeof requestBody.hasSensors === 'boolean') updatedTerrarium.has_sensors = requestBody.hasSensors;

      const nextRegistryItems = (Array.isArray(registry.terrariums) ? registry.terrariums : []).map(t =>
        t && t.id === id ? updatedTerrarium : t
      );
      const cameraValidation = cameraConfigurationValidation(registry.terrariums, nextRegistryItems);
      if (cameraValidation) return cameraValidation;
      if (typeof mutateRegistryDurablySync !== 'function') throw new Error('Durable registry mutator is unavailable');
      const committedRegistry = mutateRegistryDurablySync(current => {
          const currentTerrariums = Array.isArray(current.terrariums) ? current.terrariums : [];
          const currentIndex = currentTerrariums.findIndex(t => t && t.id === id);
          if (currentIndex === -1) throw Object.assign(new Error('Terrarium changed before update.'), { code: 'REGISTRY_CAS_MISMATCH', retryable: true });
          const currentTerrarium = { ...currentTerrariums[currentIndex] };
           // Preserve omitted fields from the locked registry, including a
           // name committed after the browser's last recovery read.
           if (hasName) currentTerrarium.name = name;
           if (hasIcon) { if (icon) currentTerrarium.icon = icon; else delete currentTerrarium.icon; }
           if (Object.prototype.hasOwnProperty.call(requestBody, 'theme') || !currentTerrarium.theme) currentTerrarium.theme = theme;
           if (typeof requestBody.hasCamera === 'boolean') currentTerrarium.has_camera = requestBody.hasCamera;
           if (typeof requestBody.hasSensors === 'boolean') currentTerrarium.has_sensors = requestBody.hasSensors;
           if (hasCameraPrefix) { if (cameraPrefix) currentTerrarium.camera_prefix = cameraPrefix; else delete currentTerrarium.camera_prefix; }
          const items = currentTerrariums.map(t => t && t.id === id ? currentTerrarium : t);
          const validation = cameraConfigurationValidation(currentTerrariums, items);
          if (validation) { const error = new Error(validation.body.error); error.code = validation.body.code; throw error; }
          return { registry: { ...current, terrariums: items }, publish: (_, publishManifest) => publishManifest(currentTerrarium) };
        });

      return { body: { ...committedRegistry, terrariums: publicTerrariums(committedRegistry) } };
    } catch (err) {
      logger.error('Failed to update terrarium registry:', err);
      if (err.code === 'REGISTRY_CAS_MISMATCH') return { status: 409, body: { error: err.message, code: err.code, retryable: true } };
      return { status: 500, body: { error: 'Failed to update registry: ' + err.message } };
    }
  }

  function deleteTerrarium(terrariumId, body) {
    const requestBody = Object(body);
    let camera;
    try {
      const registry = loadRegistry({ strict: true });
      const terrariums = getRegistryTerrariums(registry);
      const terrarium = terrariums.find(t => t.id === terrariumId);
      if (!terrarium) return { status: 404, body: { error: 'Terrarium not found' } };

      const animalTerrariums = terrariums.filter(t => !isReferenceZone(t));
      if (!isReferenceZone(terrarium) && animalTerrariums.length <= 1) {
        return { status: 400, body: { error: 'At least one terrarium must remain configured' } };
      }

      // The render owns its output directory from admission through final staging cleanup.
      const render = renderStates.get(terrariumId);
      if (render?.renderActive || render?.status === 'rendering' || render?.errorCode === 'TIMELAPSE_CLEANUP_PENDING') {
        return { status: 409, body: { code: 'TIMELAPSE_BUSY', retryable: true,
          error: 'Finish or cancel the timelapse and resolve any pending cleanup in Timelapse & Capture before removing this enclosure.' } };
      }

      const preserveData = requestBody.preserveData !== false;
      const removedNotesDir = path.join(notesDir, terrariumId);
      const removedTimelapseOutputDir = getTerrariumTimelapseOutputDir(terrariumId);
      if (typeof mutateRegistryDurablySync !== 'function') throw new Error('Durable registry mutator is unavailable');
      deps.cameraRetirement?.assertIdle(terrariumId);
      const committedRegistry = mutateRegistryDurablySync(current => {
          const currentItems = Array.isArray(current.terrariums) ? current.terrariums : [];
           const target = currentItems.find(t => t && t.id === terrariumId);
           if (!target) throw Object.assign(new Error("Terrarium changed before deletion."), { code: 'REGISTRY_CAS_MISMATCH', retryable: true });
           const currentAnimals = getRegistryTerrariums(current).filter(t => !isReferenceZone(t));
           if (!isReferenceZone(target) && currentAnimals.length <= 1) throw Object.assign(new Error("At least one terrarium must remain configured"), { code: 'REGISTRY_CAS_MISMATCH', retryable: true });
           const items = currentItems.filter(t => !(t && t.id === terrariumId));
          const animals = getRegistryTerrariums({ ...current, terrariums: items }).filter(t => !isReferenceZone(t));
           const currentDefault = typeof current.default_terrarium === 'string' ? current.default_terrarium : '';
          const next = { ...current, default_terrarium: (currentDefault === terrariumId || isReferenceZone(currentDefault)) ? (animals[0]?.id || null) : (currentDefault || null), terrariums: items };
          deps.cameraRetirement?.assertDeferredUnchanged?.(current, next);
          camera = deps.cameraRetirement?.stage(terrariumId, current);
          deps.onBeforeDeleteTerrarium?.(terrariumId, { kind: isReferenceZone(target) ? 'reference' : 'enclosure' });
          return next;
        });
      const cameraCleanupPending = camera?.commit() === false;
      camera = null;
      renderStates.delete(terrariumId);

      // Registry publication is final. Attempt both cleanups independently;
      // never schedule a later delete against an ID that could be reused.
      const cleanup = {};
      if (!preserveData) {
        for (const [flag, directory] of [['dataCleanupPending', removedNotesDir], ['videoCleanupPending', removedTimelapseOutputDir]]) {
          try { fs.rmSync(directory, { recursive: true, force: true }); cleanup[flag] = false; }
          catch { cleanup[flag] = true; }
        }
      }

      return {
        body: {
          ...committedRegistry,
          removed: terrariumId,
          preservedData: preserveData,
          ...cleanup,
          ...(cameraCleanupPending ? { cameraCleanupPending: true } : {}),
          terrariums: publicTerrariums(committedRegistry)
        }
      };
    } catch (err) {
      if (camera && !camera.cancel()) return cameraFailure('CAMERA_RECOVERY_REQUIRED');
      if (['CAMERA_BUSY', 'CAMERA_RETIREMENT_FAILED', 'CAMERA_RECOVERY_REQUIRED', 'CAMERA_REVIEW_REQUIRED'].includes(err.code)) return cameraFailure(err.code);
      logger.error('Failed to remove terrarium from registry:', err);
      if (err.code === 'REGISTRY_CAS_MISMATCH') return { status: 409, body: { error: err.message, code: err.code, retryable: true } };
      return { status: 500, body: { error: 'Failed to remove terrarium: ' + err.message } };
    }
  }

  async function deleteTerrariumGuarded(terrariumId, body) {
    try {
      const registry = loadRegistry({ strict: true });
      if (!getRegistryTerrariums(registry).some(item => item.id === terrariumId)) {
        return { status: 404, body: { error: 'Terrarium not found' } };
      }
      const paths = getTerrariumPaths(terrariumId);
      if (paths.terrariumId !== terrariumId) return { status: 404, body: { error: 'Terrarium not found' } };
      const lock = deps.withBaselineMutationLock || withFileMutationLock;
      return await lock(`${paths.baselineJsonFile}.mutation-lock`, async () => {
        await deps.assertTerrariumDeletionAllowed(terrariumId);
        return deleteTerrarium(terrariumId, body);
      }, { fsImpl: fs });
    } catch (err) {
      if (err?.code === 'SMART_PLUG_SYNC_ACTIVE') return { status: 409, body: {
        code: err.code, error: 'Stop smart plug synchronization and verify it has stopped before deleting this terrarium.'
      } };
      if (err?.code === 'FILE_LOCK_BUSY') return { status: 409, body: { code: err.code, error: 'Terrarium is busy.', retryable: true } };
      logger.error('Failed to guard terrarium deletion:', err);
      return { status: 503, body: { code: 'SMART_PLUG_SYNC_UNAVAILABLE', error: 'Terrarium deletion is temporarily unavailable.' } };
    }
  }

  return {
    registryPayload,
    cameraConfigurationValidation,
    createTerrarium,
    updateTerrarium,
    deleteTerrarium: typeof deps.assertTerrariumDeletionAllowed === 'function' ? deleteTerrariumGuarded : deleteTerrarium
  };
}

module.exports = { createTerrariumsService };

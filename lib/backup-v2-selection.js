'use strict';

const {
  CATEGORY_IDS,
  AVAILABLE_CATEGORY_IDS,
  classifyNotesPath
} = require('./backup-v2-categories');

const TERRARIUM_ID_REGEX = /^[A-Za-z0-9_-]+$/;

function fullSelectionRequest(registry) {
  // Held authority data is never an implicit part of an ordinary backup.
  return parseSelectionRequest({ format_version: 2, categories: [...AVAILABLE_CATEGORY_IDS] }, registry);
}

function parseSelectionRequest(body, registry = {}, options = {}) {
  const sensorAuthorityArchiveEnabled = Boolean(options.sensorAuthorityArchiveEnabled);
  // Empty requests mean the canonical full selection of currently available V2 categories.
  if (body === undefined || body === null) {
    return fullSelectionRequest(registry);
  }
  if (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0) {
    return fullSelectionRequest(registry);
  }

  // 2. Reject non-object body (primitives, arrays)
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, code: 'BACKUP_SELECTION_INVALID_BODY' };
  }

  // 3. Reject unknown top-level keys
  const allowedKeys = new Set(['format_version', 'terrariums', 'categories']);
  for (const key of Object.keys(body)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, code: 'BACKUP_SELECTION_UNKNOWN_FIELD' };
    }
  }

  // 4. Require explicit format_version: 2 when filters are provided
  if (body.format_version === undefined) {
    return { ok: false, code: 'BACKUP_SELECTION_VERSION_REQUIRED' };
  }
  if (body.format_version !== 2) {
    return { ok: false, code: 'BACKUP_SELECTION_VERSION_UNSUPPORTED' };
  }

  const registeredTerrariums = Array.isArray(registry?.terrariums) ? registry.terrariums : [];
  if (registeredTerrariums.length === 0) {
    return { ok: false, code: 'BACKUP_SELECTION_EMPTY_REGISTRY' };
  }

  const registeredSet = new Set();
  for (const t of registeredTerrariums) {
    if (!t || typeof t.id !== 'string' || !TERRARIUM_ID_REGEX.test(t.id)) {
      return { ok: false, code: 'BACKUP_SELECTION_MALFORMED_TERRARIUM_ID' };
    }
    if (registeredSet.has(t.id)) {
      return { ok: false, code: 'BACKUP_SELECTION_DUPLICATE_REGISTRY_TERRARIUM' };
    }
    registeredSet.add(t.id);
  }

  let selectedTerrariums;
  if (body.terrariums !== undefined) {
    if (!Array.isArray(body.terrariums)) {
      return { ok: false, code: 'BACKUP_SELECTION_INVALID_TERRARIUMS' };
    }
    if (body.terrariums.length === 0) {
      return { ok: false, code: 'BACKUP_SELECTION_EMPTY_TERRARIUMS' };
    }
    const seenTids = new Set();
    for (const tid of body.terrariums) {
      if (typeof tid !== 'string' || !TERRARIUM_ID_REGEX.test(tid)) {
        return { ok: false, code: 'BACKUP_SELECTION_MALFORMED_TERRARIUM_ID' };
      }
      if (seenTids.has(tid)) {
        return { ok: false, code: 'BACKUP_SELECTION_DUPLICATE_TERRARIUM' };
      }
      if (!registeredSet.has(tid)) {
        return { ok: false, code: 'BACKUP_SELECTION_UNKNOWN_TERRARIUM' };
      }
      seenTids.add(tid);
    }
    // Canonical sort: Unicode code-point sort without localeCompare
    selectedTerrariums = [...seenTids].sort();
  } else {
    selectedTerrariums = [...registeredSet].sort();
  }

  let selectedCategories;
  if (body.categories !== undefined) {
    if (!Array.isArray(body.categories)) {
      return { ok: false, code: 'BACKUP_SELECTION_INVALID_CATEGORIES' };
    }
    const seenCats = new Set();
    for (const cat of body.categories) {
      if (typeof cat !== 'string') {
        return { ok: false, code: 'BACKUP_SELECTION_INVALID_CATEGORIES' };
      }
      if (seenCats.has(cat)) {
        return { ok: false, code: 'BACKUP_SELECTION_DUPLICATE_CATEGORY' };
      }
      if (cat === 'sensor_authority') {
        if (!sensorAuthorityArchiveEnabled) {
          return { ok: false, code: 'BACKUP_SELECTION_UNAVAILABLE_CATEGORY' };
        }
      }
      if (!CATEGORY_IDS.includes(cat)) {
        return { ok: false, code: 'BACKUP_SELECTION_UNKNOWN_CATEGORY' };
      }
      seenCats.add(cat);
    }
    if (seenCats.has('sensor_authority')) {
      if (!seenCats.has('core')) {
        return { ok: false, code: 'BACKUP_SELECTION_SENSOR_AUTHORITY_REQUIRES_CORE' };
      }
      if (selectedTerrariums.length !== registeredSet.size) {
        return { ok: false, code: 'BACKUP_SELECTION_SENSOR_AUTHORITY_FULL_REGISTRY_REQUIRED' };
      }
    }
    // Core is always added, cannot deselect
    seenCats.add('core');
    // Maintain canonical declared CATEGORY_IDS order
    selectedCategories = CATEGORY_IDS.filter(id => seenCats.has(id));
  } else {
    selectedCategories = [...AVAILABLE_CATEGORY_IDS];
  }

  return {
    ok: true,
    selection: {
      terrariums: selectedTerrariums,
      categories: selectedCategories
    }
  };
}

function prepareSelectionPlanContext(scan, registry, selection, options) {
  const sensorAuthorityArchiveEnabled = Boolean(options.sensorAuthorityArchiveEnabled);
  const registeredTerrariums = Array.isArray(registry?.terrariums) ? registry.terrariums : [];
  const registeredIds = registeredTerrariums
    .map(t => t && t.id)
    .filter(id => typeof id === 'string' && id.trim());

  const selectedTerrariums = selection ? selection.terrariums : [...registeredIds].sort();
  const selectedCategories = selection ? selection.categories : [...AVAILABLE_CATEGORY_IDS];

  const selectedIdSet = new Set(selectedTerrariums);
  const selectedCatSet = new Set(selectedCategories);

  // Preserve all documented/custom registry metadata on terrarium entries
  const terrariumList = registeredTerrariums
    .filter(t => t && selectedIdSet.has(t.id))
    .map(t => ({
      ...t,
      id: t.id,
      name: t.name || t.id,
      has_camera: t.has_camera !== false,
      has_sensors: t.has_sensors !== false,
      role: t.role || 'animal'
    }));

  const defaultTerrarium = registry?.default_terrarium && selectedIdSet.has(registry.default_terrarium)
    ? registry.default_terrarium
    : null;

  const categoriesStatus = CATEGORY_IDS.map(id => {
    if (id === 'sensor_authority') {
      if (!sensorAuthorityArchiveEnabled) {
        return { id, status: 'unavailable', reason: 'not-available-in-v2-pr-a' };
      }
      if (selectedCatSet.has(id)) {
        return { id, status: 'included' };
      }
      return { id, status: 'excluded', reason: 'category-not-selected' };
    }
    if (selectedCatSet.has(id)) {
      return { id, status: 'included' };
    }
    return { id, status: 'excluded', reason: 'category-not-selected' };
  });

  const unselectedTids = registeredIds.filter(id => !selectedIdSet.has(id));
  const unselectedTidSet = new Set(unselectedTids);

  return {
    registeredIds,
    selectedIdSet,
    selectedCatSet,
    terrariumList,
    defaultTerrarium,
    categoriesStatus,
    unselectedTids,
    unselectedTidSet
  };
}

function processFileEntries(scanFiles, ctx, registry, state) {
  const { selectedCatSet, selectedIdSet, terrariumList } = ctx;
  const { files, omissions, exclusionCounts, excludedRoots, filesByTerrarium } = state;

  for (const file of scanFiles) {
    if (!file || typeof file.relativePath !== 'string') continue;
    const rel = file.relativePath;
    const classified = classifyNotesPath(rel, { registry, selectedIds: selectedIdSet });

    if (classified.kind === 'file') {
      if (selectedCatSet.has(classified.category)) {
        const descriptor = {
          ...file,
          path: `notes/${rel}`,
          relativePath: rel,
          category: classified.category,
          terrariumId: classified.terrariumId
        };
        if (classified.class) {
          descriptor.class = classified.class;
          omissions.push({
            category: 'core',
            terrarium_id: classified.terrariumId,
            path: descriptor.path,
            reason: 'core-unclassified-data'
          });
        }
        if (classified.terrariumId) {
          const tMeta = terrariumList.find(t => t.id === classified.terrariumId);
          if (classified.category === 'uploads' && tMeta && tMeta.has_camera === false) {
            omissions.push({
              category: 'uploads',
              terrarium_id: classified.terrariumId,
              path: descriptor.path,
              reason: 'stored-photos-retained-camera-disabled'
            });
          } else if (classified.category === 'sensor_cache' && tMeta && tMeta.has_sensors === false) {
            omissions.push({
              category: 'sensor_cache',
              terrarium_id: classified.terrariumId,
              path: descriptor.path,
              reason: 'stored-sensor-cache-retained-sensors-disabled'
            });
          }
        }
        files.push(descriptor);
        if (classified.terrariumId) {
          if (!filesByTerrarium.has(classified.terrariumId)) {
            filesByTerrarium.set(classified.terrariumId, []);
          }
          filesByTerrarium.get(classified.terrariumId).push(descriptor);
        }
      } else {
        omissions.push({
          category: classified.category,
          terrarium_id: classified.terrariumId,
          path: `notes/${rel}`,
          reason: 'category-not-selected'
        });
      }
    } else {
      // Excluded path: count reason once per root for terrarium-not-selected, don't re-add per file
      if (classified.reason !== 'terrarium-not-selected') {
        exclusionCounts[classified.reason] = (exclusionCounts[classified.reason] || 0) + 1;
      }
      if (classified.itemize) {
        const rootPart = rel.split('/')[0];
        excludedRoots.push({ root: `${rootPart}/`, reason: classified.reason });
      }
    }
  }
}

function buildSelectionPlan({ scan = {}, registry = {}, selection = null, options = {} } = {}) {
  const ctx = prepareSelectionPlanContext(scan, registry, selection, options);
  const { terrariumList, defaultTerrarium, categoriesStatus, unselectedTids, unselectedTidSet } = ctx;

  const files = [];
  const excludedRoots = [];
  const exclusionCounts = {};
  const omissions = [];
  const closureErrors = [];
  const filesByTerrarium = new Map();

  if (unselectedTids.length > 0) {
    exclusionCounts['terrarium-not-selected'] = unselectedTids.length;
  }

  if (Array.isArray(scan?.excludedRoots)) {
    for (const entry of scan.excludedRoots) {
      if (!entry || typeof entry.root !== 'string') continue;
      const cleanRoot = entry.root.replace(/^\/+/, '');
      const firstSegment = cleanRoot.split('/')[0];
      if (unselectedTidSet.has(firstSegment)) {
        continue;
      }
      excludedRoots.push(entry);
      exclusionCounts[entry.reason] = (exclusionCounts[entry.reason] || 0) + 1;
    }
  }

  const scanFiles = Array.isArray(scan?.files) ? scan.files : [];
  processFileEntries(scanFiles, ctx, registry, {
    files,
    omissions,
    exclusionCounts,
    excludedRoots,
    filesByTerrarium
  });

  // Path closure check: if care files exist for a terrarium, enclosure_baseline.json must exist
  for (const [tid, tFiles] of filesByTerrarium.entries()) {
    const hasCareFiles = tFiles.some(f => f.category === 'core' && f.relativePath.startsWith(`${tid}/care/`));
    const hasBaseline = tFiles.some(f => f.relativePath === `${tid}/enclosure_baseline.json`);
    if (hasCareFiles && !hasBaseline) {
      closureErrors.push({
        terrariumId: tid,
        reason: 'missing-enclosure-baseline'
      });
    }
  }

  const exclusionsSummary = Object.entries(exclusionCounts)
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => a.reason.localeCompare(b.reason));

  return {
    selection: selection || null,
    terrariums: terrariumList,
    defaultTerrarium,
    files,
    excludedRoots,
    exclusionsSummary,
    omissions,
    closureErrors,
    categories: categoriesStatus
  };
}

module.exports = {
  TERRARIUM_ID_REGEX,
  fullSelectionRequest,
  parseSelectionRequest,
  buildSelectionPlan
};

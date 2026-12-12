'use strict';

const { CATEGORY_IDS, AVAILABLE_CATEGORY_IDS } = require('./backup-v2-categories');

const TERRARIUM_ID_REGEX = /^[A-Za-z0-9_-]+$/;

function parseRegisteredTerrariumSet(registry) {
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
  return { ok: true, registeredSet };
}

function parseSelectedTerrariums(rawTerrariums, registeredSet) {
  if (rawTerrariums === undefined) {
    return { ok: true, selectedTerrariums: [...registeredSet].sort() };
  }
  if (!Array.isArray(rawTerrariums)) {
    return { ok: false, code: 'BACKUP_SELECTION_INVALID_TERRARIUMS' };
  }
  if (rawTerrariums.length === 0) {
    return { ok: false, code: 'BACKUP_SELECTION_EMPTY_TERRARIUMS' };
  }
  const seenTids = new Set();
  for (const tid of rawTerrariums) {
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
  // Canonical sort: Unicode code-point sort without localeCompare.
  return { ok: true, selectedTerrariums: [...seenTids].sort() };
}

function parseSelectedCategories(rawCategories, { sensorAuthorityArchiveEnabled, selectedTerrariumCount, registeredCount }) {
  if (rawCategories === undefined) {
    return { ok: true, selectedCategories: [...AVAILABLE_CATEGORY_IDS] };
  }
  if (!Array.isArray(rawCategories)) {
    return { ok: false, code: 'BACKUP_SELECTION_INVALID_CATEGORIES' };
  }
  const seenCats = new Set();
  for (const cat of rawCategories) {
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
    if (selectedTerrariumCount !== registeredCount) {
      return { ok: false, code: 'BACKUP_SELECTION_SENSOR_AUTHORITY_FULL_REGISTRY_REQUIRED' };
    }
  }
  // Core is always included, in canonical category order.
  seenCats.add('core');
  return { ok: true, selectedCategories: CATEGORY_IDS.filter(id => seenCats.has(id)) };
}

module.exports = {
  TERRARIUM_ID_REGEX,
  parseRegisteredTerrariumSet,
  parseSelectedTerrariums,
  parseSelectedCategories
};

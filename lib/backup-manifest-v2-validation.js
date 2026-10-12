'use strict';

const { visit } = require('jsonc-parser');
const { CATEGORY_IDS, isSafeNotesPath, classifyNotesPath } = require('./backup-v2-categories');

const MAX_TOTAL_ENTRIES = 5000;
const MAX_FILE_ENTRIES = 4999;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024; // 512 MiB
const MAX_FILE_BYTES = 50 * 1024 * 1024;   // 50 MiB
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const DAILY_OBSERVATION_PATH_REGEX = /^notes\/[^/]+\/observations\/\d{4}-\d{2}-\d{2}-observations\.jsonl$/;

const ALLOWED_TOP_LEVEL_KEYS = Object.freeze([
  'format',
  'version',
  'archive_scope',
  'generated_at',
  'selection',
  'terrariums',
  'default_terrarium',
  'categories',
  'exclusions',
  'excluded_roots',
  'exclusions_summary',
  'omissions',
  'files',
  'sensor_authority'
]);

const ALLOWED_FILE_KEYS = new Set([
  'path',
  'category',
  'terrarium_id',
  'size',
  'sha256',
  'transform',
  'class',
  'source_size',
  'source_sha256',
  'candidate_filter',
  'derived_from'
]);

const ALLOWED_SELECTION_KEYS = new Set(['terrariums', 'categories']);
const ALLOWED_CATEGORY_STATUS_KEYS = new Set(['id', 'status', 'reason']);
const ALLOWED_EXCLUDED_ROOT_KEYS = new Set(['root', 'reason']);
const ALLOWED_EXCLUSIONS_SUMMARY_KEYS = new Set(['reason', 'count']);
const ALLOWED_OMISSION_KEYS = new Set(['category', 'terrarium_id', 'reason', 'path', 'count']);
const ALLOWED_CANDIDATE_FILTER_KEYS = new Set(['dropped_rows', 'unclassified']);
const ALLOWED_UNCLASSIFIED_COUNT_KEYS = new Set(['oversize', 'invalid_utf8', 'unparseable']);

const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalid(error) {
  return { valid: false, error };
}

function parseSelectiveManifestBytes(buffer) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    throw Object.assign(new Error('Expected Buffer or Uint8Array for manifest bytes'), {
      code: 'BACKUP_MANIFEST_INVALID_INPUT'
    });
  }

  let text;
  try {
    text = fatalUtf8Decoder.decode(buffer);
  } catch (err) {
    throw Object.assign(new Error(`Invalid UTF-8 manifest bytes: ${err.message}`), {
      code: 'BACKUP_MANIFEST_INVALID_UTF8'
    });
  }

  if (!text.trim()) {
    throw Object.assign(new Error('Empty manifest JSON'), {
      code: 'BACKUP_MANIFEST_MALFORMED_JSON'
    });
  }

  const withoutStrings = text.replace(/"(?:\\.|[^"\\])*"/g, '""');
  if (/,\s*[}\]]/.test(withoutStrings)) {
    throw Object.assign(new Error('Trailing commas are forbidden in backup manifest JSON'), {
      code: 'BACKUP_MANIFEST_TRAILING_COMMA'
    });
  }

  const stack = [];
  let duplicateKey = null;
  let hasDuplicate = false;
  let hasComments = false;

  visit(text, {
    onObjectBegin: () => {
      stack.push(new Set());
    },
    onObjectEnd: () => {
      stack.pop();
    },
    onObjectProperty: (property) => {
      const current = stack[stack.length - 1];
      if (current.has(property) && !hasDuplicate) {
        hasDuplicate = true;
        duplicateKey = property;
      }
      current.add(property);
    },
    onComment: () => {
      hasComments = true;
    }
  });

  if (hasDuplicate) {
    throw Object.assign(new Error(`Duplicate JSON key in manifest: "${duplicateKey}"`), {
      code: 'BACKUP_MANIFEST_DUPLICATE_KEY',
      key: duplicateKey
    });
  }

  if (hasComments) {
    throw Object.assign(new Error('Comments are forbidden in backup manifest JSON'), {
      code: 'BACKUP_MANIFEST_COMMENTS_FORBIDDEN'
    });
  }

  try {
    return JSON.parse(text);
  } catch (err) {
    throw Object.assign(new Error(`Malformed manifest JSON: ${err.message}`), {
      code: 'BACKUP_MANIFEST_MALFORMED_JSON'
    });
  }
}

function validateManifestEnvelope(manifest, options) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return invalid('Manifest must be a non-null object');
  }

  const manifestKeys = Object.keys(manifest);
  const allowedSet = new Set(ALLOWED_TOP_LEVEL_KEYS);

  for (const k of manifestKeys) {
    if (!allowedSet.has(k)) {
      return invalid(`Unknown top-level manifest key: ${k}`);
    }
  }

  for (const k of ALLOWED_TOP_LEVEL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(manifest, k)) {
      return invalid(`Missing required top-level manifest key: ${k}`);
    }
  }

  if (manifest.format !== 'terrarium-tracker-backup') {
    return invalid(`Invalid manifest format: ${manifest.format}`);
  }
  if (manifest.version !== 2) {
    return invalid(`Invalid manifest version: ${manifest.version}`);
  }
  if (manifest.archive_scope !== 'selective') {
    return invalid(`Invalid manifest archive_scope: ${manifest.archive_scope}`);
  }
  if (typeof manifest.generated_at !== 'string' || isNaN(Date.parse(manifest.generated_at))) {
    return invalid(`Invalid generated_at ISO timestamp: ${manifest.generated_at}`);
  }
  if (manifest.sensor_authority !== null) {
    if (!options.sensorAuthorityArchiveEnabled) {
      return invalid('sensor_authority must be null in selective v2 manifest');
    }
    if (!manifest.sensor_authority || typeof manifest.sensor_authority !== 'object' || Array.isArray(manifest.sensor_authority)) {
      return invalid('sensor_authority must be an object');
    }
  }

  return null;
}

function validateSelection(manifest, options) {
  const sel = manifest.selection;
  if (!sel || typeof sel !== 'object' || Array.isArray(sel)) {
    return invalid('selection must be an object');
  }
  for (const k of Object.keys(sel)) {
    if (!ALLOWED_SELECTION_KEYS.has(k)) {
      return invalid(`Unknown selection key: ${k}`);
    }
  }
  if (!Array.isArray(sel.terrariums) || !Array.isArray(sel.categories)) {
    return invalid('selection must contain terrariums and categories arrays');
  }

  const selectedTidSet = new Set();
  let prevTid = '';
  for (const tid of sel.terrariums) {
    if (typeof tid !== 'string' || !tid.trim()) {
      return invalid('selection.terrariums contains invalid terrarium ID');
    }
    if (selectedTidSet.has(tid)) {
      return invalid(`selection.terrariums contains duplicate terrarium ID: ${tid}`);
    }
    if (prevTid && tid < prevTid) {
      return invalid('selection.terrariums must be sorted canonically');
    }
    prevTid = tid;
    selectedTidSet.add(tid);
  }

  const selectedCatSet = new Set();
  let prevCatIndex = -1;
  for (const cat of sel.categories) {
    if (typeof cat !== 'string' || !CATEGORY_IDS.includes(cat)) {
      return invalid(`selection.categories contains unknown category: ${cat}`);
    }
    if (selectedCatSet.has(cat)) {
      return invalid(`selection.categories contains duplicate category: ${cat}`);
    }
    if (cat === 'sensor_authority') {
      if (!options.sensorAuthorityArchiveEnabled) {
        return invalid('selection.categories cannot include unavailable sensor_authority');
      }
    }
    const catIndex = CATEGORY_IDS.indexOf(cat);
    if (catIndex < prevCatIndex) {
      return invalid('selection.categories must follow canonical CATEGORY_IDS declaration order');
    }
    prevCatIndex = catIndex;
    selectedCatSet.add(cat);
  }
  if (!selectedCatSet.has('core')) {
    return invalid('selection.categories must include mandatory core category');
  }
  if (selectedCatSet.has('sensor_authority')) {
    if (selectedTidSet.size !== manifest.terrariums.length) {
      return invalid('sensor_authority category requires all registered terrariums to be selected');
    }
  }

  return { selectedTidSet, selectedCatSet };
}

function validateTerrariumsAndDefaults(manifest, selectedTidSet) {
  if (!Array.isArray(manifest.terrariums)) {
    return invalid('terrariums must be an array');
  }
  const terrariumIds = new Set();
  for (const t of manifest.terrariums) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      return invalid('terrariums entries must be objects');
    }
    if (typeof t.id !== 'string' || !t.id.trim()) {
      return invalid('terrariums entry missing id');
    }
    if (typeof t.name !== 'string') {
      return invalid('terrariums entry missing name');
    }
    if (typeof t.has_camera !== 'boolean' || typeof t.has_sensors !== 'boolean') {
      return invalid('terrariums entry missing boolean capability flags');
    }
    if (typeof t.role !== 'string') {
      return invalid('terrariums entry missing role');
    }
    if (terrariumIds.has(t.id)) {
      return invalid(`terrariums contains duplicate ID: ${t.id}`);
    }
    terrariumIds.add(t.id);
  }
  if (terrariumIds.size !== selectedTidSet.size || ![...selectedTidSet].every(id => terrariumIds.has(id))) {
    return invalid('terrariums entries must match selection.terrariums exactly');
  }

  if (manifest.default_terrarium !== null) {
    if (typeof manifest.default_terrarium !== 'string' || !selectedTidSet.has(manifest.default_terrarium)) {
      return invalid('default_terrarium must be null or an id present in selection.terrariums');
    }
  }

  return null;
}

function validateCategoriesStatus(manifest, selectedCatSet, options) {
  if (!Array.isArray(manifest.categories)) {
    return invalid('categories must be an array');
  }
  if (manifest.categories.length !== CATEGORY_IDS.length) {
    return invalid('categories must contain an entry for every known category ID');
  }
  for (let i = 0; i < manifest.categories.length; i++) {
    const c = manifest.categories[i];
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      return invalid('categories entries must be objects');
    }
    for (const k of Object.keys(c)) {
      if (!ALLOWED_CATEGORY_STATUS_KEYS.has(k)) {
        return invalid(`Unknown categories entry key: ${k}`);
      }
    }
    if (c.id !== CATEGORY_IDS[i]) {
      return invalid(`categories entries must strictly follow declared CATEGORY_IDS order, expected: ${CATEGORY_IDS[i]}`);
    }
    if (!['included', 'excluded', 'unavailable'].includes(c.status)) {
      return invalid(`categories entry has invalid status: ${c.status}`);
    }
    if (c.id === 'sensor_authority') {
      if (!options.sensorAuthorityArchiveEnabled) {
        if (c.status !== 'unavailable') {
          return invalid('sensor_authority category must have status unavailable');
        }
      } else if (c.status === 'included') {
        if (!selectedCatSet.has(c.id)) {
          return invalid(`categories entry ${c.id} marked included but not in selection.categories`);
        }
      } else if (c.status === 'excluded') {
        if (selectedCatSet.has(c.id)) {
          return invalid(`categories entry ${c.id} marked excluded but is in selection.categories`);
        }
        if (typeof c.reason !== 'string' || !c.reason.trim()) {
          return invalid(`Excluded category ${c.id} must include reason string`);
        }
      } else {
        // The accepted status enum above exhausts the remaining sensor-authority status here.
        if (selectedCatSet.has(c.id)) {
          return invalid(`categories entry ${c.id} marked unavailable but is in selection.categories`);
        }
        if (typeof c.reason !== 'string' || !c.reason.trim()) {
          return invalid(`Unavailable category ${c.id} must include reason string`);
        }
      }
    } else if (c.status === 'included') {
      if (!selectedCatSet.has(c.id)) {
        return invalid(`categories entry ${c.id} marked included but not in selection.categories`);
      }
    } else if (c.status === 'excluded') {
      if (selectedCatSet.has(c.id)) {
        return invalid(`categories entry ${c.id} marked excluded but is in selection.categories`);
      }
      if (typeof c.reason !== 'string' || !c.reason.trim()) {
        return invalid(`Excluded category ${c.id} must include reason string`);
      }
    } else {
      return invalid(`Category ${c.id} cannot have status unavailable`);
    }
  }

  return null;
}

function validateExclusionsAndOmissions(manifest) {
  if (!Array.isArray(manifest.exclusions) || manifest.exclusions.some(e => typeof e !== 'string')) {
    return invalid('exclusions must be an array of strings');
  }
  if (!Array.isArray(manifest.excluded_roots)) {
    return invalid('excluded_roots must be an array');
  }
  for (const er of manifest.excluded_roots) {
    if (!er || typeof er !== 'object' || Array.isArray(er)) {
      return invalid('excluded_roots entries must be objects');
    }
    for (const k of Object.keys(er)) {
      if (!ALLOWED_EXCLUDED_ROOT_KEYS.has(k)) {
        return invalid(`Unknown excluded_roots entry key: ${k}`);
      }
    }
    if (typeof er.root !== 'string' || typeof er.reason !== 'string') {
      return invalid('excluded_roots entries must have root and reason strings');
    }
    if (er.reason === 'terrarium-not-selected') {
      return invalid('excluded_roots must not itemize unselected registered terrarium roots');
    }
  }
  if (!Array.isArray(manifest.exclusions_summary)) {
    return invalid('exclusions_summary must be an array');
  }
  for (const es of manifest.exclusions_summary) {
    if (!es || typeof es !== 'object' || Array.isArray(es)) {
      return invalid('exclusions_summary entries must be objects');
    }
    for (const k of Object.keys(es)) {
      if (!ALLOWED_EXCLUSIONS_SUMMARY_KEYS.has(k)) {
        return invalid(`Unknown exclusions_summary entry key: ${k}`);
      }
    }
    if (typeof es.reason !== 'string' || !Number.isSafeInteger(es.count) || es.count <= 0) {
      return invalid('exclusions_summary entries must have reason and positive integer count');
    }
  }
  if (!Array.isArray(manifest.omissions)) {
    return invalid('omissions must be an array');
  }
  for (const om of manifest.omissions) {
    if (!om || typeof om !== 'object' || Array.isArray(om)) {
      return invalid('omissions entries must be objects');
    }
    for (const k of Object.keys(om)) {
      if (!ALLOWED_OMISSION_KEYS.has(k)) {
        return invalid(`Unknown omissions entry key: ${k}`);
      }
    }
    if (typeof om.category !== 'string' || typeof om.reason !== 'string') {
      return invalid('omissions entries must contain category and reason');
    }
    if (om.terrarium_id !== null && typeof om.terrarium_id !== 'string') {
      return invalid('omissions terrarium_id must be string or null');
    }
  }

  return null;
}

function validateFileTransform(f) {
  if (f.transform === 'candidate-filter-v2') {
    if (f.category !== 'observations' || !DAILY_OBSERVATION_PATH_REGEX.test(f.path)) {
      return invalid(`candidate-filter-v2 transform only permitted for daily observations, got ${f.path} (${f.category})`);
    }
    if (!Number.isSafeInteger(f.source_size) || f.source_size < 0) {
      return invalid(`candidate-filter file ${f.path} missing valid source_size`);
    }
    if (f.source_size < f.size) {
      return invalid(`candidate-filter file ${f.path} source_size (${f.source_size}) cannot be less than archived size (${f.size})`);
    }
    if (typeof f.source_sha256 !== 'string' || !SHA256_HEX_REGEX.test(f.source_sha256)) {
      return invalid(`candidate-filter file ${f.path} missing valid source_sha256`);
    }
    const cf = f.candidate_filter;
    if (!cf || typeof cf !== 'object' || Array.isArray(cf)) {
      return invalid(`candidate-filter file ${f.path} missing valid candidate_filter object`);
    }
    for (const k of Object.keys(cf)) {
      if (!ALLOWED_CANDIDATE_FILTER_KEYS.has(k)) {
        return invalid(`Unknown candidate_filter key: ${k}`);
      }
    }
    if (!Number.isSafeInteger(cf.dropped_rows) || cf.dropped_rows < 0) {
      return invalid(`candidate-filter file ${f.path} missing valid candidate_filter.dropped_rows`);
    }
    const unc = cf.unclassified;
    if (!unc || typeof unc !== 'object' || Array.isArray(unc)) {
      return invalid(`candidate-filter file ${f.path} missing valid candidate_filter.unclassified object`);
    }
    for (const k of Object.keys(unc)) {
      if (!ALLOWED_UNCLASSIFIED_COUNT_KEYS.has(k)) {
        return invalid(`Unknown candidate_filter.unclassified key: ${k}`);
      }
    }
    if (!Number.isSafeInteger(unc.oversize) || unc.oversize < 0 ||
        !Number.isSafeInteger(unc.invalid_utf8) || unc.invalid_utf8 < 0 ||
        !Number.isSafeInteger(unc.unparseable) || unc.unparseable < 0) {
      return invalid(`candidate-filter file ${f.path} missing valid candidate_filter.unclassified counts`);
    }
    if (f.derived_from !== undefined) {
      return invalid(`candidate-filter file ${f.path} must not include derived_from`);
    }
  } else if (f.transform === 'registry-subset-v2') {
    if (f.path !== 'notes/terrariums.json') {
      return invalid(`registry-subset transform only permitted for notes/terrariums.json, got: ${f.path}`);
    }
    if (f.derived_from !== 'registry') {
      return invalid(`registry-subset file ${f.path} must specify derived_from: 'registry'`);
    }
    if (f.source_size !== undefined || f.source_sha256 !== undefined || f.candidate_filter !== undefined) {
      return invalid(`registry-subset file ${f.path} must not include candidate source stats`);
    }
  } else {
    if (f.source_size !== undefined || f.source_sha256 !== undefined ||
        f.candidate_filter !== undefined || f.derived_from !== undefined) {
      return invalid(`verbatim file ${f.path} must not include source stats or derived_from`);
    }
  }

  return null;
}

function validateFileEntry(f, manifest, selectedTidSet, selectedCatSet, seenFilePaths) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) {
    return invalid('files entries must be objects');
  }
  for (const k of Object.keys(f)) {
    if (!ALLOWED_FILE_KEYS.has(k)) {
      return invalid(`File contains unknown key: ${k}`);
    }
  }

  if (typeof f.path !== 'string' || !f.path.startsWith('notes/') || !isSafeNotesPath(f.path)) {
    return invalid(`Invalid file path in manifest: ${f.path}`);
  }
  if (seenFilePaths.has(f.path)) {
    return invalid(`Duplicate file path in manifest: ${f.path}`);
  }
  seenFilePaths.add(f.path);

  const rel = f.path.slice(6);
  const classified = classifyNotesPath(rel, {
    registry: { terrariums: manifest.terrariums },
    selectedIds: manifest.selection.terrariums
  });
  if (classified.kind !== 'file') {
    return invalid(`File ${f.path} is not an eligible file under notes classification: ${classified.reason}`);
  }
  if (f.category !== classified.category) {
    return invalid(`File ${f.path} category mismatch: manifest claims ${f.category}, real classification is ${classified.category}`);
  }
  const fileClass = f.class ?? null;
  const classifiedClass = classified.class ?? null;
  if (fileClass !== classifiedClass) {
    return invalid(`File ${f.path} class mismatch: manifest claims ${fileClass ?? 'none'}, real classification is ${classifiedClass ?? 'none'}`);
  }

  if (!selectedCatSet.has(f.category)) {
    return invalid(`File ${f.path} has unselected category: ${f.category}`);
  }

  if (f.path === 'notes/terrariums.json') {
    if (f.terrarium_id !== null) {
      return invalid(`Global terrariums.json must have null terrarium_id, got: ${f.terrarium_id}`);
    }
  } else {
    const match = /^notes\/([^/]+)\//.exec(f.path);
    const pathTid = match[1];
    if (f.terrarium_id !== pathTid) {
      return invalid(`File ${f.path} terrarium_id mismatch: expected ${pathTid}, got ${f.terrarium_id}`);
    }
  }

  if (!Number.isSafeInteger(f.size) || f.size < 0) {
    return invalid(`File ${f.path} has invalid size: ${f.size}`);
  }
  if (f.size > MAX_FILE_BYTES) {
    return invalid(`File ${f.path} size ${f.size} exceeds maximum per-file limit of ${MAX_FILE_BYTES}`);
  }
  if (typeof f.sha256 !== 'string' || !SHA256_HEX_REGEX.test(f.sha256)) {
    return invalid(`File ${f.path} has invalid sha256 hash: ${f.sha256}`);
  }
  if (!['verbatim', 'candidate-filter-v2', 'registry-subset-v2'].includes(f.transform)) {
    return invalid(`File ${f.path} has invalid transform: ${f.transform}`);
  }

  return validateFileTransform(f);
}

function getAuthorityManifestInventory(sensorAuthority) {
  if (!sensorAuthority) return { paths: new Set(), bytes: 0 };
  const paths = new Set();
  let bytes = 0;

  const innerBytes = Buffer.byteLength(JSON.stringify(sensorAuthority) + '\n', 'utf8');
  paths.add('sensor-authority/manifest.json');
  bytes += innerBytes;

  if (sensorAuthority.companion?.path) {
    paths.add(sensorAuthority.companion.path);
  }

  if (Array.isArray(sensorAuthority.tables)) {
    for (const table of sensorAuthority.tables) {
      if (Array.isArray(table.chunks)) {
        for (const chunk of table.chunks) {
          if (chunk?.path) {
            paths.add(chunk.path);
            bytes += (chunk.size || 0);
          }
        }
      }
    }
  }

  return { paths, bytes };
}

function validateSensorAuthoritySubdocument(manifest, selectedTidSet, selectedCatSet) {
  if (manifest.sensor_authority === null) {
    if (selectedCatSet.has('sensor_authority')) {
      return invalid('manifest.sensor_authority must be present when sensor_authority category is included');
    }
    return null;
  }
  if (!selectedCatSet.has('sensor_authority')) {
    return invalid('manifest.sensor_authority present but sensor_authority category is not included');
  }
  const { validateDlaManifest } = require('./sensor-authority-dla');
  try {
    validateDlaManifest(manifest.sensor_authority);
  } catch (err) {
    return invalid(`sensor_authority subdocument validation failed: ${err.message}`);
  }
  const contextTerrariums = manifest.sensor_authority.context.terrariums;
  if (!Array.isArray(contextTerrariums) || contextTerrariums.length !== selectedTidSet.size ||
      !contextTerrariums.every(tid => selectedTidSet.has(tid))) {
    return invalid('sensor_authority context terrariums mismatch manifest selection terrariums');
  }
  return null;
}

function validateQuotasAndClosure(manifest, totalFilesBytes, entryNames, manifestBytes, seenFilePaths) {
  const manifestSize = typeof manifestBytes === 'number'
    ? manifestBytes
    : Buffer.byteLength(JSON.stringify(manifest));
  if (manifestSize > MAX_FILE_BYTES) {
    return invalid(`Manifest entry size ${manifestSize} exceeds maximum per-file limit of ${MAX_FILE_BYTES}`);
  }

  const authority = getAuthorityManifestInventory(manifest.sensor_authority);
  const totalBytes = totalFilesBytes + authority.bytes + manifestSize;

  if (totalBytes > MAX_TOTAL_BYTES) {
    return invalid(`Total uncompressed backup size ${totalBytes} exceeds quota of ${MAX_TOTAL_BYTES}`);
  }

  if (entryNames !== null) {
    if (!Array.isArray(entryNames)) {
      return invalid('entryNames must be an array of strings');
    }
    if (entryNames.length > MAX_TOTAL_ENTRIES) {
      return invalid(`Archive entries count ${entryNames.length} exceeds quota of ${MAX_TOTAL_ENTRIES}`);
    }
    const archiveSet = new Set();
    for (const name of entryNames) {
      if (typeof name !== 'string' || name.endsWith('/')) {
        return invalid(`Archive contains invalid entry name or directory alias: ${name}`);
      }
      if (archiveSet.has(name)) {
        return invalid(`Archive contains duplicate entry: ${name}`);
      }
      archiveSet.add(name);
    }
    if (!archiveSet.has('backup-manifest.json')) {
      return invalid('Archive is missing backup-manifest.json');
    }
    for (const f of manifest.files) {
      if (!archiveSet.has(f.path)) {
        return invalid(`Manifested file missing from archive entries: ${f.path}`);
      }
    }
    for (const authPath of authority.paths) {
      if (!archiveSet.has(authPath)) {
        return invalid(`Manifested sensor_authority entry missing from archive entries: ${authPath}`);
      }
    }
    for (const name of archiveSet) {
      if (name !== 'backup-manifest.json' && !seenFilePaths.has(name) && !authority.paths.has(name)) {
        return invalid(`Archive contains unmanifested entry: ${name}`);
      }
    }
  }

  return null;
}

function validateSelectiveManifest(manifest, entryNames = null, manifestBytes = null, options = {}) {
  const envErr = validateManifestEnvelope(manifest, options);
  if (envErr) return envErr;

  const selRes = validateSelection(manifest, options);
  if (selRes.error) return selRes;
  const { selectedTidSet, selectedCatSet } = selRes;

  const terrErr = validateTerrariumsAndDefaults(manifest, selectedTidSet);
  if (terrErr) return terrErr;

  const catErr = validateCategoriesStatus(manifest, selectedCatSet, options);
  if (catErr) return catErr;

  const authDocErr = validateSensorAuthoritySubdocument(manifest, selectedTidSet, selectedCatSet);
  if (authDocErr) return authDocErr;

  const exclErr = validateExclusionsAndOmissions(manifest);
  if (exclErr) return exclErr;

  if (!Array.isArray(manifest.files)) {
    return invalid('files must be an array');
  }
  if (manifest.files.length > MAX_FILE_ENTRIES) {
    return invalid(`Files entry count ${manifest.files.length} exceeds quota of ${MAX_FILE_ENTRIES}`);
  }

  const seenFilePaths = new Set();
  let totalFilesBytes = 0;

  for (const f of manifest.files) {
    const fileErr = validateFileEntry(f, manifest, selectedTidSet, selectedCatSet, seenFilePaths);
    if (fileErr) return fileErr;
    totalFilesBytes += f.size;
  }

  // A selective-v2 archive is only restorable by THIS build if it carries the registry it was
  // derived from. Without `notes/terrariums.json` every restore path rejects the archive (and the
  // strict archived-registry reader requires it), so an export must fail closed rather than produce
  // an unrestorable ZIP. The path-duplicate guard already rejects a second copy; this requires
  // exactly the one. validateFileEntry above has already checked that entry's category is core and
  // its terrarium_id is null.
  if (!seenFilePaths.has('notes/terrariums.json')) {
    return invalid('Manifest is missing the required notes/terrariums.json registry entry');
  }

  const quotaErr = validateQuotasAndClosure(manifest, totalFilesBytes, entryNames, manifestBytes, seenFilePaths);
  if (quotaErr) return quotaErr;

  return { valid: true, value: manifest };
}

module.exports = {
  MAX_TOTAL_ENTRIES,
  MAX_FILE_ENTRIES,
  MAX_TOTAL_BYTES,
  MAX_FILE_BYTES,
  ALLOWED_TOP_LEVEL_KEYS,
  ALLOWED_FILE_KEYS,
  parseSelectiveManifestBytes,
  validateSelectiveManifest,
  getAuthorityManifestInventory
};

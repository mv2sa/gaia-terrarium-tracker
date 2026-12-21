'use strict';

const {
  MAX_TOTAL_ENTRIES,
  MAX_FILE_ENTRIES,
  MAX_TOTAL_BYTES,
  MAX_FILE_BYTES,
  ALLOWED_TOP_LEVEL_KEYS,
  ALLOWED_FILE_KEYS,
  parseSelectiveManifestBytes,
  validateSelectiveManifest,
  getAuthorityManifestInventory
} = require('./backup-manifest-v2-validation');

const BACKUP_WIRE_FORMAT = 'terrarium-tracker-backup';
const BACKUP_FORMAT_VERSION_V2 = 2;
const BACKUP_SCOPE_SELECTIVE = 'selective';
const BACKUP_MANIFEST_ENTRY = 'backup-manifest.json';
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

const DEFAULT_V2_EXCLUSIONS = Object.freeze([
  'auth-protected-paths',
  'unselected-terrarium-trees',
  'unselected-categories',
  'operational-data',
  'environment-secrets'
]);

function buildSelectiveManifest(plan, staged, generatedAt = new Date().toISOString()) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.files)) {
    throw Object.assign(new Error('Invalid plan: plan with files array is required'), {
      code: 'BACKUP_MANIFEST_INVALID_PLAN'
    });
  }

  if (Array.isArray(plan.closureErrors) && plan.closureErrors.length > 0) {
    throw Object.assign(new Error(`Cannot build manifest with closure errors: ${JSON.stringify(plan.closureErrors)}`), {
      code: 'BACKUP_MANIFEST_CLOSURE_ERROR',
      closureErrors: plan.closureErrors
    });
  }

  if (typeof generatedAt !== 'string' || isNaN(Date.parse(generatedAt))) {
    throw Object.assign(new Error(`Invalid generatedAt timestamp: ${generatedAt}`), {
      code: 'BACKUP_MANIFEST_INVALID_TIMESTAMP'
    });
  }

  if (!staged || typeof staged !== 'object') {
    throw Object.assign(new Error('Staged metadata is required for buildSelectiveManifest'), {
      code: 'BACKUP_MANIFEST_MISSING_STAGED_METADATA'
    });
  }

  const stagedMap = new Map();
  if (Array.isArray(staged)) {
    for (const s of staged) {
      if (!s || typeof s !== 'object' || typeof s.path !== 'string') {
        throw Object.assign(new Error('Invalid staged record: missing path'), {
          code: 'BACKUP_MANIFEST_INVALID_STAGED_RECORD'
        });
      }
      if (stagedMap.has(s.path)) {
        throw Object.assign(new Error(`Duplicate staged record for path: ${s.path}`), {
          code: 'BACKUP_MANIFEST_DUPLICATE_STAGED_RECORD'
        });
      }
      stagedMap.set(s.path, s);
    }
  } else if (staged instanceof Map) {
    for (const [k, v] of staged.entries()) {
      stagedMap.set(k, v);
    }
  } else {
    for (const [k, v] of Object.entries(staged)) {
      stagedMap.set(k, v);
    }
  }

  const planPathSet = new Set(plan.files.map(f => f && f.path));
  for (const stagedPath of stagedMap.keys()) {
    if (!planPathSet.has(stagedPath)) {
      throw Object.assign(new Error(`Extra staged record not in plan: ${stagedPath}`), {
        code: 'BACKUP_MANIFEST_EXTRA_STAGED_RECORD'
      });
    }
  }

  const manifestFiles = plan.files.map(file => {
    if (!file || typeof file.path !== 'string') {
      throw Object.assign(new Error('Invalid plan file: missing path'), {
        code: 'BACKUP_MANIFEST_INVALID_PLAN_FILE'
      });
    }

    if (!stagedMap.has(file.path)) {
      throw Object.assign(new Error(`Missing staged metadata for file: ${file.path}`), {
        code: 'BACKUP_MANIFEST_MISSING_STAGED_METADATA'
      });
    }

    const stagedRecord = stagedMap.get(file.path);
    if (!Number.isSafeInteger(stagedRecord.size) || stagedRecord.size < 0) {
      throw Object.assign(new Error(`Invalid staged size for file ${file.path}: ${stagedRecord.size}`), {
        code: 'BACKUP_MANIFEST_INVALID_STAGED_METADATA'
      });
    }
    if (typeof stagedRecord.sha256 !== 'string' || !SHA256_HEX_REGEX.test(stagedRecord.sha256)) {
      throw Object.assign(new Error(`Invalid staged sha256 for file ${file.path}: ${stagedRecord.sha256}`), {
        code: 'BACKUP_MANIFEST_INVALID_STAGED_METADATA'
      });
    }

    const transform = stagedRecord.transform || file.transform || 'verbatim';
    const entry = {
      path: file.path,
      category: file.category,
      terrarium_id: file.terrariumId ?? null,
      size: stagedRecord.size,
      sha256: stagedRecord.sha256,
      transform
    };

    if (file.class) {
      entry.class = file.class;
    }

    if (transform === 'candidate-filter-v2') {
      const sourceSize = stagedRecord.source_size;
      const sourceSha = stagedRecord.source_sha256;
      if (!Number.isSafeInteger(sourceSize) || sourceSize < entry.size) {
        throw Object.assign(new Error(`candidate-filter file ${file.path} requires source_size >= archived size`), {
          code: 'BACKUP_MANIFEST_INVALID_STAGED_METADATA'
        });
      }
      if (typeof sourceSha !== 'string' || !SHA256_HEX_REGEX.test(sourceSha)) {
        throw Object.assign(new Error(`candidate-filter file ${file.path} requires valid 64-hex source_sha256`), {
          code: 'BACKUP_MANIFEST_INVALID_STAGED_METADATA'
        });
      }
      const cf = stagedRecord.candidate_filter;
      if (!cf || typeof cf !== 'object' || !Number.isSafeInteger(cf.dropped_rows) || cf.dropped_rows < 0 || !cf.unclassified ||
          !['oversize', 'invalid_utf8', 'unparseable'].every(key => Number.isSafeInteger(cf.unclassified[key]) && cf.unclassified[key] >= 0)) {
        throw Object.assign(new Error(`candidate-filter file ${file.path} requires explicit candidate_filter stats`), {
          code: 'BACKUP_MANIFEST_INVALID_STAGED_METADATA'
        });
      }
      entry.source_size = sourceSize;
      entry.source_sha256 = sourceSha;
      entry.candidate_filter = {
        dropped_rows: cf.dropped_rows,
        unclassified: {
          oversize: cf.unclassified.oversize,
          invalid_utf8: cf.unclassified.invalid_utf8,
          unparseable: cf.unclassified.unparseable
        }
      };
    } else if (transform === 'registry-subset-v2') {
      entry.derived_from = 'registry';
    }

    return entry;
  });

  const selectedTerrariums = plan.selection?.terrariums ||
    (Array.isArray(plan.terrariums) ? plan.terrariums.map(t => t.id).sort() : []);
  const selectedCategories = plan.selection?.categories ||
    (Array.isArray(plan.categories) ? plan.categories.filter(c => c.status === 'included').map(c => c.id) : []);

  return {
    format: BACKUP_WIRE_FORMAT,
    version: BACKUP_FORMAT_VERSION_V2,
    archive_scope: BACKUP_SCOPE_SELECTIVE,
    generated_at: generatedAt,
    selection: {
      terrariums: selectedTerrariums,
      categories: selectedCategories
    },
    terrariums: Array.isArray(plan.terrariums) ? plan.terrariums : [],
    default_terrarium: plan.defaultTerrarium ?? null,
    categories: Array.isArray(plan.categories) ? plan.categories : [],
    exclusions: Array.from(DEFAULT_V2_EXCLUSIONS),
    excluded_roots: Array.isArray(plan.excludedRoots) ? plan.excludedRoots : [],
    exclusions_summary: Array.isArray(plan.exclusionsSummary) ? plan.exclusionsSummary : [],
    omissions: Array.isArray(plan.omissions) ? plan.omissions : [],
    files: manifestFiles,
    sensor_authority: plan.sensorAuthority || null
  };
}

module.exports = {
  BACKUP_WIRE_FORMAT,
  BACKUP_FORMAT_VERSION_V2,
  BACKUP_SCOPE_SELECTIVE,
  BACKUP_MANIFEST_ENTRY,
  DEFAULT_V2_EXCLUSIONS,
  MAX_TOTAL_ENTRIES,
  MAX_FILE_ENTRIES,
  MAX_TOTAL_BYTES,
  MAX_FILE_BYTES,
  ALLOWED_TOP_LEVEL_KEYS,
  ALLOWED_FILE_KEYS,
  buildSelectiveManifest,
  validateSelectiveManifest,
  parseSelectiveManifestBytes,
  getAuthorityManifestInventory
};

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const acorn = require('acorn');
const {
  normalizePath,
  STATIC_CLOSURE_ROOTS,
  checkStaticImportClosure
} = require('./schema-import-parser');

const EXPECTED_OBJECT_COUNT = 168;
const EXPECTED_TABLE_COUNT = 47;
const EXPECTED_FINGERPRINT_SHA256 = '6e81fc1996e97c6d48e55705b157c40911c385f5f86730538ffea420f889145f';

const ROLES = Object.freeze({
  RUNTIME_WRITER: 'runtime_writer',
  RUNTIME_ADMISSION: 'runtime_admission',
  COMPAT_READER: 'compat_reader',
  OFFLINE_RECOVERY: 'offline_recovery',
  FROZEN_HISTORICAL_REFERENCE: 'frozen_historical_reference',
  DURABILITY_EXCEPTION: 'durability_exception',
  RESEARCH_WRITER: 'research_writer'
});

const CONTRACT_REGISTRY = Object.freeze([
  {
    id: 'sensor-authority-sqlite',
    axis: 'DB',
    description: 'Sensor authority SQLite schema and user_version',
    currentVersion: 10,
    allowedHistoricalVersions: [8, 9],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER,
    compatReaderVersions: [8, 9],
    offlineRecoveryPaths: [
      'scripts/sensor-authority-v10-offline-migration.js',
      'scripts/sensor-logical-series-offline-domain.js',
      'scripts/migrate-sensor-authority-v9.js',
      'scripts/migrate-sensor-authority-v10.js'
    ],
    offlineStorePaths: [
      'lib/sensor-authority-store-v8.js',
      'lib/sensor-authority-store-v9.js'
    ],
    frozenHistoricalReferencePaths: [
      'lib/sensor-authority-schema-v8.js',
      'lib/sensor-authority-schema-v9.js'
    ]
  },
  {
    id: 'sensor-logical-series-companion',
    axis: 'companion',
    description: 'Sensor logical series companion document format',
    currentVersion: 2,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER,
    durabilityException: {
      version: 1,
      readerPaths: [
        'lib/sensor-logical-series-v2-domain.js',
        'lib/sensor-logical-series-v2-canonical.js'
      ],
      rationale: 'v1 companion document read admission for historical durability forever; never written'
    }
  },
  {
    id: 'backup-archive-manifest',
    axis: 'manifest',
    description: 'Backup archive manifest version (v1 reader preserved for historical durability forever)',
    currentVersion: 2,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER,
    durabilityException: {
      version: 1,
      readerPaths: [
        'lib/restore-preview.js',
        'lib/restore-protected-preview.js'
      ],
      rationale: 'v1 backup archive reader for historical durability forever; never written'
    }
  },
  {
    id: 'sensor-authority-dla-archive',
    axis: 'DLA',
    description: 'Sensor authority DLA archive format envelope version',
    currentVersion: 1,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  },
  {
    id: 'sensor-recovery-r1',
    axis: 'R1DB',
    description: 'Sensor recovery R1 local replica database version',
    currentVersion: 1,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  },
  {
    id: 'sensor-provisioning',
    axis: 'provisioning',
    description: 'Sensor provisioning signature and envelope format',
    currentVersion: 2,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  },
  {
    id: 'sensor-assignment-protocol',
    axis: 'assignment',
    description: 'Sensor assignment machine protocol and response format',
    currentVersion: 3,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  },
  {
    id: 'sensor-recovery-transport',
    axis: 'transport',
    description: 'Sensor recovery canonical transport and envelope format',
    currentVersion: 1,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  },
  {
    id: 'blue-whale-research-db',
    axis: 'researchDB',
    description: 'Blue Whale research database pilot contract version',
    currentVersion: 11,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RESEARCH_WRITER,
    scope: 'tools/blue-whale/',
    rationale: 'Research contract 11 is an independent research axis and must not become production authority'
  },
  {
    id: 'vision-analysis-raster',
    axis: 'analysisraster',
    description: 'Vision analysis raster profile version',
    currentVersion: 1,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  },
  {
    id: 'vision-stabilization-admission',
    axis: 'admission',
    description: 'Vision timelapse stabilization sequence motion admission profile version',
    currentVersion: 'v5',
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_ADMISSION,
    frozenHistoricalReferencePaths: [
      'vision/tests/references/__init__.py',
      'vision/tests/references/admission.py',
      'vision/tests/references/admission_v3.py',
      'vision/tests/references/motion.py',
      'vision/tests/references/stabilization.py',
      'vision/tests/stabilization_admission_v4_fixtures.py'
    ]
  },
  {
    id: 'app-data-format-marker',
    description: 'Installation state app-data-format version marker',
    currentVersion: 2,
    allowedHistoricalVersions: [1],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  },
  {
    id: 'enclosure-occupancy-baseline',
    description: 'Per-terrarium enclosure occupancy baseline schema version',
    currentVersion: 2,
    allowedHistoricalVersions: [1],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  },
  {
    id: 'resident-weight-ledger',
    description: 'Resident weight ledger schema version',
    currentVersion: 2,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  },
  {
    id: 'resident-length-ledger',
    description: 'Resident length ledger schema version',
    currentVersion: 1,
    allowedHistoricalVersions: [],
    maxHistoricalWindow: 2,
    role: ROLES.RUNTIME_WRITER
  }
]);

const DECLARED_LIB_VERSIONED_FILES = new Set([
  'lib/sensor-authority-schema-v8.js',
  'lib/sensor-authority-store-v8.js',
  'lib/sensor-authority-schema-v9.js',
  'lib/sensor-authority-store-v9.js',
  'lib/sensor-authority-schema-v10.js',
  'lib/sensor-authority-store-v10.js',
  'lib/sensor-authority-current-schema.js',
  'lib/migrate-sensor-authority-v9.js',
  'lib/migrate-sensor-authority-v10.js',
  'lib/backup-manifest-v2.js'
]);

function parseVersionNumber(val) {
  if (typeof val === 'number') return val;
  const match = /^v?(\d+)$/i.exec(String(val || '').trim());
  return match ? parseInt(match[1], 10) : NaN;
}

function normalizeSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').trim();
}

function objectType(sql) {
  const match = /^CREATE(?: UNIQUE)? (TABLE|INDEX|TRIGGER|VIEW)\b/i.exec(sql);
  return match ? match[1].toLowerCase() : 'unknown';
}

function validateContractBaseline(contract, seenIds, validRoles, violations) {
  if (!contract || typeof contract !== 'object') {
    violations.push({ rule: 'invalid-contract-entry', message: 'Contract entry must be a valid object.' });
    return null;
  }

  if (!contract.id || typeof contract.id !== 'string') {
    violations.push({ rule: 'missing-contract-id', message: 'Contract entry missing required id.' });
    return null;
  }

  if (seenIds.has(contract.id)) {
    violations.push({
      rule: 'duplicate-contract-id',
      contractId: contract.id,
      message: `Duplicate contract ID "${contract.id}" detected in contract registry.`
    });
  }
  seenIds.add(contract.id);

  if (contract.grandfatheredPredecessors) {
    violations.push({
      rule: 'grandfather-blanket-rejected',
      contractId: contract.id,
      message: `Contract "${contract.id}" declares grandfatheredPredecessors; blanket exemptions are forbidden under CH-05.`
    });
  }

  if (!contract.role || !validRoles.has(contract.role)) {
    violations.push({
      rule: 'unknown-contract-role',
      contractId: contract.id,
      message: `Contract "${contract.id}" has invalid or unclassified role "${contract.role}".`
    });
  }

  if (contract.currentVersion === undefined || contract.currentVersion === null || contract.maxHistoricalWindow === undefined) {
    violations.push({
      rule: 'missing-contract-baseline',
      contractId: contract.id,
      message: `Contract "${contract.id}" missing currentVersion or maxHistoricalWindow baseline.`
    });
  }

  const currentNum = parseVersionNumber(contract.currentVersion);
  if (Number.isNaN(currentNum) || currentNum <= 0) {
    violations.push({
      rule: 'invalid-version-format',
      contractId: contract.id,
      message: `Contract "${contract.id}" declares invalid or NaN currentVersion "${contract.currentVersion}".`
    });
  }

  if (!Number.isInteger(contract.maxHistoricalWindow) || contract.maxHistoricalWindow < 0 || contract.maxHistoricalWindow > 2) {
    violations.push({
      rule: 'invalid-max-historical-window',
      contractId: contract.id,
      message: `Contract "${contract.id}" maxHistoricalWindow must be an integer between 0 and 2 (found ${contract.maxHistoricalWindow}).`
    });
  }

  return currentNum;
}

function validateHistoricalVersions(contract, currentNum, violations) {
  const hist = Array.isArray(contract.allowedHistoricalVersions) ? contract.allowedHistoricalVersions : [];

  if (hist.length > (contract.maxHistoricalWindow ?? 2)) {
    violations.push({
      rule: 'exceeded-historical-window',
      contractId: contract.id,
      message: `Contract "${contract.id}" declares ${hist.length} historical versions, exceeding maxHistoricalWindow of ${contract.maxHistoricalWindow}.`
    });
  }

  const seenHist = new Set();
  for (const v of hist) {
    const vStr = String(v);
    if (seenHist.has(vStr)) {
      violations.push({
        rule: 'duplicate-historical-version',
        contractId: contract.id,
        message: `Contract "${contract.id}" declares duplicate historical version "${vStr}".`
      });
    }
    seenHist.add(vStr);

    const hNum = parseVersionNumber(v);
    if (Number.isNaN(hNum) || hNum <= 0) {
      violations.push({
        rule: 'invalid-version-format',
        contractId: contract.id,
        message: `Contract "${contract.id}" historical version "${v}" is invalid or NaN.`
      });
      continue;
    }

    if (!Number.isNaN(currentNum)) {
      if (hNum >= currentNum) {
        violations.push({
          rule: 'future-or-invalid-historical-version',
          contractId: contract.id,
          message: `Contract "${contract.id}" historical version "${v}" cannot be greater than or equal to currentVersion "${contract.currentVersion}".`
        });
      }
      if (currentNum - hNum > contract.maxHistoricalWindow) {
        violations.push({
          rule: 'exceeded-historical-window',
          contractId: contract.id,
          message: `Contract "${contract.id}" historical version "${v}" exceeds maxHistoricalWindow of ${contract.maxHistoricalWindow}, exceeding maxHistoricalWindow of ${contract.maxHistoricalWindow}.`
        });
      }
    }
  }
}

function validateDurabilityExceptions(contract, seenExceptions, violations) {
  if (!contract.durabilityException) return;
  const de = contract.durabilityException;
  const key = `${contract.id}:${de.version}`;

  if (seenExceptions.has(key)) {
    violations.push({
      rule: 'duplicate-durability-exception',
      contractId: contract.id,
      message: `Duplicate durability exception for version ${de.version} on contract "${contract.id}".`
    });
  }
  seenExceptions.add(key);

  if (!de.readerPaths || !Array.isArray(de.readerPaths) || de.readerPaths.length === 0 || !de.rationale) {
    violations.push({
      rule: 'invalid-durability-exception',
      contractId: contract.id,
      message: `Contract "${contract.id}" durability exception missing readerPaths or rationale.`
    });
  }
}

function validateWindowLimits(registry, violations) {
  if (!Array.isArray(registry)) {
    violations.push({ rule: 'invalid-registry', message: 'CONTRACT_REGISTRY must be an array.' });
    return;
  }

  const VALID_ROLES = new Set(Object.values(ROLES));
  const seenIds = new Set();
  const seenExceptions = new Set();

  for (const contract of registry) {
    const currentNum = validateContractBaseline(contract, seenIds, VALID_ROLES, violations);
    if (contract && typeof contract === 'object') {
      validateHistoricalVersions(contract, currentNum, violations);
      validateDurabilityExceptions(contract, seenExceptions, violations);
    }
  }
}

function scanLibDirectory(dir, root, violations) {
  if (!fs.existsSync(dir)) return;
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relPath = normalizePath(path.relative(root, fullPath));

    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== '.git') {
        scanLibDirectory(fullPath, root, violations);
      }
    } else if (entry.isFile()) {
      if (/-(?:v\d+|version\d+)\.(?:js|mjs)$/i.test(entry.name)) {
        if (!DECLARED_LIB_VERSIONED_FILES.has(relPath)) {
          violations.push({
            rule: 'undeclared-schema-version-file',
            file: relPath,
            message: `Undeclared schema version file detected in lib/: "${relPath}". All versioned contracts must be explicitly registered.`
          });
        }
      }
      if (/-(?:v11)\.(?:js|mjs)$/i.test(entry.name)) {
        violations.push({
          rule: 'unauthorized-v11-production-file',
          file: relPath,
          message: `Unauthorized production V11 schema/store file detected in lib/: "${relPath}". Research contract 11 must not become production authority.`
        });
      }
    }
  }
}

function checkRegistryUnversionedContract(root, violations) {
  const candidatePaths = [
    path.join(root, 'notes', 'terrariums.json'),
    path.join(root, 'terrariums.json')
  ];

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (Object.prototype.hasOwnProperty.call(parsed, 'schema_version')) {
          violations.push({
            rule: 'synthetic-schema-version',
            file: normalizePath(path.relative(root, candidate)),
            message: `Synthetic schema_version stamp detected on unversioned registry "${candidate}". Chronos policy prohibits stamping unversioned registries.`
          });
        }
      } catch (_) {}
    }
  }
}

function checkJsConfigSelector(configPath, root, violations) {
  if (!fs.existsSync(configPath)) {
      violations.push({
        rule: 'missing-selector-file',
        file: normalizePath(path.relative(root, configPath)),
        message: `Selector file "${configPath}" is missing.`
      });
    return;
  }

  const code = fs.readFileSync(configPath, 'utf8');
  let ast;
  try {
    ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (err) {
    violations.push({
      rule: 'selector-parse-error',
      file: normalizePath(path.relative(root, configPath)),
      message: `Failed to parse selector AST: ${err.message}`
    });
    return;
  }

  let defaultVersion = null;
  let guardedVersion = null;
  let hasThrow = false;

  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'VariableDeclarator' && node.id?.name === 'runtimeSchema') {
      if (node.init?.type === 'ConditionalExpression' && node.init.consequent?.type === 'Literal') {
        defaultVersion = node.init.consequent.value;
      }
    }
    if (node.type === 'IfStatement') {
      const test = node.test;
      if (test?.type === 'BinaryExpression' && (test.operator === '!==' || test.operator === '!=')) {
        if (test.left?.name === 'runtimeSchema' && test.right?.type === 'Literal') {
          guardedVersion = test.right.value;
          hasThrow = node.consequent?.type === 'ThrowStatement';
        }
      }
    }
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'range') continue;
      const c = node[k];
      if (Array.isArray(c)) c.forEach(walk);
      else if (c && typeof c === 'object') walk(c);
    }
  }

  walk(ast);

  if (defaultVersion !== 'v10' || guardedVersion !== 'v10' || !hasThrow) {
    violations.push({
      rule: 'invalid-runtime-selector',
      file: normalizePath(path.relative(root, configPath)),
      message: `sensor-authority-config.js must require v10 runtimeSchema (found default: ${defaultVersion}, guarded: ${guardedVersion}).`
    });
  }
}

const PY_ADMISSION_SELECTOR_PARSER = `
import sys, json, ast

source = sys.stdin.read()
try:
    tree = ast.parse(source)
except Exception as e:
    sys.stdout.write(json.dumps({'error': str(e), 'found': False}))
    sys.exit(0)

found_guard = False
default_val = None
comp_val = None

for node in ast.walk(tree):
    if isinstance(node, ast.FunctionDef) and node.name == 'get_admission_profile':
        for stmt in node.body:
            if isinstance(stmt, ast.If) and isinstance(stmt.test, ast.Compare):
                test = stmt.test
                if len(test.ops) == 1 and isinstance(test.ops[0], ast.NotEq):
                    left = test.left
                    if isinstance(left, ast.Call) and isinstance(left.func, ast.Attribute) and left.func.attr == 'get':
                        if len(left.args) == 2 and isinstance(left.args[0], ast.Constant) and left.args[0].value == 'version':
                            default_val = left.args[1].value if isinstance(left.args[1], ast.Constant) else None
                            comp_val = test.comparators[0].value if isinstance(test.comparators[0], ast.Constant) else None
                            if (default_val == 5 and comp_val == 5
                                    and len(stmt.body) == 1
                                    and isinstance(stmt.body[0], ast.Raise)):
                                found_guard = True

sys.stdout.write(json.dumps({'error': None, 'found': found_guard, 'default': default_val, 'comparator': comp_val}))
`;

function checkPythonAdmissionSelector(visionPath, root, violations) {
  if (!fs.existsSync(visionPath)) {
      violations.push({
        rule: 'missing-selector-file',
        file: normalizePath(path.relative(root, visionPath)),
        message: `Admission selector file "${visionPath}" is missing.`
      });
    return;
  }

  const code = fs.readFileSync(visionPath, 'utf8');
  const result = spawnSync('python3', ['-c', PY_ADMISSION_SELECTOR_PARSER], {
    input: code,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  });

  if (result.status !== 0 || !result.stdout) {
    violations.push({
      rule: 'selector-parse-error',
      file: normalizePath(path.relative(root, visionPath)),
      message: 'Python admission selector AST parser failed.'
    });
    return;
  }

  try {
    const parsed = JSON.parse(result.stdout);
    if (!parsed.found) {
      violations.push({
        rule: 'invalid-runtime-selector',
        file: normalizePath(path.relative(root, visionPath)),
        message: `stabilization_admission.py must enforce version 5 (found default: ${parsed.default}, required: ${parsed.comparator}).`
      });
    }
  } catch (err) {
    violations.push({
      rule: 'selector-parse-error',
      file: normalizePath(path.relative(root, visionPath)),
      message: `Failed to parse Python selector result: ${err.message}`
    });
  }
}

function checkStaticSelectors(root, violations, options = {}) {
  const configPath = options.configPath || path.join(root, 'lib', 'sensor-authority-config.js');
  checkJsConfigSelector(configPath, root, violations);

  const visionPath = options.visionPath || path.join(root, 'vision', 'stabilization_admission.py');
  checkPythonAdmissionSelector(visionPath, root, violations);
}

function checkSchemaFingerprint(root, violations, options = {}) {
  const schemaPath = options.schemaPath || path.join(root, 'lib', 'sensor-authority-current-schema.js');
  if (!fs.existsSync(schemaPath)) return;

  const code = fs.readFileSync(schemaPath, 'utf8');
  let ast;
  try {
    ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (err) {
    violations.push({
      rule: 'schema-syntax-error',
      file: normalizePath(path.relative(root, schemaPath)),
      message: `Failed to parse schema AST: ${err.message}`
    });
    return;
  }

  let declaredSha = null;
  let staticEntries = null;
  let tableNames = null;

  for (const stmt of ast.body) {
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) {
        if (decl.id.name === 'TARGET_FINGERPRINT_SHA256' && decl.init?.type === 'Literal') {
          declaredSha = decl.init.value;
        }
        if (decl.id.name === 'STATIC_OBJECT_ENTRIES') {
          let arr = decl.init;
          if (arr?.type === 'CallExpression' && arr.arguments[0]?.type === 'ArrayExpression') {
            arr = arr.arguments[0];
          }
          if (arr?.type === 'ArrayExpression') {
            staticEntries = [];
            for (const el of arr.elements) {
              if (el.type === 'ArrayExpression' && el.elements.length >= 2 &&
                  el.elements[0].type === 'Literal' && el.elements[1].type === 'Literal') {
                staticEntries.push([el.elements[0].value, el.elements[1].value]);
              }
            }
          }
        }
        if (decl.id.name === 'TABLE_NAMES') {
          let arr = decl.init;
          if (arr?.type === 'CallExpression' && arr.arguments[0]?.type === 'ArrayExpression') {
            arr = arr.arguments[0];
          }
          if (arr?.type === 'ArrayExpression') {
            tableNames = arr.elements.map(el => (el.type === 'Literal' ? el.value : null)).filter(Boolean);
          }
        }
      }
    }
  }

  if (declaredSha !== EXPECTED_FINGERPRINT_SHA256) {
    violations.push({
      rule: 'schema-fingerprint-mismatch',
      file: normalizePath(path.relative(root, schemaPath)),
      message: `Declared fingerprint mismatch: found "${declaredSha}", expected "${EXPECTED_FINGERPRINT_SHA256}".`
    });
  }

  if (!staticEntries || staticEntries.length !== EXPECTED_OBJECT_COUNT) {
    violations.push({
      rule: 'schema-fingerprint-mismatch',
      file: normalizePath(path.relative(root, schemaPath)),
      message: `Static object count mismatch: expected ${EXPECTED_OBJECT_COUNT}, extracted ${staticEntries ? staticEntries.length : 0}.`
    });
  }

  if (!tableNames || tableNames.length !== EXPECTED_TABLE_COUNT) {
    violations.push({
      rule: 'schema-fingerprint-mismatch',
      file: normalizePath(path.relative(root, schemaPath)),
      message: `Table names count mismatch: expected ${EXPECTED_TABLE_COUNT}, extracted ${tableNames ? tableNames.length : 0}.`
    });
  }

  if (staticEntries) {
    const computedFingerprint = staticEntries
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, sql]) => `${objectType(sql)}:${name}:${normalizeSql(sql)}`);
    const computedSha = crypto.createHash('sha256').update(JSON.stringify(computedFingerprint)).digest('hex');

    if (computedSha !== EXPECTED_FINGERPRINT_SHA256) {
      violations.push({
        rule: 'schema-fingerprint-mismatch',
        file: normalizePath(path.relative(root, schemaPath)),
        message: `Computed SHA-256 of extracted DDL (${computedSha}) does not match expected fingerprint (${EXPECTED_FINGERPRINT_SHA256}).`
      });
    }
  }
}

/**
 * Static Durability Gate (Inventory and Structural Presence Check):
 * Verifies that code references to approved historical durability exceptions
 * (backup archive manifest v1 reader and companion document v1 admission)
 * exist at declared structural reader paths.
 *
 * NOTE ON ASSURANCE BOUNDARIES:
 * Static AST and string checks verify structural presence and entry points only.
 * They do not and cannot constitute dynamic behavioral proof of lossless recovery.
 * Authoritative behavioral reader proof is provided exclusively by the dedicated
 * test suites:
 * - tests/backup-export.test.js & tests/restore-preview.test.js (manifest v1 archive recovery)
 * - tests/chronos-logical-current-closure.test.js (v1 companion document admission)
 * - tests/chronos-backup-default-v2.test.js (v2 default writer behavior)
 */
function checkDurabilityExceptions(root, violations) {
  const restorePreview = path.join(root, 'lib', 'restore-preview.js');
  const restoreProtected = path.join(root, 'lib', 'restore-protected-preview.js');
  let hasBackupV1Reader = false;
  let checkedBackup = false;

  for (const file of [restorePreview, restoreProtected]) {
    if (fs.existsSync(file)) {
      checkedBackup = true;
      const code = fs.readFileSync(file, 'utf8');
      if (code.includes('manifest.version === 1') || code.includes('BACKUP_FORMAT_VERSION') || code.includes("manifest['version'] === 1")) {
        hasBackupV1Reader = true;
        break;
      }
    }
  }

  if (checkedBackup && !hasBackupV1Reader) {
    violations.push({
      rule: 'durability-exception-broken',
      file: 'lib/restore-preview.js',
      message: 'Historical durability exception broken: backup archive manifest v1 reader must remain preserved forever.'
    });
  }

  const companionCanonical = path.join(root, 'lib', 'sensor-logical-series-v2-canonical.js');
  const companionDomain = path.join(root, 'lib', 'sensor-logical-series-v2-domain.js');
  let hasCompanionV1Reader = false;
  let checkedCompanion = false;

  for (const file of [companionCanonical, companionDomain]) {
    if (fs.existsSync(file)) {
      checkedCompanion = true;
      const code = fs.readFileSync(file, 'utf8');
      if (code.includes('raw.version === 1') || code.includes('archive_version === 1') || code.includes('archiveVersion === 1')) {
        hasCompanionV1Reader = true;
        break;
      }
    }
  }

  if (checkedCompanion && !hasCompanionV1Reader) {
    violations.push({
      rule: 'durability-exception-broken',
      file: 'lib/sensor-logical-series-v2-canonical.js',
      message: 'Historical durability exception broken: companion archive v1 document admission must remain preserved forever.'
    });
  }
}

function checkSchemaVersions({ root = process.cwd(), registry = CONTRACT_REGISTRY, customRoots = null, selectorOptions = {}, fingerprintOptions = {} } = {}) {
  const resolvedRoot = path.resolve(root);
  const violations = [];

  validateWindowLimits(registry, violations);
  scanLibDirectory(path.join(resolvedRoot, 'lib'), resolvedRoot, violations);
  checkRegistryUnversionedContract(resolvedRoot, violations);
  checkStaticSelectors(resolvedRoot, violations, selectorOptions);
  checkDurabilityExceptions(resolvedRoot, violations);
  checkSchemaFingerprint(resolvedRoot, violations, fingerprintOptions);
  checkStaticImportClosure(resolvedRoot, violations, customRoots);

  return {
    ok: violations.length === 0,
    registryCount: registry.length,
    violations
  };
}

module.exports = {
  ROLES,
  CONTRACT_REGISTRY,
  DECLARED_LIB_VERSIONED_FILES,
  STATIC_CLOSURE_ROOTS,
  EXPECTED_OBJECT_COUNT,
  EXPECTED_TABLE_COUNT,
  EXPECTED_FINGERPRINT_SHA256,
  normalizePath,
  validateWindowLimits,
  scanLibDirectory,
  checkRegistryUnversionedContract,
  checkStaticSelectors,
  checkSchemaFingerprint,
  checkDurabilityExceptions,
  checkStaticImportClosure,
  checkSchemaVersions
};

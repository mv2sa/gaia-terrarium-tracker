'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  checkSchemaVersions,
  CONTRACT_REGISTRY,
  DECLARED_LIB_VERSIONED_FILES,
  ROLES,
  STATIC_CLOSURE_ROOTS,
  EXPECTED_OBJECT_COUNT,
  EXPECTED_TABLE_COUNT,
  EXPECTED_FINGERPRINT_SHA256,
  checkStaticImportClosure,
  checkStaticSelectors,
  checkSchemaFingerprint,
  validateWindowLimits
} = require('../scripts/check-schema-versions');

describe('Chronos Schema Version Policy Guard (scripts/check-schema-versions.js)', () => {
  let tempDir;
  let shimRoot;
  const repoRoot = path.resolve(__dirname, '..');

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chronos-schema-test-'));

    // Isolate shim in tempDir/shim so tests writing to tempDir/lib don't touch symlinks
    shimRoot = path.join(tempDir, 'shim');
    fs.mkdirSync(shimRoot, { recursive: true });
    fs.symlinkSync(path.join(repoRoot, 'lib'), path.join(shimRoot, 'lib'));
    fs.symlinkSync(path.join(repoRoot, 'scripts'), path.join(shimRoot, 'scripts'));
    fs.symlinkSync(path.join(repoRoot, 'vision'), path.join(shimRoot, 'vision'));
    fs.symlinkSync(path.join(repoRoot, 'package.json'), path.join(shimRoot, 'package.json'));

    fs.mkdirSync(path.join(shimRoot, 'tests'), { recursive: true });
    fs.symlinkSync(path.join(repoRoot, 'tests/helpers'), path.join(shimRoot, 'tests/helpers'));

    // Materialize all .fixture counterexamples into their exact .js / .py names in shimRoot
    const fixturesDir = path.join(repoRoot, 'tests/fixtures/chronos-schema-policy');
    function materializeAll(dir, targetBase) {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        const dest = path.join(targetBase, ent.name);
        if (ent.isDirectory()) {
          fs.mkdirSync(dest, { recursive: true });
          materializeAll(full, dest);
        } else if (ent.isFile() && ent.name.endsWith('.fixture')) {
          const unSuffixedName = ent.name.slice(0, -'.fixture'.length);
          fs.copyFileSync(full, path.join(targetBase, unSuffixedName));
        }
      }
    }
    const targetFixturesDir = path.join(shimRoot, 'tests/fixtures/chronos-schema-policy');
    fs.mkdirSync(targetFixturesDir, { recursive: true });
    materializeAll(fixturesDir, targetFixturesDir);
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  });

  test('passes cleanly on repository contracts', () => {
    const result = checkSchemaVersions({ root: repoRoot });
    expect(result.ok).toBe(true);
    expect(result.violations).toHaveLength(0);
    expect(result.registryCount).toBe(CONTRACT_REGISTRY.length);
  });

  test('contains exact 168 declared objects and 47 tables with recomputed static AST fingerprint', () => {
    const schemaModule = require('../lib/sensor-authority-current-schema');
    expect(schemaModule.TABLE_NAMES).toHaveLength(EXPECTED_TABLE_COUNT);
    expect(schemaModule.CURRENT_V10_OBJECTS.size).toBe(EXPECTED_OBJECT_COUNT);
    expect(schemaModule.TARGET_FINGERPRINT_SHA256).toBe(EXPECTED_FINGERPRINT_SHA256);
    expect(EXPECTED_FINGERPRINT_SHA256).toBe('6e81fc1996e97c6d48e55705b157c40911c385f5f86730538ffea420f889145f');

    const violations = [];
    checkSchemaFingerprint(repoRoot, violations);
    expect(violations).toHaveLength(0);
  });

  test('static AST fingerprint detects DDL mutation when constant hash string is left unchanged', () => {
    const realSchemaPath = path.join(repoRoot, 'lib/sensor-authority-current-schema.js');
    const realCode = fs.readFileSync(realSchemaPath, 'utf8');

    // Mutate a DDL statement in STATIC_OBJECT_ENTRIES while keeping TARGET_FINGERPRINT_SHA256 untouched
    const mutatedCode = realCode.replace(
      'CREATE TABLE sensor_producers',
      'CREATE TABLE sensor_producers_mutated'
    );
    const mockSchema = path.join(tempDir, 'mutated-schema.js');
    fs.writeFileSync(mockSchema, mutatedCode);

    const violations = [];
    checkSchemaFingerprint(tempDir, violations, { schemaPath: mockSchema });
    expect(violations.some(v => v.rule === 'schema-fingerprint-mismatch')).toBe(true);
    expect(violations.find(v => v.rule === 'schema-fingerprint-mismatch').message)
      .toContain('does not match expected fingerprint');
  });

  test('static AST fingerprint detects mutated constant hash string', () => {
    const realSchemaPath = path.join(repoRoot, 'lib/sensor-authority-current-schema.js');
    const realCode = fs.readFileSync(realSchemaPath, 'utf8');

    const mutatedCode = realCode.replace(
      EXPECTED_FINGERPRINT_SHA256,
      '0000000000000000000000000000000000000000000000000000000000000000'
    );
    const mockSchema = path.join(tempDir, 'mutated-hash.js');
    fs.writeFileSync(mockSchema, mutatedCode);

    const violations = [];
    checkSchemaFingerprint(tempDir, violations, { schemaPath: mockSchema });
    expect(violations.some(v => v.rule === 'schema-fingerprint-mismatch')).toBe(true);
  });

  test('verifies durability exceptions preserved for backup v1 and companion doc v1 read', () => {
    const restorePreview = fs.readFileSync(path.join(repoRoot, 'lib/restore-preview.js'), 'utf8');
    expect(restorePreview).toMatch(/manifest\.version\s*!==\s*BACKUP_FORMAT_VERSION|manifest\.version\s*===\s*1/);

    const companionCanonical = fs.readFileSync(path.join(repoRoot, 'lib/sensor-logical-series-v2-canonical.js'), 'utf8');
    expect(companionCanonical).toContain('raw.version === 1');
  });

  test('exports valid contract registry with 11 independent axes and accurate role metadata', () => {
    expect(Array.isArray(CONTRACT_REGISTRY)).toBe(true);
    expect(CONTRACT_REGISTRY.length).toBeGreaterThanOrEqual(11);

    const axes = new Map(CONTRACT_REGISTRY.map(c => [c.axis || c.id, c]));
    expect(axes.get('DB')).toMatchObject({
      axis: 'DB',
      currentVersion: 10,
      role: ROLES.RUNTIME_WRITER,
      compatReaderVersions: [8, 9]
    });
    expect(axes.get('companion')).toMatchObject({ axis: 'companion', currentVersion: 2, role: ROLES.RUNTIME_WRITER });
    expect(axes.get('manifest')).toMatchObject({ axis: 'manifest', currentVersion: 2, role: ROLES.RUNTIME_WRITER });
    expect(axes.get('DLA')).toMatchObject({ axis: 'DLA', currentVersion: 1, role: ROLES.RUNTIME_WRITER });
    expect(axes.get('R1DB')).toMatchObject({ axis: 'R1DB', currentVersion: 1, role: ROLES.RUNTIME_WRITER });
    expect(axes.get('provisioning')).toMatchObject({ axis: 'provisioning', currentVersion: 2, role: ROLES.RUNTIME_WRITER });
    expect(axes.get('assignment')).toMatchObject({ axis: 'assignment', currentVersion: 3, role: ROLES.RUNTIME_WRITER });
    expect(axes.get('transport')).toMatchObject({ axis: 'transport', currentVersion: 1, role: ROLES.RUNTIME_WRITER });
    expect(axes.get('researchDB')).toMatchObject({ axis: 'researchDB', currentVersion: 11, role: ROLES.RESEARCH_WRITER, scope: 'tools/blue-whale/' });
    expect(axes.get('analysisraster')).toMatchObject({ axis: 'analysisraster', currentVersion: 1, role: ROLES.RUNTIME_WRITER });
    expect(axes.get('admission')).toMatchObject({ axis: 'admission', currentVersion: 'v5', role: ROLES.RUNTIME_ADMISSION });

    // DB 8/9 runtime stores classified as offline recovery, not frozen historical reference
    const dbContract = axes.get('DB');
    expect(dbContract.offlineStorePaths).toContain('lib/sensor-authority-store-v8.js');
    expect(dbContract.offlineStorePaths).toContain('lib/sensor-authority-store-v9.js');
    expect(dbContract.frozenHistoricalReferencePaths).not.toContain('lib/sensor-authority-store-v8.js');
    expect(dbContract.frozenHistoricalReferencePaths).not.toContain('lib/sensor-authority-store-v9.js');
    expect(dbContract.offlineRecoveryPaths).toContain('scripts/sensor-authority-v10-offline-migration.js');
    expect(dbContract.offlineRecoveryPaths).toContain('scripts/sensor-logical-series-offline-domain.js');

    // Vision admission historical references include all 4 files + __init__.py
    const admissionContract = axes.get('admission');
    expect(admissionContract.frozenHistoricalReferencePaths).toContain('vision/tests/references/__init__.py');
    expect(admissionContract.frozenHistoricalReferencePaths).toContain('vision/tests/references/admission.py');
    expect(admissionContract.frozenHistoricalReferencePaths).toContain('vision/tests/references/admission_v3.py');
    expect(admissionContract.frozenHistoricalReferencePaths).toContain('vision/tests/references/motion.py');
    expect(admissionContract.frozenHistoricalReferencePaths).toContain('vision/tests/references/stabilization.py');
    // vision/stabilization_validation_tracks.py is CURRENT production math, NOT a frozen reference!
    expect(admissionContract.frozenHistoricalReferencePaths).not.toContain('vision/stabilization_validation_tracks.py');

    // Legacy IDs preserved for compatibility
    const ids = new Set(CONTRACT_REGISTRY.map(c => c.id));
    expect(ids.has('sensor-authority-sqlite')).toBe(true);
    expect(ids.has('app-data-format-marker')).toBe(true);
    expect(ids.has('enclosure-occupancy-baseline')).toBe(true);
    expect(ids.has('backup-archive-manifest')).toBe(true);
    expect(ids.has('sensor-authority-dla-archive')).toBe(true);
    expect(ids.has('sensor-recovery-r1')).toBe(true);
    expect(ids.has('resident-weight-ledger')).toBe(true);
    expect(ids.has('resident-length-ledger')).toBe(true);
    expect(ids.has('vision-stabilization-admission')).toBe(true);
  });

  test('allows researchDB 11 in tools/blue-whale without falsely banning as production 11', () => {
    const researchContract = CONTRACT_REGISTRY.find(c => c.axis === 'researchDB');
    expect(researchContract).toBeDefined();
    expect(researchContract.currentVersion).toBe(11);
    expect(researchContract.scope).toBe('tools/blue-whale/');
  });

  test('rejects grandfatheredPredecessors blanket exemption', () => {
    const invalidRegistry = [
      {
        id: 'blanket-exempt',
        axis: 'test-axis',
        currentVersion: 'v5',
        role: ROLES.RUNTIME_ADMISSION,
        allowedHistoricalVersions: ['v1', 'v2', 'v3', 'v4'],
        maxHistoricalWindow: 2,
        grandfatheredPredecessors: true
      }
    ];

    const result = checkSchemaVersions({ root: tempDir, registry: invalidRegistry });
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.rule === 'grandfather-blanket-rejected')).toBe(true);
    expect(result.violations.find(v => v.rule === 'grandfather-blanket-rejected').message)
      .toContain('blanket exemptions are forbidden under CH-05');
  });

  test('rejects a contract exceeding maxHistoricalWindow (> 2 post-baseline predecessors)', () => {
    const invalidRegistry = [
      {
        id: 'new-subsystem',
        description: 'New post-baseline subsystem',
        currentVersion: 'v4',
        role: ROLES.RUNTIME_WRITER,
        allowedHistoricalVersions: ['v1', 'v2', 'v3'],
        maxHistoricalWindow: 2,
        grandfatheredPredecessors: false
      }
    ];

    const result = checkSchemaVersions({ root: tempDir, registry: invalidRegistry });
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.rule === 'exceeded-historical-window')).toBe(true);
    expect(result.violations[0].message).toContain('exceeding maxHistoricalWindow of 2');
  });

  test('validateWindowLimits strictly catches invalid versions, NaN, unknown role, missing baseline, and duplicate exceptions', () => {
    const violations = [];
    const invalidList = [
      { id: 'nan-version', currentVersion: 'NaN', role: ROLES.RUNTIME_WRITER, maxHistoricalWindow: 2 },
      { id: 'unknown-role', currentVersion: 2, role: 'invalid_role_kind', maxHistoricalWindow: 2 },
      { id: 'missing-baseline', role: ROLES.RUNTIME_WRITER },
      { id: 'nan-historical', currentVersion: 5, role: ROLES.RUNTIME_WRITER, maxHistoricalWindow: 2, allowedHistoricalVersions: ['not-a-number'] },
      {
        id: 'dup-durability',
        currentVersion: 2,
        role: ROLES.RUNTIME_WRITER,
        maxHistoricalWindow: 2,
        durabilityException: { version: 1, readerPaths: ['lib/test.js'], rationale: 'test' }
      },
      {
        id: 'dup-durability', // Duplicate contract ID
        currentVersion: 3,
        role: ROLES.RUNTIME_WRITER,
        maxHistoricalWindow: 2,
        durabilityException: { version: 1, readerPaths: ['lib/test.js'], rationale: 'test' }
      }
    ];

    validateWindowLimits(invalidList, violations);
    expect(violations.some(v => v.rule === 'invalid-version-format')).toBe(true);
    expect(violations.some(v => v.rule === 'unknown-contract-role')).toBe(true);
    expect(violations.some(v => v.rule === 'missing-contract-baseline')).toBe(true);
    expect(violations.some(v => v.rule === 'duplicate-contract-id')).toBe(true);
  });

  test('rejects contracts with historical version >= currentVersion or out-of-window span', () => {
    const invalidRegistry = [
      {
        id: 'future-version-subsystem',
        currentVersion: 'v5',
        role: ROLES.RUNTIME_WRITER,
        allowedHistoricalVersions: ['v5'],
        maxHistoricalWindow: 2
      },
      {
        id: 'too-old-version-subsystem',
        currentVersion: 'v10',
        role: ROLES.RUNTIME_WRITER,
        allowedHistoricalVersions: ['v7'],
        maxHistoricalWindow: 2
      }
    ];

    const result = checkSchemaVersions({ root: tempDir, registry: invalidRegistry });
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.rule === 'future-or-invalid-historical-version')).toBe(true);
    expect(result.violations.some(v => v.rule === 'exceeded-historical-window')).toBe(true);
  });

  test('rejects duplicate historical versions and duplicate contract IDs', () => {
    const invalidRegistry = [
      {
        id: 'dup-hist',
        currentVersion: 'v4',
        role: ROLES.RUNTIME_WRITER,
        allowedHistoricalVersions: ['v2', 'v2'],
        maxHistoricalWindow: 2
      },
      {
        id: 'dup-id',
        currentVersion: 'v2',
        role: ROLES.RUNTIME_WRITER,
        allowedHistoricalVersions: [],
        maxHistoricalWindow: 2
      },
      {
        id: 'dup-id',
        currentVersion: 'v3',
        role: ROLES.RUNTIME_WRITER,
        allowedHistoricalVersions: [],
        maxHistoricalWindow: 2
      }
    ];

    const result = checkSchemaVersions({ root: tempDir, registry: invalidRegistry });
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.rule === 'duplicate-historical-version')).toBe(true);
    expect(result.violations.some(v => v.rule === 'duplicate-contract-id')).toBe(true);
  });

  test('rejects undeclared schema version file appearing in lib/', () => {
    const libDir = path.join(tempDir, 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    const rogueFile = path.join(libDir, 'sensor-authority-schema-v12.js');
    fs.writeFileSync(rogueFile, '// rogue version');

    const result = checkSchemaVersions({ root: tempDir });
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.rule === 'undeclared-schema-version-file')).toBe(true);
  });

  test('rejects unauthorized v11 production file appearing in lib/', () => {
    const libDir = path.join(tempDir, 'lib');
    fs.mkdirSync(libDir, { recursive: true });
    const rogueFile = path.join(libDir, 'sensor-authority-schema-v11.js');
    fs.writeFileSync(rogueFile, '// rogue v11 production file');

    const result = checkSchemaVersions({ root: tempDir });
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.rule === 'unauthorized-v11-production-file')).toBe(true);
  });

  test('rejects synthetic schema_version stamp added to terrariums.json registry', () => {
    const notesDir = path.join(tempDir, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
    const registryFile = path.join(notesDir, 'terrariums.json');
    fs.writeFileSync(registryFile, JSON.stringify({
      schema_version: 1,
      terrariums: [{ id: 't1', name: 'Terrarium 1' }]
    }, null, 2));

    const result = checkSchemaVersions({ root: tempDir });
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.rule === 'synthetic-schema-version')).toBe(true);
    expect(result.violations[0].message).toContain('Chronos policy prohibits stamping unversioned registries');
  });

  test('declared lib versioned files set contains expected current and migration files', () => {
    expect(DECLARED_LIB_VERSIONED_FILES.has('lib/sensor-authority-current-schema.js')).toBe(true);
    expect(DECLARED_LIB_VERSIONED_FILES.has('lib/sensor-authority-schema-v10.js')).toBe(true);
    expect(DECLARED_LIB_VERSIONED_FILES.has('lib/backup-manifest-v2.js')).toBe(true);
  });

  describe('AST selector verification (red/green semantics and counterexamples)', () => {
    test.each(['pass', 'return profile_override'])('version rejection must raise rather than %s', body => {
      const mockVision = path.join(tempDir, 'non-rejecting-admission.py');
      fs.writeFileSync(mockVision, `def get_admission_profile(profile_override):
    if profile_override.get("version", 5) != 5:
        ${body}
    return profile_override
`);
      const violations = [];
      checkStaticSelectors(repoRoot, violations, { visionPath: mockVision });
      expect(violations).toEqual(expect.arrayContaining([
        expect.objectContaining({ rule: 'invalid-runtime-selector' })
      ]));
    });
    test('missing selector file fails with missing-selector-file', () => {
      const violations = [];
      checkStaticSelectors(tempDir, violations, {
        configPath: path.join(tempDir, 'nonexistent-config.js'),
        visionPath: path.join(tempDir, 'nonexistent-admission.py')
      });
      expect(violations.filter(v => v.rule === 'missing-selector-file')).toHaveLength(2);
    });

    test('deleted guard in sensor-authority-config fails AST check', () => {
      const mockConfig = path.join(tempDir, 'deleted-guard-config.js');
      fs.writeFileSync(mockConfig, `
        function createSensorAuthorityConfig({ env }) {
          const runtimeSchema = env.SENSOR_AUTHORITY_RUNTIME_SCHEMA || 'v10';
          return { runtimeSchema };
        }
      `);
      const violations = [];
      checkStaticSelectors(repoRoot, violations, { configPath: mockConfig });
      expect(violations.some(v => v.rule === 'invalid-runtime-selector')).toBe(true);
    });

    test('commented good guard with bad behavior in sensor-authority-config fails AST check', () => {
      const mockConfig = path.join(tempDir, 'commented-guard-config.js');
      fs.writeFileSync(mockConfig, `
        function createSensorAuthorityConfig({ env }) {
          const runtimeSchema = 'v8';
          // if (runtimeSchema !== 'v10') throw authorityError('SENSOR_AUTHORITY_RUNTIME_SCHEMA_INVALID');
          return { runtimeSchema };
        }
      `);
      const violations = [];
      checkStaticSelectors(repoRoot, violations, { configPath: mockConfig });
      expect(violations.some(v => v.rule === 'invalid-runtime-selector')).toBe(true);
    });

    test.each(['v8', 'v9', 'v11', 'v20', 'v100'])('future or retired version %s in sensor-authority-config fails AST check', version => {
      const mockConfig = path.join(tempDir, `mock-config-${version}.js`);
      fs.writeFileSync(mockConfig, `
        function createSensorAuthorityConfig({ env }) {
          const runtimeSchema = env.SENSOR_AUTHORITY_RUNTIME_SCHEMA === undefined ? '${version}' : env.SENSOR_AUTHORITY_RUNTIME_SCHEMA;
          if (runtimeSchema !== '${version}') throw new Error('invalid');
          return { runtimeSchema };
        }
      `);
      const violations = [];
      checkStaticSelectors(repoRoot, violations, { configPath: mockConfig });
      expect(violations.some(v => v.rule === 'invalid-runtime-selector')).toBe(true);
    });

    test('deleted guard in stabilization_admission fails AST check', () => {
      const mockVision = path.join(tempDir, 'deleted-guard-admission.py');
      fs.writeFileSync(mockVision, `
def get_admission_profile(profile_override=None):
    return {"version": 5}
`);
      const violations = [];
      checkStaticSelectors(repoRoot, violations, { visionPath: mockVision });
      expect(violations.some(v => v.rule === 'invalid-runtime-selector')).toBe(true);
    });

    test('commented good guard in stabilization_admission fails AST check', () => {
      const mockVision = path.join(tempDir, 'commented-guard-admission.py');
      fs.writeFileSync(mockVision, `
def get_admission_profile(profile_override=None):
    # if profile_override.get("version", 5) != 5:
    #     raise ValueError("invalid_profile")
    return {"version": 4}
`);
      const violations = [];
      checkStaticSelectors(repoRoot, violations, { visionPath: mockVision });
      expect(violations.some(v => v.rule === 'invalid-runtime-selector')).toBe(true);
    });

    test.each([4, 6, 20, 100])('future or retired version %s in stabilization_admission fails AST check', version => {
      const mockVision = path.join(tempDir, `mock-admission-${version}.py`);
      fs.writeFileSync(mockVision, `
def get_admission_profile(profile_override=None):
    if profile_override.get("version", ${version}) != ${version}:
        raise ValueError("invalid_profile")
    return {"version": ${version}}
`);
      const violations = [];
      checkStaticSelectors(repoRoot, violations, { visionPath: mockVision });
      expect(violations.some(v => v.rule === 'invalid-runtime-selector')).toBe(true);
    });

    test('version 4 branch added alongside 5 in stabilization_admission fails AST check', () => {
      const mockVision = path.join(tempDir, 'mock-admission-branch.py');
      fs.writeFileSync(mockVision, `
def get_admission_profile(profile_override=None):
    if profile_override.get("version", 5) not in (4, 5):
        raise ValueError("invalid_profile")
    return {"version": 5}
`);
      const violations = [];
      checkStaticSelectors(repoRoot, violations, { visionPath: mockVision });
      expect(violations.some(v => v.rule === 'invalid-runtime-selector')).toBe(true);
    });
  });

  describe('Static literal import closure (syntax enforcement and leak counterexamples)', () => {
    test('static import closure catches indirect old store leak (red/green)', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/indirect-old-store/root.js';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'runtime-imports-old-store')).toBe(true);
      const violation = violations.find(v => v.rule === 'runtime-imports-old-store');
      expect(violation.target).toBe('lib/sensor-authority-schema-v9.js');
    });

    test('static import closure catches offline tooling leak into runtime (red/green)', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/offline-tooling-leak/root.js';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'runtime-imports-offline-tooling')).toBe(true);
      const violation = violations.find(v => v.rule === 'runtime-imports-offline-tooling');
      expect(violation.target).toBe('scripts/migrate-sensor-authority-v10.js');
    });

    test('static import closure catches test reference import into runtime (red/green)', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/prod-test-reference/root.js';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'runtime-imports-test-reference')).toBe(true);
      const violation = violations.find(v => v.rule === 'runtime-imports-test-reference');
      expect(violation.target).toBe('tests/helpers/dla-fixture.js');
    });

    test('static import closure catches Python test reference leak into Vision worker (red/green)', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/python-test-reference/root.py';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'runtime-imports-test-reference')).toBe(true);
      const violation = violations.find(v => v.rule === 'runtime-imports-test-reference');
      expect(violation.target).toContain('vision/tests/references/admission.py');
    });

    test('Python second module alias in import statement is detected', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/python-second-alias/root.py';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'runtime-imports-test-reference')).toBe(true);
      expect(violations.find(v => v.rule === 'runtime-imports-test-reference').target)
        .toBe('vision/tests/references/admission.py');
    });

    test('Python from-package child submodule import is detected', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/python-from-child/root.py';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'runtime-imports-test-reference')).toBe(true);
      expect(violations.some(v => v.target.includes('vision/tests'))).toBe(true);
    });

    test('Python multiline import is parsed and detected by stdlib ast', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/python-multiline/root.py';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'runtime-imports-test-reference')).toBe(true);
    });

    test('JS dynamic require expression is rejected fail-closed', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/js-dynamic-require/root.js';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'dynamic-require-rejected')).toBe(true);
      expect(violations.find(v => v.rule === 'dynamic-require-rejected').message)
        .toContain('Dynamic require() expression rejected');
    });

    test('JS dynamic import expression is rejected fail-closed', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/js-dynamic-import/root.js';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'dynamic-import-rejected')).toBe(true);
      expect(violations.find(v => v.rule === 'dynamic-import-rejected').message)
        .toContain('Dynamic import() expression rejected');
    });

    test('JS syntax error is rejected fail-closed without regex fallback bypass', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/js-syntax-error/root.js';
      checkStaticImportClosure(shimRoot, violations, [relPath]);

      expect(violations.some(v => v.rule === 'js-syntax-error')).toBe(true);
    });

    test('static analysis never executes candidate code (canary verification)', () => {
      const violations = [];
      const relPath = 'tests/fixtures/chronos-schema-policy/no-exec-canary/canary.js';
      expect(() => {
        checkStaticImportClosure(shimRoot, violations, [relPath]);
      }).not.toThrow();
    });

    test('static import closure fails closed on unresolved imports', () => {
      const brokenFile = path.join(shimRoot, 'broken-root.js');
      fs.writeFileSync(brokenFile, "require('./completely-nonexistent-module.js');");

      const violations = [];
      checkStaticImportClosure(shimRoot, violations, ['broken-root.js']);
      expect(violations.some(v => v.rule === 'unresolved-import')).toBe(true);
    });

    test('closure roots in repository all resolve without any leaks or unresolved imports', () => {
      const violations = [];
      checkStaticImportClosure(repoRoot, violations);
      expect(violations).toHaveLength(0);
    });
  });
});

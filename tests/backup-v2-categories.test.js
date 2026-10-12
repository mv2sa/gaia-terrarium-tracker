'use strict';

const {
  CATEGORY_IDS,
  AVAILABLE_CATEGORY_IDS,
  REPORT_OBSERVATION_REGEX,
  DIAGNOSTIC_TIMESTAMP_REGEX,
  DAILY_OBSERVATION_REGEX,
  DAILY_SENSORS_REGEX,
  RESIDENT_CARE_FILENAMES,
  BASELINE_FILENAMES,
  isSafeNotesPath,
  normalizeNotesPath,
  classifyNotesPath
} = require('../lib/backup-v2-categories');

describe('backup-v2-categories', () => {
  const sampleRegistry = {
    default_terrarium: 'desert-01',
    terrariums: [
      { id: 'desert-01', name: 'Desert Vivarium', has_camera: true, has_sensors: true, role: 'animal' },
      { id: 'rainforest-02', name: 'Rainforest Habitat', has_camera: false, has_sensors: false, role: 'animal' },
      { id: 'room-ref', name: 'Room Reference', has_camera: false, has_sensors: true, role: 'reference' }
    ]
  };

  describe('constants and exports', () => {
    test('exports immutable CATEGORY_IDS and AVAILABLE_CATEGORY_IDS', () => {
      expect(CATEGORY_IDS).toEqual([
        'core',
        'observations',
        'reports',
        'uploads',
        'sensor_cache',
        'sensor_authority'
      ]);
      expect(Object.isFrozen(CATEGORY_IDS)).toBe(true);

      expect(AVAILABLE_CATEGORY_IDS).toEqual([
        'core',
        'observations',
        'reports',
        'uploads',
        'sensor_cache'
      ]);
      expect(Object.isFrozen(AVAILABLE_CATEGORY_IDS)).toBe(true);
    });

    test('exports expected regexes and filename sets', () => {
      expect(DAILY_OBSERVATION_REGEX.test('2026-10-01-observations.jsonl')).toBe(true);
      expect(DAILY_SENSORS_REGEX.test('2026-10-01-sensors.jsonl')).toBe(true);
      expect(REPORT_OBSERVATION_REGEX.test('2026-10-01-daily-report.json')).toBe(true);
      expect(REPORT_OBSERVATION_REGEX.test('2026-10-01-weekly-report.json')).toBe(true);
      expect(REPORT_OBSERVATION_REGEX.test('2026-10-monthly-report.json')).toBe(true);
      expect(REPORT_OBSERVATION_REGEX.test('2026-Q1-quarterly-report.json')).toBe(true);
      expect(REPORT_OBSERVATION_REGEX.test('2026-yearly-report.json')).toBe(true);
      expect(DIAGNOSTIC_TIMESTAMP_REGEX.test('2026-10-01T12-30-00-123Z.json')).toBe(true);
      expect(RESIDENT_CARE_FILENAMES.has('resident-weights.jsonl')).toBe(true);
      expect(BASELINE_FILENAMES.has('enclosure_baseline.json')).toBe(true);
    });
  });

  describe('isSafeNotesPath & normalizeNotesPath', () => {
    test('accepts valid relative notes paths without rewriting', () => {
      expect(isSafeNotesPath('terrariums.json')).toBe(true);
      expect(isSafeNotesPath('desert-01/enclosure_baseline.json')).toBe(true);
      expect(isSafeNotesPath('desert-01/photos/day.jpg')).toBe(true);
      expect(isSafeNotesPath('notes/sub/file.txt')).toBe(true);
      expect(normalizeNotesPath('terrariums.json')).toBe('terrariums.json');
    });

    test('rejects unsafe notes paths including dot segments, drive letters, and separators', () => {
      expect(isSafeNotesPath(null)).toBe(false);
      expect(isSafeNotesPath('')).toBe(false);
      expect(isSafeNotesPath('   ')).toBe(false);
      expect(isSafeNotesPath('/etc/passwd')).toBe(false);
      expect(isSafeNotesPath('/desert-01/baseline.json')).toBe(false);
      expect(isSafeNotesPath('desert-01/baseline.json/')).toBe(false);
      expect(isSafeNotesPath(' desert-01/baseline.json')).toBe(false);
      expect(isSafeNotesPath('desert-01/baseline.json ')).toBe(false);
      expect(isSafeNotesPath('desert-01/../desert-01/baseline.json')).toBe(false);
      expect(isSafeNotesPath('desert-01/./baseline.json')).toBe(false);
      expect(isSafeNotesPath('desert-01//baseline.json')).toBe(false);
      expect(isSafeNotesPath('desert-01/foo\\bar')).toBe(false);
      expect(isSafeNotesPath('desert-01/null\0byte')).toBe(false);
      expect(isSafeNotesPath('.git/config')).toBe(false);
      expect(isSafeNotesPath('desert-01/.git/HEAD')).toBe(false);
      expect(isSafeNotesPath('C:foo.txt')).toBe(false);
      expect(isSafeNotesPath('C:\\foo\\bar')).toBe(false);
      expect(isSafeNotesPath('D:/foo/bar')).toBe(false);

      expect(() => normalizeNotesPath('/absolute/path')).toThrow('Unsafe or invalid notes path');
    });
  });

  describe('classifyNotesPath', () => {
    const selectedIds = ['desert-01', 'rainforest-02'];

    test('excludes auth protected paths without itemizing', () => {
      expect(classifyNotesPath('auth/users.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('setup-token.txt', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('auth/local-auth.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('safety-acceptance.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('onboarding-checklist.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('beta-privacy-consent.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
    });

    test('excludes operational and reserved roots without itemizing', () => {
      expect(classifyNotesPath('scripts/foo.py', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'operational-scripts',
        itemize: false
      });
      expect(classifyNotesPath('node_modules/pkg/index.js', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'tool-cache',
        itemize: false
      });
      expect(classifyNotesPath('staging_photos/pic.jpg', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'staging-photos',
        itemize: false
      });
      expect(classifyNotesPath('misc/extra.txt', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'misc-root',
        itemize: false
      });
      expect(classifyNotesPath('observations/legacy.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'legacy-root-observations',
        itemize: false
      });
      expect(classifyNotesPath('diagnoses/diag.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'legacy-root-diagnoses',
        itemize: false
      });
      expect(classifyNotesPath('tmp/cache.dat', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'temporary-root',
        itemize: false
      });
      expect(classifyNotesPath('terrariums.json.publication-journal', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'operational-data',
        itemize: false
      });
    });

    test('classifies global terrariums.json as core and excludes arbitrary global root files', () => {
      expect(classifyNotesPath('terrariums.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: null,
        category: 'core'
      });
      expect(classifyNotesPath('icon.png', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'root-file-not-in-backup-scope',
        itemize: false
      });
      expect(classifyNotesPath('README.txt', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'root-file-not-in-backup-scope',
        itemize: false
      });
    });

    test('excludes unregistered root directory with itemization', () => {
      const res = classifyNotesPath('unknown-enclosure/enclosure_baseline.json', {
        registry: sampleRegistry,
        selectedIds
      });
      expect(res).toEqual({
        kind: 'excluded',
        reason: 'not-listed-in-terrariums-json',
        itemize: true
      });
    });

    test('excludes unselected registered terrarium without itemizing (privacy)', () => {
      const res = classifyNotesPath('room-ref/enclosure_baseline.json', {
        registry: sampleRegistry,
        selectedIds: ['desert-01']
      });
      expect(res).toEqual({
        kind: 'excluded',
        reason: 'terrarium-not-selected',
        itemize: false
      });
    });

    test('classifies observation daily jsonl files', () => {
      const res = classifyNotesPath('desert-01/observations/2026-10-01-observations.jsonl', {
        registry: sampleRegistry,
        selectedIds
      });
      expect(res).toEqual({ kind: 'file', terrariumId: 'desert-01', category: 'observations' });
    });

    test('classifies reports from observations and diagnostics', () => {
      expect(classifyNotesPath('desert-01/observations/2026-10-01-daily-report.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'reports'
      });
      expect(classifyNotesPath('desert-01/observations/2026-10-monthly-report.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'reports'
      });
      expect(classifyNotesPath('desert-01/diagnostics/2026-10-01T12-00-00-000Z.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'reports'
      });
    });

    test('classifies uploads photos', () => {
      const res = classifyNotesPath('desert-01/photos/2026-10-01/camera1.jpg', {
        registry: sampleRegistry,
        selectedIds
      });
      expect(res).toEqual({ kind: 'file', terrariumId: 'desert-01', category: 'uploads' });
    });

    test('classifies daily sensor cache files and keeps non-daily sensor files as unclassified core', () => {
      expect(classifyNotesPath('desert-01/sensors/2026-10-01-sensors.jsonl', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'sensor_cache'
      });
      // Non-daily sensor file stays core unclassified
      expect(classifyNotesPath('desert-01/sensors/sensors-config.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core',
        class: 'unclassified'
      });
    });

    test('classifies core files: baseline, care, residents, brand', () => {
      expect(classifyNotesPath('desert-01/enclosure_baseline.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core'
      });
      expect(classifyNotesPath('desert-01/config.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core'
      });
      expect(classifyNotesPath('desert-01/care/resident-weights.jsonl', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core'
      });
      expect(classifyNotesPath('desert-01/residents/gecko-01/profile.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core'
      });
      expect(classifyNotesPath('desert-01/brand/icon.svg', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core'
      });
    });

    test('classifies unknown business data under selected terrarium as unclassified core', () => {
      const res = classifyNotesPath('desert-01/custom-feeding-schedule.json', {
        registry: sampleRegistry,
        selectedIds
      });
      expect(res).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core',
        class: 'unclassified'
      });
    });

    test('excludes misplaced secrets at any depth in registered terrariums without itemizing', () => {
      // .env exact and .env.<variant>
      expect(classifyNotesPath('desert-01/.env', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/.ENV', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/.env.local', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/photos/.env.production', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });

      // .key and *.key
      expect(classifyNotesPath('desert-01/.key', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/server.key', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/residents/gecko-01/private.key', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });

      // .pem and *.pem
      expect(classifyNotesPath('desert-01/.pem', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/certs/ca.pem', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/certs/CERT.PEM', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });

      // support.log exact
      expect(classifyNotesPath('desert-01/support.log', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/care/support.log', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/SUPPORT.LOG', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });

      // Directory with forbidden pattern denies subtree
      expect(classifyNotesPath('desert-01/.key/id_rsa', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/.env/config.json', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
      expect(classifyNotesPath('desert-01/support.log/subfile.txt', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'auth-protected-paths',
        itemize: false
      });
    });

    test('preserves legitimate files with near-miss suffixes and prefixes', () => {
      // .environment is not matched as misplaced secret and remains core unclassified
      expect(classifyNotesPath('desert-01/.environment', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core',
        class: 'unclassified'
      });
      expect(classifyNotesPath('desert-01/my_support.log', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'core',
        class: 'unclassified'
      });
      // photos/monkey.jpg remains uploads
      expect(classifyNotesPath('desert-01/photos/monkey.jpg', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'file',
        terrariumId: 'desert-01',
        category: 'uploads'
      });
    });

    test('preserves unregistered and unselected reasons when misplaced secret filename is present', () => {
      // Unregistered root directory: not-listed-in-terrariums-json, itemize: true
      expect(classifyNotesPath('unknown-enclosure/.env', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'not-listed-in-terrariums-json',
        itemize: true
      });
      expect(classifyNotesPath('unknown-enclosure/server.key', { registry: sampleRegistry, selectedIds })).toEqual({
        kind: 'excluded',
        reason: 'not-listed-in-terrariums-json',
        itemize: true
      });

      // Unselected registered terrarium: terrarium-not-selected, itemize: false
      expect(classifyNotesPath('room-ref/.env', { registry: sampleRegistry, selectedIds: ['desert-01'] })).toEqual({
        kind: 'excluded',
        reason: 'terrarium-not-selected',
        itemize: false
      });
      expect(classifyNotesPath('room-ref/support.log', { registry: sampleRegistry, selectedIds: ['desert-01'] })).toEqual({
        kind: 'excluded',
        reason: 'terrarium-not-selected',
        itemize: false
      });
    });

    test('handles selectedIds as a Set, non-array registry, and null selectedIds', () => {
      const setIds = new Set(['desert-01']);
      const weirdRegistry = { terrariums: [null, { id: '' }, { id: 'desert-01' }] };
      const res = classifyNotesPath('desert-01/config.json', { registry: weirdRegistry, selectedIds: setIds });
      expect(res).toEqual({ kind: 'file', terrariumId: 'desert-01', category: 'core' });

      const resEmpty = classifyNotesPath('desert-01/config.json', { registry: {}, selectedIds: null });
      expect(resEmpty).toEqual({ kind: 'excluded', reason: 'not-listed-in-terrariums-json', itemize: true });

      const resNull = classifyNotesPath('desert-01/config.json', { registry: null, selectedIds: null });
      expect(resNull).toEqual({ kind: 'excluded', reason: 'not-listed-in-terrariums-json', itemize: true });

      // Default arguments with no options and with missing selectedIds
      const resNoArgs = classifyNotesPath('desert-01/enclosure_baseline.json');
      expect(resNoArgs).toEqual({ kind: 'excluded', reason: 'not-listed-in-terrariums-json', itemize: true });

      const resNoSelectedIds = classifyNotesPath('desert-01/enclosure_baseline.json', { registry: sampleRegistry });
      expect(resNoSelectedIds).toEqual({ kind: 'excluded', reason: 'terrarium-not-selected', itemize: false });
    });
  });
});

'use strict';

const { redactText, redactObject } = require('../lib/keeper-ai/redaction');
const {
  buildReportProjection,
  formatRecordValue,
  formatRecordLabel,
  MAX_RECORDS_PER_SECTION
} = require('../lib/keeper-ai/report-projection');

describe('Keeper AI redaction utility', () => {
  test('redacts email addresses', () => {
    expect(redactText('Contact owner at keeper@example.com for info')).toBe('Contact owner at [redacted-email] for info');
  });

  test('redacts phone numbers', () => {
    expect(redactText('Emergency: +1-555-123-4567 or (555) 987-6543')).toBe('Emergency: [redacted-phone] or [redacted-phone]');
  });

  test('redacts IP addresses', () => {
    expect(redactText('Sensor hub at 192.168.1.100 responded')).toBe('Sensor hub at [redacted-ip] responded');
  });

  test('redacts Bearer tokens', () => {
    expect(redactText('Authorization: Bearer abcd1234efgh5678==')).toBe('Authorization: Bearer [redacted]');
  });

  test('redacts all known environment secret keys and never echoes fixture secret value', () => {
    const fixtureSecret = 'non-Google-shaped-fixtureSecret';
    const knownKeys = [
      'SETUP_TOKEN',
      'APP_PASSWORD',
      'SMTP_PASSWORD',
      'BETTER_AUTH_SECRET',
      'AUTH_SECRET',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'OPENROUTER_API_KEY',
      'GITHUB_TOKEN',
      'GITHUB_MODELS_TOKEN'
    ];

    for (const key of knownKeys) {
      const standalone = `${key}=${fixtureSecret}`;
      const redacted = redactText(standalone);
      expect(redacted).not.toContain(fixtureSecret);
      expect(redacted).toContain('[redacted-key]');

      const embedded = `Log line setting ${key}=${fixtureSecret} in environment`;
      const redactedEmbedded = redactText(embedded);
      expect(redactedEmbedded).not.toContain(fixtureSecret);
      expect(redactedEmbedded).toContain('[redacted-key]');

      const nestedObj = {
        label: `${key}=${fixtureSecret}`,
        manifest: {
          token: `${key}=${fixtureSecret}`,
          values: [`${key}=${fixtureSecret}`]
        }
      };
      const redactedObj = redactObject(nestedObj);
      expect(JSON.stringify(redactedObj)).not.toContain(fixtureSecret);
    }
  });

  test('redacts Google API keys and hex secrets', () => {
    expect(redactText('Key: AIzaSyD1234567890abcdefghijklmnopqrstuv')).toBe('Key: [redacted-key]');
    expect(redactText('Secret: 0123456789abcdef0123456789abcdef')).toBe('Secret: [redacted-key]');
  });

  test('redacts absolute Unix and Windows filesystem paths', () => {
    expect(redactText('Stored in /home/keeper/notes/data.json')).toBe('Stored in [redacted-path]');
    expect(redactText('Config file at /etc/ssl/cert.pem')).toBe('Config file at [redacted-path]');
    expect(redactText('Temporary at /tmp/test-file.txt')).toBe('Temporary at [redacted-path]');
    expect(redactText('Windows log at C:\\Users\\Administrator\\data.log')).toBe('Windows log at [redacted-path]');
  });

  test('handles non-string inputs safely', () => {
    expect(redactText(null)).toBe('');
    expect(redactText(undefined)).toBe('');
    expect(redactText(12345)).toBe('');
  });

  test('redactObject recursively redacts objects and arrays', () => {
    const input = {
      user: 'alice@example.com',
      metadata: {
        location: '/home/alice/data',
        path: '/home/alice/private.txt',
        keys: ['AIzaSyD1234567890abcdefghijklmnopqrstuv', 'plain text']
      },
      count: 42,
      active: true,
      nil: null
    };

    const cleaned = redactObject(input);
    expect(cleaned.user).toBe('[redacted-email]');
    expect(cleaned.metadata.location).toBe('[redacted-path]');
    expect(cleaned.metadata.path).toBeUndefined(); // private key stripped
    expect(cleaned.metadata.keys[0]).toBe('[redacted-key]');
    expect(cleaned.metadata.keys[1]).toBe('plain text');
    expect(cleaned.count).toBe(42);
    expect(cleaned.active).toBe(true);
    expect(cleaned.nil).toBeNull();
  });

  test('redacts ancestor paths and strips sensitive photo/credential keys in redactObject', () => {
    expect(redactText('Traverse ../../etc/shadow')).toBe('Traverse [redacted-path]');

    const circularArr = [];
    circularArr.push(circularArr);
    expect(redactObject(circularArr)).toEqual([[]]);

    const circularObj = {};
    circularObj.self = circularObj;
    expect(redactObject(circularObj)).toEqual({ self: {} });

    const objWithPhotoAndSecrets = {
      photo: '/timelapse/frame1.jpg',
      password: 'secret-password',
      normal_key: 'regular text'
    };
    expect(redactObject(objWithPhotoAndSecrets)).toEqual({ normal_key: 'regular text' });

    const sym = Symbol('token');
    expect(redactObject(sym)).toBe(sym);
  });

  test('stripNoteFields handles non-objects, arrays, and circular references', () => {
    const { stripNoteFields } = require('../lib/keeper-ai/redaction');
    expect(stripNoteFields(null)).toBeNull();
    expect(stripNoteFields('plain text')).toBe('plain text');
    expect(stripNoteFields(42)).toBe(42);

    const recordsArr = [{ note: 'secret', date: '2026-10-15' }];
    expect(stripNoteFields(recordsArr)).toEqual([{ date: '2026-10-15' }]);

    const circular = { note: 'drop me', keep: 'yes' };
    circular.self = circular;
    const stripped = stripNoteFields(circular);
    expect(stripped.note).toBeUndefined();
    expect(stripped.keep).toBe('yes');
  });

  test('stripNoteFields handles repeated shared references without leaking notes on secondary aliases', () => {
    const { stripNoteFields } = require('../lib/keeper-ai/redaction');
    const shared = { note: 'secret-caretaker-observation', value: 42, label: 'humidity' };
    const payload = { a: shared, b: shared };
    const stripped = stripNoteFields(payload);

    expect(stripped.a.note).toBeUndefined();
    expect(stripped.b.note).toBeUndefined();
    expect(stripped.a.value).toBe(42);
    expect(stripped.b.value).toBe(42);
    expect(stripped.a.label).toBe('humidity');
    expect(stripped.b.label).toBe('humidity');
    expect(stripped.b).not.toHaveProperty('note');
  });

  test('redacts unknown network URLs and raw data URI base64 images from text and facts', () => {
    const rawText = 'Telemetry uploaded to https://external-leak.com/frame.png and camera frame data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD';
    const redacted = redactText(rawText);
    expect(redacted).not.toContain('https://external-leak.com');
    expect(redacted).not.toContain('/9j/4AAQSkZJRgABAQEASABIAAD');
    expect(redacted).toContain('[redacted-url]');
    expect(redacted).toContain('[redacted-image]');
  });
});

describe('Keeper AI formatters', () => {
  test('formatRecordValue formats strings, numbers, booleans, and nulls', () => {
    expect(formatRecordValue(null)).toBe('');
    expect(formatRecordValue(undefined)).toBe('');
    expect(formatRecordValue('plain string')).toBe('plain string');
    expect(formatRecordValue(42)).toBe('42');
    expect(formatRecordValue(true)).toBe('true');
  });

  test('formatRecordValue extracts standard fields and handles notes policy', () => {
    const record = {
      date: '2026-10-15',
      resident: 'Godofredo',
      weight_g: 45.2,
      length_mm: 180,
      note: 'Normal appetite',
      target: '26C'
    };
    const formattedWithNotes = formatRecordValue(record, { includeNotes: true });
    expect(formattedWithNotes).toContain('Date: 2026-10-15');
    expect(formattedWithNotes).toContain('Resident: Godofredo');
    expect(formattedWithNotes).toContain('Weight: 45.2g');
    expect(formattedWithNotes).toContain('Length: 180mm');
    expect(formattedWithNotes).toContain('Note: [UNTRUSTED CARETAKER NOTE: Normal appetite]');
    expect(formattedWithNotes).toContain('Target: 26C');

    // Default includeNotes = false strips notes
    const formattedNoNotes = formatRecordValue(record);
    expect(formattedNoNotes).not.toContain('Note:');
  });

  test('formatRecordValue handles range, species, label, and timestamp', () => {
    const record = {
      timestamp: '2026-10-15T12:00:00Z',
      species: 'Correlophus ciliatus',
      label: 'Main terrarium basking spot',
      min: 22,
      max: 28
    };
    const formatted = formatRecordValue(record);
    expect(formatted).toContain('Time: 2026-10-15T12:00:00Z');
    expect(formatted).toContain('Species: Correlophus ciliatus');
    expect(formatted).toContain('Label: Main terrarium basking spot');
    expect(formatted).toContain('Range: 22 - 28');
  });

  test('formatRecordValue falls back to object keys', () => {
    const record = { custom_field: 'custom_value', numeric: 99 };
    const formatted = formatRecordValue(record);
    expect(formatted).toBe('custom_field: custom_value; numeric: 99');
  });

  test('formatRecordValue handles record with value field', () => {
    const formatted = formatRecordValue({ value: '15 lux', label: 'Light' });
    expect(formatted).toContain('Value: 15 lux');
    expect(formatted).toContain('Label: Light');
  });

  test('formatRecordLabel uses label, name, date, timestamp or fallback', () => {
    expect(formatRecordLabel('Target', { label: 'Basking temp' }, 0)).toBe('Basking temp');
    expect(formatRecordLabel('Resident', { name: 'Godofredo' }, 0)).toBe('Godofredo');
    expect(formatRecordLabel('Weight', { date: '2026-10-15' }, 0)).toBe('Weight (2026-10-15)');
    expect(formatRecordLabel('Reading', { timestamp: '2026-10-15T10:00:00Z' }, 0)).toBe('Reading (2026-10-15T10:00:00Z)');
    expect(formatRecordLabel('Notes', {}, 3)).toBe('Notes #4');
  });
});

describe('Keeper AI report projection builder', () => {
  const sampleReport = {
    contract_version: 'keeper-report-v1',
    scope: { id: 'primary', name: 'Primary Enclosure', kind: 'enclosure' },
    period: { start: '2026-10-01', end: '2026-10-15' },
    temperature_unit: 'c',
    sections: [
      {
        key: 'targets',
        label: 'Environmental targets',
        state: 'included',
        records: [
          { label: 'Daytime temperature', target: '26C', min: 24, max: 28 },
          { label: 'Humidity', target: '70%', min: 60, max: 80 }
        ]
      },
      {
        key: 'residents',
        label: 'Residents',
        state: 'included',
        records: [
          { name: 'Godofredo', species: 'Correlophus ciliatus' }
        ]
      },
      {
        key: 'notes',
        label: 'Caretaker notes',
        state: 'included',
        records: [
          { date: '2026-10-14', notes: 'Active in evening; fed crickets /home/keeper/crickets.log' }
        ]
      },
      {
        key: 'weights',
        label: 'Weight measurements',
        state: 'included',
        records: [
          { date: '2026-10-10', weight_g: 45.2 }
        ]
      },
      {
        key: 'plants',
        label: 'Plants',
        state: 'empty',
        records: []
      },
      {
        key: 'substrate',
        label: 'Substrate',
        state: 'not_included',
        records: []
      }
    ],
    telemetry: {
      summary: {
        windows: [
          {
            probes: [
              {
                series_id: 'probe_temp_1',
                name: 'Canopy Sensor',
                metrics: {
                  temperature: {
                    sample_stats: { mean: 25.5, min: 22.0, max: 27.8 }
                  }
                }
              }
            ]
          }
        ]
      }
    }
  };

  test('validates report presence', () => {
    let err;
    try {
      buildReportProjection({ report: null, savedAt: '2026-10-15T00:00:00Z' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err.code).toBe('PROJECTION_INVALID_SCOPE');
  });

  test('builds projection with notes included', () => {
    const result = buildReportProjection({
      report: sampleReport,
      savedAt: '2026-10-15T12:00:00Z',
      includeNotes: true,
      model: { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }
    });

    expect(result.snapshotId).toHaveLength(64);
    expect(result.snapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.manifest.scope_name).toBe('Primary Enclosure');
    expect(result.manifest.notes_included).toBe(true);
    expect(result.manifest.model).toEqual({ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' });
    expect(result.manifest.evidence_count).toBeGreaterThan(0);
    expect(result.manifest.omissions).toEqual(['substrate: 0 whole items omitted']);

    expect(result.evidenceMap.has('ev_targets_1')).toBe(true);
    expect(result.evidenceMap.has('ev_notes_1')).toBe(true);
    expect(result.evidenceMap.has('ev_telemetry_1')).toBe(true);

    const noteEvidence = result.evidenceMap.get('ev_notes_1');
    expect(typeof noteEvidence.value).toBe('object');
    expect(noteEvidence.value.type).toBe('untrusted_keeper_note');
    expect(noteEvidence.value.notes.untrusted).toBe(true);
    expect(noteEvidence.value.notes.text).not.toContain('/home/keeper');
    expect(noteEvidence.value.notes.text).toContain('[redacted-path]');

    expect(result.projectionText).toContain('=== ENCLOSURE SNAPSHOT: Primary Enclosure');
    expect(result.projectionText).toContain('[ev_targets_1]');
    expect(result.projectionText).toContain('[ev_notes_1]');
    expect(result.projectionText).toContain('[ev_telemetry_1]');
  });

  test('omits notes when includeNotes is false', () => {
    const result = buildReportProjection({
      report: sampleReport,
      savedAt: '2026-10-15T12:00:00Z',
      includeNotes: false
    });

    expect(result.manifest.notes_included).toBe(false);
    expect(result.manifest.omissions[0]).toContain('notes: 1 whole items omitted');
    expect(result.evidenceMap.has('ev_notes_1')).toBe(false);
    expect(result.projectionText).not.toContain('[ev_notes_1]');
  });

  test('handles included section with empty records array', () => {
    const reportWithEmptySec = {
      ...sampleReport,
      sections: [
        {
          key: 'targets',
          label: 'Environmental targets',
          state: 'included',
          records: []
        }
      ],
      telemetry: null
    };
    const result = buildReportProjection({
      report: reportWithEmptySec,
      savedAt: '2026-10-15T12:00:00Z'
    });
    expect(result.projectionText).toContain('[SECTION: Environmental targets (State: included)]');
  });

  test('applies bounded record limits per section and records compaction', () => {
    const manyRecords = [];
    for (let i = 0; i < 60; i++) {
      manyRecords.push({ date: `2026-10-${i + 1}`, weight_g: 40 + i * 0.1 });
    }
    const largeReport = {
      ...sampleReport,
      sections: [
        {
          key: 'weights',
          label: 'Weight measurements',
          state: 'included',
          records: manyRecords
        }
      ],
      telemetry: null
    };

    const result = buildReportProjection({
      report: largeReport,
      savedAt: '2026-10-15T12:00:00Z'
    });

    expect(result.manifest.record_count).toBe(60);
    expect(result.manifest.evidence_count).toBe(MAX_RECORDS_PER_SECTION + 1);
    expect(result.manifest.compaction).toBe(true);
    expect(result.manifest.omissions).toEqual([
      expect.stringContaining('weights: 10 whole items omitted')
    ]);
  });

  test('exercises edge branches: ideal field, missing scope fields, non-array sections/records, telemetry fallbacks', () => {
    // record.ideal
    const formattedIdeal = formatRecordValue({ ideal: '28C' });
    expect(formattedIdeal).toContain('Target: 28C');

    // minimal report with defaults
    const minimalReport = {
      scope: { id: 'terra_1' }, // no name
      // no period, no temperature_unit
      sections: [{ key: 'targets', state: 'included', records: [] }],
      telemetry: {
        summary: {
          windows: [
            {
              probes: [
                {
                  series_id: 'probe_9', // no name
                  metrics: {
                    temp: {} // no sample_stats
                  }
                }
              ]
            }
          ]
        }
      }
    };

    const result = buildReportProjection({
      report: minimalReport,
      savedAt: '2026-10-15T00:00:00Z'
      // default includeNotes, model, crypto
    });

    expect(result.manifest.scope_name).toBe('terra_1');
    expect(result.manifest.model.id).toBe('unknown');
    expect(result.projectionText).toContain('Temperature unit: c');

    // section.records not an array
    const reportWithNonArrayRecords = {
      scope: { id: 'terra_2', name: 'Terra 2' },
      sections: [
        {
          key: 'targets',
          state: 'included',
          records: null // not array
        }
      ]
    };
    const res2 = buildReportProjection({
      report: reportWithNonArrayRecords,
      savedAt: '2026-10-15T00:00:00Z'
    });
    expect(res2.manifest.record_count).toBe(0);

    // formatRecordValue with nested object property
    const formattedComplex = formatRecordValue({ complex: { a: 1 }, arr: [1, 2] });
    expect(formattedComplex).toBe('');

    // formatRecordLabel with string or null
    expect(formatRecordLabel('Section', 'string-record', 0)).toBe('Section #1');
    expect(formatRecordLabel('Section', null, 0)).toBe('Section #1');
    expect(formatRecordLabel('Section', {}, 0)).toBe('Section #1');

    // buildReportProjection with period: {} and period: undefined
    const resPeriodEmpty = buildReportProjection({
      report: { scope: { id: 't1' }, period: {} },
      savedAt: '2026-10-15T00:00:00Z'
    });
    expect(resPeriodEmpty.projectionText).toContain('Period:');

    const resNoPeriod = buildReportProjection({
      report: { scope: { id: 't2' } },
      savedAt: '2026-10-15T00:00:00Z'
    });
    expect(resNoPeriod.projectionText).toContain('Period:');

    // telemetry variations: telemetry null
    const resTelNull = buildReportProjection({
      report: { scope: { id: 't3' }, telemetry: null },
      savedAt: '2026-10-15T00:00:00Z'
    });
    expect(resTelNull.manifest.sections).not.toContain('Sensor Telemetry');

    // report without scope throws PROJECTION_INVALID_SCOPE
    let noScopeErr;
    try {
      buildReportProjection({
        report: {},
        savedAt: '2026-10-15T00:00:00Z'
      });
    } catch (e) {
      noScopeErr = e;
    }
    expect(noScopeErr).toBeDefined();
    expect(noScopeErr.code).toBe('PROJECTION_INVALID_SCOPE');

    // telemetry window with probes: null and probe.metrics: null
    const resTelNullProbes = buildReportProjection({
      report: {
        scope: { id: 't6' },
        telemetry: {
          summary: {
            windows: [
              { probes: null },
              { probes: [{ series_id: 'p_no_metrics', metrics: null }] }
            ]
          }
        }
      },
      savedAt: '2026-10-15T00:00:00Z'
    });
    expect(resTelNullProbes.manifest.sections).toContain('Sensor Telemetry');
  });

  test('covers projection helpers edge branches: formatTargetRange, deepCloneJsonSafe, compactSectionRecords, care_sheet and schedules', () => {
    const {
      formatTargetRange,
      deepCloneJsonSafe,
      compactSectionRecords
    } = require('../lib/keeper-ai/projection-helpers');

    // formatTargetRange variations
    expect(formatTargetRange({ min_c: 20 })).toBe('>= 20°C');
    expect(formatTargetRange({ max_c: 30 })).toBe('<= 30°C');
    expect(formatTargetRange({ target: '25' }, '°C')).toBe('25°C');
    expect(formatTargetRange({ custom_setting: 'medium' })).toBe('custom_setting: medium');
    expect(formatTargetRange('string_target')).toBe('string_target');

    // deepCloneJsonSafe variations
    const sym = Symbol('token');
    expect(deepCloneJsonSafe(sym)).toBe(String(sym));
    const circ = {};
    circ.self = circ;
    expect(deepCloneJsonSafe(circ)).toEqual({});

    // compactSectionRecords with non-array
    expect(compactSectionRecords(null)).toEqual({
      boundedRecords: [],
      omittedCount: 0,
      retainedDateBounds: null,
      omittedDateBounds: null,
      compactionOccurred: false
    });

    // formatRecordValue with care_sheet and non-array schedule
    const formattedSpecial = formatRecordValue({
      care_sheet: 'Keep warm',
      schedules: { ventilation: 'continuous-fan' }
    }, { includeNotes: true });
    expect(formattedSpecial).toContain('Care sheet: [Untrusted keeper sheet: Keep warm]');
    expect(formattedSpecial).toContain('ventilation: "continuous-fan"');
  });

  test('covers report projection edge branches: not_applicable, partial, telemetry offline history, unavailable climate change, size overflow', () => {
    const { MAX_PROJECTION_CHARS } = require('../lib/keeper-ai/report-projection');

    // Section with not_applicable state
    const reportNotApplicable = {
      scope: { id: 'terra_na' },
      sections: [
        {
          key: 'residents',
          label: 'Residents',
          state: 'not_applicable',
          reason: 'residentless',
          records: []
        }
      ]
    };
    const resNA = buildReportProjection({
      report: reportNotApplicable,
      savedAt: '2026-10-15T00:00:00Z'
    });
    expect(resNA.evidenceMap.has('ev_residents_not_applicable')).toBe(true);
    expect(resNA.manifest.manifest_sections.find(s => s.key === 'residents').state).toBe('not_applicable');

    // Section with partial state
    const reportPartial = {
      scope: { id: 'terra_part' },
      sections: [
        {
          key: 'sensors',
          label: 'Sensors',
          state: 'partial',
          reason: 'source_partial',
          records: [{ label: 'Probe 1', value: '25C' }]
        }
      ]
    };
    const resPart = buildReportProjection({
      report: reportPartial,
      savedAt: '2026-10-15T00:00:00Z'
    });
    expect(resPart.evidenceMap.has('ev_sensors_partial')).toBe(true);
    expect(resPart.projectionText).toContain('[SECTION: Sensors (State: partial)]');

    // Telemetry with offline history status
    const reportOfflineTel = {
      scope: { id: 'terra_off' },
      telemetry: {
        details: {
          history: { status: 'offline', error_code: 'SENSOR_OFFLINE' }
        }
      }
    };
    const resOff = buildReportProjection({
      report: reportOfflineTel,
      savedAt: '2026-10-15T00:00:00Z'
    });
    expect(resOff.evidenceMap.has('ev_telemetry_1')).toBe(true);
    expect(resOff.evidenceMap.get('ev_telemetry_1').value.status).toBe('offline');
    expect(resOff.evidenceMap.get('ev_telemetry_1').value.error_code).toBe('SENSOR_OFFLINE');

    // Climate comparison with unavailable status
    const reportUnavailClimate = {
      scope: { id: 'terra_climate' },
      changes: {
        climate: {
          status: 'unavailable',
          reason: 'source_unavailable',
          comparisons: [
            {
              series_id: 'probe_x',
              name: 'Canopy',
              metric: 'temp_c',
              status: 'unavailable',
              reason: 'insufficient_qualifying_dates',
              continuity: 'series_changed'
            }
          ]
        }
      }
    };
    const resClimate = buildReportProjection({
      report: reportUnavailClimate,
      savedAt: '2026-10-15T00:00:00Z'
    });
    expect(resClimate.evidenceMap.has('ev_changes_climate_1')).toBe(true);
    expect(resClimate.evidenceMap.get('ev_changes_climate_1').value.status).toBe('unavailable');
    expect(resClimate.evidenceMap.get('ev_changes_climate_1').value.reason).toBe('insufficient_qualifying_dates');

    // Size limit overflow
    const hugeRecords = [];
    const hugeText = 'X'.repeat(MAX_PROJECTION_CHARS + 500);
    hugeRecords.push({ label: 'BigRecord', value: hugeText });
    const hugeReport = {
      scope: { id: 'terra_huge' },
      sections: [
        {
          key: 'targets',
          state: 'included',
          records: hugeRecords
        }
      ]
    };
    let hugeErr;
    try {
      buildReportProjection({
        report: hugeReport,
        savedAt: '2026-10-15T00:00:00Z',
        includeNotes: true
      });
    } catch (e) {
      hugeErr = e;
    }
    expect(hugeErr).toBeDefined();
    expect(hugeErr.code).toBe('PROJECTION_TOO_LARGE');
  });

  test('original report nested objects remain unfrozen and mutable after buildReportProjection', () => {
    const originalReport = {
      contract_version: 'keeper-report-v1',
      scope: { id: 'terra_mutable', name: 'Mutable Enclosure' },
      period: { start: '2026-10-01', end: '2026-10-15' },
      sections: [
        {
          key: 'targets',
          label: 'Environmental targets',
          state: 'included',
          records: [
            {
              temperature_day: { min_c: 24, max_c: 28 },
              source: 'manual'
            }
          ]
        }
      ]
    };

    const projectionA = buildReportProjection({
      report: originalReport,
      savedAt: '2026-10-15T00:00:00Z'
    });

    // Report and nested structures MUST NOT be frozen by buildReportProjection
    expect(Object.isFrozen(originalReport)).toBe(false);
    expect(Object.isFrozen(originalReport.scope)).toBe(false);
    expect(Object.isFrozen(originalReport.sections)).toBe(false);
    expect(Object.isFrozen(originalReport.sections[0])).toBe(false);
    expect(Object.isFrozen(originalReport.sections[0].records[0])).toBe(false);
    expect(Object.isFrozen(originalReport.sections[0].records[0].temperature_day)).toBe(false);

    // Mutating the original report in place must succeed without throwing
    originalReport.sections[0].records[0].temperature_day.min_c = 18;
    expect(originalReport.sections[0].records[0].temperature_day.min_c).toBe(18);

    // projectionA must retain its original detached values and remain unchanged
    const factA = projectionA.evidenceMap.get('ev_targets_1');
    expect(factA.value.temperature_day.min_c).toBe(24);

    // A subsequent projectionB reflects the mutated report and generates a different 64-char snapshot ID
    const projectionB = buildReportProjection({
      report: originalReport,
      savedAt: '2026-10-15T00:00:00Z'
    });
    const factB = projectionB.evidenceMap.get('ev_targets_1');
    expect(factB.value.temperature_day.min_c).toBe(18);
    expect(projectionA.snapshotId).toHaveLength(64);
    expect(projectionB.snapshotId).toHaveLength(64);
    expect(projectionB.snapshotId).not.toBe(projectionA.snapshotId);
  });
});

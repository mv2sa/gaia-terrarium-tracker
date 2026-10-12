'use strict';

const { canonicalWeightGrams, measuredWeightDate, stableWeightPayload, compareWeightGrams, isValidWeightTarget, validateResidentWeightPreferences } = require('../lib/resident-weight-values');
const { readWeightEvents, projectResidentWeights, residentWeightsCsv } = require('../lib/resident-weight-ledger');

test.each([
  ['42.50', 'g', '42.5'], ['0.000001', 'oz', '0.000028349523125'],
  ['0.000001', 'lb', '0.00045359237'], ['0.000001', 'kg', '0.001'],
  ['999999999999.999999', 'oz', '28349523124999.999971650476875'],
  ['1', 'g', '1'], ['1', 'kg', '1000'], ['0001.00', 'oz', '28.349523125']
])('converts %s %s exactly', (value, unit, grams) => expect(canonicalWeightGrams(value, unit)).toBe(grams));

test.each(['0', '0.000000', '-1', '+1', '.1', '1.', '1e2', 'NaN', 'Infinity', '1.0000001', '1000000000000', ' 1', 1, null])('rejects technical invalid input %s', value => {
  expect(() => canonicalWeightGrams(value, 'g')).toThrow('WEIGHT_INVALID_VALUE');
});
test.each(['G', 'toString', '__proto__', null])('rejects unit %s', unit => expect(() => canonicalWeightGrams('1', unit)).toThrow());
test('stable payload preserves exact source and sorts keys without numerical coercion', () => {
  expect(stableWeightPayload({ b: ['42.50', null], a: 'g' })).toBe('{"a":"g","b":["42.50",null]}');
});
test.each(['2026-11-01', '2024-02-29', '2000-02-29', '0001-01-01', '0099-12-31'])('retains a real Gregorian date %s', date => {
  expect(measuredWeightDate(date)).toBe(date);
});
test.each([
  null, [], '2026-01-01T00:00:00', '2026-02-30', '1900-02-29', '0000-01-01', '2026-1-01', '2026-00-01', '2026-13-01', '2026-01-00'
])('rejects invalid date %s', value => expect(() => measuredWeightDate(value)).toThrow('WEIGHT_INVALID_DATE'));

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;
const event = (n, extra = {}) => ({ version: 2, type: 'resident_weight', record_id: id(n), corrects: null,
  terrarium_id: 'habitat', resident_id: 'resident', context_epoch: 'a'.repeat(64), request_hash: 'b'.repeat(64),
  source_value: '42.50', source_unit: 'g', grams: '42.5', measured_date: '2026-01-01', entered_at: '2026-01-02T00:00:00.000Z',
  note: '', actor: { kind: 'keeper', label: 'Keeper' }, ...extra });
test('tolerates unrelated malformed/blank lines and retains additive fields', () => {
  const row = event(1, { extra: { retain: true } });
  expect(readWeightEvents(Buffer.from(`\nnot json\nnull\n{}\n${JSON.stringify(row)}\n`))).toEqual({ events: [row], skippedLines: 3 });
});
test.each([{ source_value: 'bad' }, { grams: '0' }, { version: 9 }, { corrects: 'bad' }, { actor: null }])('known malformed evidence fails closed %j', extra => {
  expect(() => readWeightEvents(Buffer.from(JSON.stringify(event(1, extra))))).toThrow('WEIGHT_LEDGER_UNAVAILABLE');
});
test.each(['record_id', 'corrects', 'resident_id', 'terrarium_id', 'context_epoch', 'request_hash', 'entered_at'])('persisted %s must be a string, not a coercible array', key => {
  const row = event(1);
  row[key] = [key === 'corrects' ? id(2) : row[key]];
  expect(() => readWeightEvents(Buffer.from(JSON.stringify(row)))).toThrow('WEIGHT_LEDGER_UNAVAILABLE');
});
test.each(['note', 'actor'])('invalid UTF-8 inside quoted %s is skipped, not fabricated evidence', field => {
  const row = event(1, field === 'note' ? { note: 'BADBYTE' } : { actor: { kind: 'keeper', label: 'BADBYTE' } });
  const [before, after] = JSON.stringify(row).split('BADBYTE');
  const invalid = Buffer.concat([Buffer.from(before), Buffer.from([255]), Buffer.from(after)]);
  const valid = event(2, { note: 'Valid Unicode 🦎 and literal \ufffd' });
  const bytes = Buffer.concat([invalid, Buffer.from(`\r\n \r\n${JSON.stringify(valid)}`)]);
  const original = Buffer.from(bytes);
  expect(readWeightEvents(bytes)).toEqual({ events: [valid], skippedLines: 1 });
  expect(bytes).toEqual(original);
  const correction = event(3, { corrects: id(1) });
  const parsed = readWeightEvents(Buffer.concat([invalid, Buffer.from(`\n${JSON.stringify(correction)}`)]));
  expect(parsed.skippedLines).toBe(1);
  expect(() => projectResidentWeights(parsed.events, 'habitat', 'resident')).toThrow('WEIGHT_LEDGER_UNAVAILABLE');
});
test('projects amendments into one leaf and keeps exact original pairs', () => {
  const rows = [event(2, { measured_date: '2026-02-01' }), event(1), event(3, { corrects: id(2), measured_date: '2026-02-01', source_value: '1', source_unit: 'oz', grams: '28.349523125' }),
    event(4, { measured_date: '2025-01-01' }), event(5, { resident_id: 'other' })];
  const result = projectResidentWeights(rows, 'habitat', 'resident');
  expect(result.items.map(row => row.record_id)).toEqual([id(4), id(1), id(3)]);
  expect(result.records[0]).toMatchObject({ effective: false, source_value: '42.50', source_unit: 'g' });
  expect(result.items[2].root_record_id).toBe(id(2));
});
test.each([
  [event(1), event(1)], [event(1, { terrarium_id: 'other' })], [event(1, { corrects: id(5) })],
  [event(1), event(2, { resident_id: 'other', corrects: id(1) })],
  [event(1), event(2, { corrects: id(1) }), event(3, { corrects: id(1) })]
])('rejects corrupt or forked chain %#', (...rows) => expect(() => projectResidentWeights(rows, 'habitat', 'resident')).toThrow());
test('CSV quotes exact source precision, control/formula prefixes and markup without executing them', () => {
  const csv = residentWeightsCsv(['=SUM(1,2)', ' +evil', '\ttext', 'plain "quote"\n<script>', '-cmd', '@cmd'].map((note, n) => event(n, { note })));
  expect(csv).toContain('"42.50","g","42.5"');
  expect(csv).toContain('"\'=SUM(1,2)"');
  expect(csv).toContain('"\' +evil"');
  expect(csv).toContain('"\'\ttext"');
  expect(csv).toContain('"plain ""quote""\n<script>"');
});

describe('exact-grams comparison and target validation', () => {
  test('exact-grams comparison across units aligns scale and handles equal bounds', () => {
    // 1 lb == 453.59237 g
    expect(compareWeightGrams('1', 'lb', '453.59237', 'g')).toBe(0);
    // 453.592371 g > 1 lb (453.592370 g)
    expect(compareWeightGrams('453.592371', 'g', '1', 'lb')).toBe(1);
    // 453.592369 g < 1 lb (453.592370 g)
    expect(compareWeightGrams('453.592369', 'g', '1', 'lb')).toBe(-1);
    // equal within same unit
    expect(compareWeightGrams('40', 'g', '40', 'g')).toBe(0);
    // lower < upper within same unit
    expect(compareWeightGrams('40', 'g', '48.5', 'g')).toBe(-1);
    // lower > upper within same unit
    expect(compareWeightGrams('48.5', 'g', '40', 'g')).toBe(1);
    // other cross-unit exact matches
    expect(compareWeightGrams('1', 'kg', '1000', 'g')).toBe(0);
    expect(compareWeightGrams('28.349523', 'g', '1', 'oz')).toBe(-1);
    expect(compareWeightGrams('28.349524', 'g', '1', 'oz')).toBe(1);
    expect(() => compareWeightGrams('bad', 'g', '1', 'g')).toThrow('WEIGHT_INVALID_VALUE');
    expect(() => compareWeightGrams('1', 'g', 'bad', 'g')).toThrow('WEIGHT_INVALID_VALUE');
  });

  test('isValidWeightTarget accepts exact valid targets and equal bounds across all units', () => {
    for (const unit of ['g', 'oz', 'lb', 'kg']) {
      expect(isValidWeightTarget({ lower: '10', upper: '20', unit })).toBe(true);
      expect(isValidWeightTarget({ lower: '10', upper: '10', unit })).toBe(true);
    }
    expect(isValidWeightTarget({ lower: '40', upper: '48.5', unit: 'g' })).toBe(true);
  });

  test('isValidWeightTarget rejects invalid bounds, types, units, and extra/missing keys', () => {
    expect(isValidWeightTarget(null)).toBe(false);
    expect(isValidWeightTarget(undefined)).toBe(false);
    expect(isValidWeightTarget([])).toBe(false);
    expect(isValidWeightTarget('not-an-object')).toBe(false);
    expect(isValidWeightTarget(123)).toBe(false);

    // lower > upper
    expect(isValidWeightTarget({ lower: '48.5', upper: '40', unit: 'g' })).toBe(false);

    // missing keys
    expect(isValidWeightTarget({ lower: '40', upper: '48.5' })).toBe(false);
    expect(isValidWeightTarget({ lower: '40', unit: 'g' })).toBe(false);
    expect(isValidWeightTarget({ upper: '48.5', unit: 'g' })).toBe(false);

    // extra keys
    expect(isValidWeightTarget({ lower: '40', upper: '48.5', unit: 'g', extra: true })).toBe(false);
    expect(isValidWeightTarget({ lower: '40', upper: '48.5', unit: 'g', note: 'target' })).toBe(false);

    // invalid unit
    expect(isValidWeightTarget({ lower: '40', upper: '48.5', unit: 'bad' })).toBe(false);
    expect(isValidWeightTarget({ lower: '40', upper: '48.5', unit: '' })).toBe(false);

    // wrong types for lower/upper
    expect(isValidWeightTarget({ lower: 40, upper: 48.5, unit: 'g' })).toBe(false);
    expect(isValidWeightTarget({ lower: '40', upper: null, unit: 'g' })).toBe(false);

    // zero or negative or bad grammar
    expect(isValidWeightTarget({ lower: '0', upper: '48.5', unit: 'g' })).toBe(false);
    expect(isValidWeightTarget({ lower: '-5', upper: '48.5', unit: 'g' })).toBe(false);
    expect(isValidWeightTarget({ lower: '.5', upper: '48.5', unit: 'g' })).toBe(false);
    expect(isValidWeightTarget({ lower: '40.', upper: '48.5', unit: 'g' })).toBe(false);
    expect(isValidWeightTarget({ lower: '40.1234567', upper: '48.5', unit: 'g' })).toBe(false);
  });

  test('validateResidentWeightPreferences enforces schema, units, and targets on rows', () => {
    // valid without targets
    expect(validateResidentWeightPreferences({ version: 1, residents: {} })).toBe(true);
    expect(validateResidentWeightPreferences({ version: 1, residents: { r1: { unit: 'g' } } })).toBe(true);
    // valid with target
    expect(validateResidentWeightPreferences({
      version: 1,
      residents: { r1: { unit: 'oz', target: { lower: '1', upper: '2', unit: 'oz' } } }
    })).toBe(true);
    // valid with additive extra fields
    expect(validateResidentWeightPreferences({
      version: 1,
      future_field: 'ok',
      residents: { r1: { unit: 'g', extra: 123, target: { lower: '40', upper: '50', unit: 'g' } } }
    })).toBe(true);

    // invalid document level
    expect(validateResidentWeightPreferences(null)).toBe(false);
    expect(validateResidentWeightPreferences(undefined)).toBe(false);
    expect(validateResidentWeightPreferences('string')).toBe(false);
    expect(validateResidentWeightPreferences([])).toBe(false);
    expect(validateResidentWeightPreferences({ version: 2, residents: {} })).toBe(false);
    expect(validateResidentWeightPreferences({ version: 1 })).toBe(false);
    expect(validateResidentWeightPreferences({ version: 1, residents: null })).toBe(false);
    expect(validateResidentWeightPreferences({ version: 1, residents: 'not-object' })).toBe(false);
    expect(validateResidentWeightPreferences({ version: 1, residents: [] })).toBe(false);

    // invalid row level
    expect(validateResidentWeightPreferences({ version: 1, residents: { r1: null } })).toBe(false);
    expect(validateResidentWeightPreferences({ version: 1, residents: { r1: 'bad' } })).toBe(false);
    expect(validateResidentWeightPreferences({ version: 1, residents: { r1: [] } })).toBe(false);
    expect(validateResidentWeightPreferences({ version: 1, residents: { r1: { unit: 'invalid' } } })).toBe(false);
    expect(validateResidentWeightPreferences({ version: 1, residents: { r1: {} } })).toBe(false);

    // invalid target on row
    expect(validateResidentWeightPreferences({
      version: 1,
      residents: { r1: { unit: 'g', target: null } }
    })).toBe(false);
    expect(validateResidentWeightPreferences({
      version: 1,
      residents: { r1: { unit: 'g', target: { lower: '50', upper: '40', unit: 'g' } } }
    })).toBe(false);
  });
});

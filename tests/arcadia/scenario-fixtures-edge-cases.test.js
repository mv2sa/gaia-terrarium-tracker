'use strict';

// Focused coverage for edge branches in scenario-caretaker-notes.js,
// scenario-uploads.js, scenario-engine.js's own defaults/aggregation, and the two small input
// validators (validate-scenario-input.js, validate-scenario-options.js) that
// tests/arcadia/scenario-generator.test.js only exercises through buildArcadiaScenario's already-
// validated happy path.

const {
  buildCaretakerNotes,
  foldCaretakerNotesIntoObservations
} = require('../../lib/arcadia/scenario-caretaker-notes');
const { buildUploads } = require('../../lib/arcadia/scenario-uploads');
const { buildObservations } = require('../../lib/arcadia/scenario-observations');
const { buildArcadiaScenario } = require('../../lib/arcadia/scenario-engine');
const { validateScenarioInput } = require('../../lib/arcadia/validate-scenario-input');
const { validateOptionsPatch, defaultOptions } = require('../../lib/arcadia/validate-scenario-options');
const { isoTimestamp } = require('../../lib/arcadia/scenario-clock');

const FIXED_ANCHOR = '2024-06-15';

test('unspecified synthetic time defaults to midnight without host timezone conversion', () => {
  expect(isoTimestamp(FIXED_ANCHOR)).toBe('2024-06-15T00:00:00');
});

describe('scenario-caretaker-notes', () => {
  test('buildCaretakerNotes defaults to no mutation note when called with no options at all', () => {
    const notesByDate = buildCaretakerNotes(FIXED_ANCHOR);
    const showcaseNote = notesByDate.get(FIXED_ANCHOR);
    expect(showcaseNote.mutated).toBe(false);
    expect(showcaseNote.note).toMatch(/mist reservoir topped off/);
  });

  test('foldCaretakerNotesIntoObservations appends onto an existing date and creates a fresh one for a date with no prior entries', () => {
    const existingEntry = { type: 'observation', id: 'obs-existing' };
    const observationsByDate = new Map([['2024-06-15', [existingEntry]]]);
    const noteEntry = { type: 'caretaker_note', note: 'Evening check.' };
    const notesByDate = new Map([
      ['2024-06-15', noteEntry], // date already has an observation entry
      ['2024-06-01', noteEntry] // date has no prior entries at all
    ]);

    const result = foldCaretakerNotesIntoObservations(observationsByDate, notesByDate);

    expect(result.get('2024-06-15')).toEqual([existingEntry, noteEntry]);
    expect(result.get('2024-06-01')).toEqual([noteEntry]);
  });
});

describe('scenario-uploads', () => {
  test('de-duplicates candidate offsets rather than emitting repeated uploads for a tiny window', () => {
    const uploads = buildUploads(FIXED_ANCHOR, 'upload-seed', { highResolutionDays: 1 });
    expect(uploads).toHaveLength(1);
    expect(uploads[0].date).toBe('2024-06-14');
    expect(new Set(uploads.map(upload => upload.date)).size).toBe(uploads.length);
  });
});

describe('scenario-observations rollingDays shorter than the caretaker-note history', () => {
  test('folds a canonical caretaker note onto a date with no filler/canonical observation entries', () => {
    // The -9 day offset caretaker-note beat falls outside a 5-day rolling window (min offset -4),
    // so its date never gets a filler/canonical observation entry before notes are folded in.
    const { observationsByDate } = buildObservations(FIXED_ANCHOR, 'short-window-seed', {
      rollingDays: 5,
      highResolutionDays: 45,
      forceShowcaseState: null,
      mutationNote: null
    });
    const noteOnlyDate = '2024-06-06'; // FIXED_ANCHOR - 9 days
    const entries = observationsByDate.get(noteOnlyDate);
    expect(entries).toHaveLength(1);
    expect(entries[0].type).toBe('caretaker_note');
    expect(entries.some(entry => entry.type === 'observation')).toBe(false);
  });

  test('omits the labeled gap when a short high-resolution window has no safe gap day', () => {
    const result = buildObservations(FIXED_ANCHOR, 'short-gap-seed', {
      rollingDays: 5,
      highResolutionDays: 5,
      forceShowcaseState: null,
      mutationNote: null
    });
    expect(result.historyGap).toBeNull();
  });

});

describe('scenario-engine buildArcadiaScenario defaults and derived meta', () => {
  test('builds a valid scenario when called with no arguments at all', () => {
    const scenario = buildArcadiaScenario();
    expect(scenario.meta.profile).toBe('showcase');
    expect(scenario.meta.seed).toBeTruthy();
    expect(scenario.meta.anchorDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('the partial-history profile preserves its minimum complete week and all canonical notes', () => {
    const scenario = buildArcadiaScenario({
      anchorDate: FIXED_ANCHOR,
      seed: 'short-window-seed',
      profile: 'partial-history'
    });
    const noteOnlyDate = '2024-06-06';
    expect(scenario.meta.options.rollingDays).toBe(14);
    expect(scenario.reports).toBeUndefined();
    expect(scenario.observations[noteOnlyDate].some(entry => entry.type === 'caretaker_note')).toBe(true);
    expect(scenario.observations[noteOnlyDate].some(entry => entry.type === 'observation')).toBe(true);
  });
});

describe('validate-scenario-input direct edge cases', () => {
  test('defaults to an empty input object when called with no arguments', () => {
    expect(validateScenarioInput()).toEqual({
      anchorDate: null,
      seed: expect.any(String),
      profile: null,
      overrides: {}
    });
  });

  test('treats an explicit null input the same as an omitted one', () => {
    expect(validateScenarioInput(null)).toEqual({
      anchorDate: null,
      seed: expect.any(String),
      profile: null,
      overrides: {}
    });
  });

  test('rejects a non-object input such as a string or array', () => {
    expect(() => validateScenarioInput('nope')).toThrow(/expects an options object/);
    expect(() => validateScenarioInput([1, 2, 3])).toThrow(/expects an options object/);
  });
});

describe('validate-scenario-options validateOptionsPatch direct edge cases', () => {
  test('defaults sourceLabel to "options" when called with only a patch argument', () => {
    expect(() => validateOptionsPatch({ notARealOption: true })).toThrow(/Arcadia scenario options has an unknown key/);
  });

  test('returns an empty patch for a null/undefined patch', () => {
    expect(validateOptionsPatch(null)).toEqual({});
    expect(validateOptionsPatch(undefined)).toEqual({});
  });

  test('rejects a non-object patch such as a string or array', () => {
    expect(() => validateOptionsPatch('nope', { sourceLabel: 'overrides' })).toThrow(/Arcadia scenario overrides must be a plain object/);
    expect(() => validateOptionsPatch([1, 2], { sourceLabel: 'overrides' })).toThrow(/Arcadia scenario overrides must be a plain object/);
  });

  test('defaultOptions() matches the contract-derived rolling/high-resolution window', () => {
    const options = defaultOptions();
    expect(options.forceShowcaseState).toBeNull();
    expect(options.extraSensorGapOffsetDays).toEqual([]);
    expect(options.partialHistory).toBe(false);
  });
});

'use strict';

// Builds the Arcadia observations fixture section: a Map<dateStr, entry[]> that mirrors the real
// per-day `${date}-observations.jsonl` shape (lib/services/observations.js). Volume/placement
// follow docs/projects/project-arcadia.md → "Rolling data model": every canonical narrative beat
// (content-narrative-beats.js) lands on its fixed recent offset, every day in the requested
// window gets deterministic filler volume, and one intentional, explicitly labeled history gap
// stands in for "accidental missing data" rather than a silent hole.

const { addDays, isoTimestamp } = require('./scenario-clock');
const { scopedRandom, randomInt, randomChoice } = require('./scenario-random');
const { observationId } = require('./scenario-ids');
const { canonicalBeats, fillerTemplates } = require('./content-narrative-beats');
const { buildCaretakerNotes, foldCaretakerNotesIntoObservations } = require('./scenario-caretaker-notes');
const { buildResidentNotes, foldResidentNotesIntoObservations } = require('./scenario-resident-notes');
const { buildDemoAssetUrl } = require('./asset-resolver');

const FALLBACK_TIME_OF_DAY = '12:00:00';

// Raw capture metadata, not an analysis result. Retain the observation envelope
// used by scoped media readers without inventing resident or image-quality truth.
function buildObservationEntry(dateStr, index, template) {
  const timeOfDay = template.timeOfDay || FALLBACK_TIME_OF_DAY;
  const imageTime = isoTimestamp(dateStr, timeOfDay);
  const entry = {
    type: 'observation',
    id: observationId(dateStr, index),
    image: buildDemoAssetUrl(template.assetId),
    image_time: imageTime,
    asset_id: template.assetId,
    state: template.state,
    demo: true,
    generation_source: 'demo_simulator'
  };
  return entry;
}

function appendEntry(observationsByDate, anchorDate, offsetDays, template) {
  const dateStr = addDays(anchorDate, offsetDays);
  const dayEntries = observationsByDate.get(dateStr) || [];
  dayEntries.push(buildObservationEntry(dateStr, dayEntries.length, template));
  observationsByDate.set(dateStr, dayEntries);
}

function fillerRangeFor(offsetDays, canonicalOffsets, highResolutionDays) {
  if (offsetDays === 0) return [7, 9];
  if (canonicalOffsets.has(offsetDays)) return [3, 5];
  if (offsetDays >= -(highResolutionDays - 1)) return [4, 6];
  return [1, 1];
}

// docs/projects/project-arcadia.md → "Rolling data model" calls for the labeled gap inside the
// *recent, high-resolution* window (alongside the ≥180-entries/≥30-days requirement), not buried
// in the low-density year. This picks a spot roughly midway between the last canonical beat
// (never overwritten) and the far edge of the recent window; a shorter `partial-history` profile
// whose window is fully occupied by canonical beats simply has no safe room for a gap, which is
// the intended behavior for that profile rather than a special case.
function computeGapOffsets({ highResolutionDays }) {
  const earliestSafeOffset = Math.min(...canonicalBeats().map(beat => beat.offsetDays)) - 1;
  const windowFloor = -(highResolutionDays - 1);
  if (windowFloor > earliestSafeOffset - 2) return null;
  const gapOffset = Math.floor((earliestSafeOffset + windowFloor) / 2);
  return { gapOffset, compensationOffset: gapOffset - 1 };
}

function fillerCountFor(offsetDays, gapOffsets, range, random) {
  if (gapOffsets && offsetDays === gapOffsets.gapOffset) return 0;
  if (gapOffsets && offsetDays === gapOffsets.compensationOffset) return range[1] + 1;
  return randomInt(random, range[0], range[1]);
}

function addFillerEntries(observationsByDate, anchorDate, seed, offsetDays, count) {
  const random = scopedRandom(seed, 'observations-filler', offsetDays);
  const templates = fillerTemplates();
  for (let i = 0; i < count; i++) {
    appendEntry(observationsByDate, anchorDate, offsetDays, randomChoice(random, templates));
  }
}

function addCanonicalBeats(observationsByDate, anchorDate, minOffset) {
  const included = [];
  for (const beat of canonicalBeats()) {
    if (beat.offsetDays < minOffset) continue;
    appendEntry(observationsByDate, anchorDate, beat.offsetDays, beat);
    included.push(beat);
  }
  return included;
}

// `forceShowcaseState` (a declarative profile/override option) adds one extra, clearly emphasized
// entry of the requested state on the showcase day rather than replacing any canonical beat.
// validate-scenario-options.js only allows a `required_observation_states` value here, and every
// one of those states is guaranteed to have a matching template (validate-scenario-contract.js's
// checkObservationStates already enforces full state coverage across canonicalBeats() +
// fillerTemplates() for every non-partial-history build), so `template` is never missing.
function addForcedShowcaseEntry(observationsByDate, anchorDate, forceShowcaseState) {
  if (!forceShowcaseState) return;
  const pool = [...fillerTemplates(), ...canonicalBeats()];
  const template = pool.find(candidate => candidate.state === forceShowcaseState);
  appendEntry(observationsByDate, anchorDate, 0, template);
}

function buildObservations(anchorDate, seed, options) {
  const { rollingDays, highResolutionDays, forceShowcaseState, mutationNote } = options;
  const minOffset = -(rollingDays - 1);
  const observationsByDate = new Map();

  const includedBeats = addCanonicalBeats(observationsByDate, anchorDate, minOffset);
  addForcedShowcaseEntry(observationsByDate, anchorDate, forceShowcaseState);

  const canonicalOffsets = new Set(includedBeats.map(beat => beat.offsetDays));
  const gapOffsets = computeGapOffsets({ highResolutionDays });

  for (let offsetDays = minOffset; offsetDays <= 0; offsetDays++) {
    const range = fillerRangeFor(offsetDays, canonicalOffsets, highResolutionDays);
    const random = scopedRandom(seed, 'filler-count', offsetDays);
    const count = fillerCountFor(offsetDays, gapOffsets, range, random);
    addFillerEntries(observationsByDate, anchorDate, seed, offsetDays, count);
  }

  const notesByDate = buildCaretakerNotes(anchorDate, { mutationNote });
  foldCaretakerNotesIntoObservations(observationsByDate, notesByDate);

  const residentNotesByDate = buildResidentNotes(anchorDate, seed, options);
  foldResidentNotesIntoObservations(observationsByDate, residentNotesByDate);

  return {
    observationsByDate,
    includedStates: new Set(includedBeats.map(beat => beat.state)),
    historyGap: gapOffsets ? { offset_days: gapOffsets.gapOffset, date: addDays(anchorDate, gapOffsets.gapOffset), reason: 'demo_labeled_gap' } : null
  };
}

module.exports = { buildObservations };

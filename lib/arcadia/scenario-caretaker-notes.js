'use strict';

// Canonical Arcadia caretaker-note beats. These are the "Keeper routine" content pillar
// (docs/projects/project-arcadia.md → "Content pillars") rendered as `type: 'caretaker_note'`
// entries in the same per-date shape `lib/services/caretaker-note.js` persists/reads (one note
// per date; a later save replaces the prior note for that date rather than appending a second
// one) — kept in its own module because caretaker_notes is a distinct required fixture section
// (lib/arcadia-contract.json → content.required_fixture_sections), even though the eventual
// on-disk representation is folded into that date's observations JSONL file.

const { addDays, isoTimestamp } = require('./scenario-clock');

const CANONICAL_NOTE_BEATS = [
  { offsetDays: 0, note: 'Evening check: mist reservoir topped off and water dish refreshed.', timeOfDay: '20:30:00' },
  { offsetDays: -2, note: 'Feeding day: insect feeder dish refreshed and feeding ledge wiped down.', timeOfDay: '19:20:00' },
  { offsetDays: -5, note: 'Post-misting check: condensation looked normal and the ventilation fan was verified running.', timeOfDay: '07:15:00' },
  { offsetDays: -9, note: 'Bioactive check: trimmed a small amount of pothos growth and confirmed cleanup-crew activity.', timeOfDay: '11:10:00' }
];

// The sole caller (buildCaretakerNotes below) always passes an explicit `{ mutated }`, so this
// helper has no default-value branch of its own to fall back on.
function buildCaretakerNoteEntry(anchorDate, beat, { mutated }) {
  const dateStr = addDays(anchorDate, beat.offsetDays);
  return {
    date: dateStr,
    entry: {
      type: 'caretaker_note',
      timestamp: isoTimestamp(dateStr, beat.timeOfDay),
      note: beat.note,
      demo: true,
      mutated
    }
  };
}

// Returns a Map<dateStr, noteEntry>. When `mutationNote` is set (the `mutated` named profile), it
// replaces the showcase-day (offset 0) note — mirroring how a real keeper edit replaces, rather
// than appends to, that date's single caretaker note.
function buildCaretakerNotes(anchorDate, { mutationNote = null } = {}) {
  const notesByDate = new Map();
  for (const beat of CANONICAL_NOTE_BEATS) {
    const useMutation = mutationNote && beat.offsetDays === 0;
    const beatToUse = useMutation ? { ...beat, note: mutationNote } : beat;
    const { date, entry } = buildCaretakerNoteEntry(anchorDate, beatToUse, { mutated: Boolean(useMutation) });
    notesByDate.set(date, entry);
  }
  return notesByDate;
}

// Appends each date's canonical note entry onto that date's observation-entry array (mutates and
// returns `observationsByDate` for convenience).
function foldCaretakerNotesIntoObservations(observationsByDate, notesByDate) {
  for (const [date, note] of notesByDate.entries()) {
    const existing = observationsByDate.get(date) || [];
    existing.push(note);
    observationsByDate.set(date, existing);
  }
  return observationsByDate;
}

module.exports = { buildCaretakerNotes, foldCaretakerNotesIntoObservations };

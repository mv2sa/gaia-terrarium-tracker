'use strict';

const { createObservationLogStore } = require('../observation-log-store');
const { selectCaretakerNote } = require('../caretaker-note-select');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validDate(value) {
  return typeof value === 'string' && DATE_RE.test(value);
}

function createCaretakerNoteService(deps) {
  const {
    fs,
    observationJsonlPath,
    dateFactory,
    logger
  } = deps;
  const observationLog = deps.observationLogStore || createObservationLogStore({ fs });

  function notePath(observationsDir, date, error) {
    if (!validDate(date)) return { status: 400, body: { error } };
    const obsFile = observationJsonlPath(observationsDir, date);
    if (!obsFile) return { status: 400, body: { error: 'Invalid observation date' } };
    return { obsFile };
  }

  function getNote(tPaths, date) {
    const resolved = notePath(tPaths.observationsDir, date, 'Valid date query parameter (YYYY-MM-DD) is required.');
    if (resolved.status) return resolved;
    try {
      const content = fs.readFileSync(resolved.obsFile);
      const selected = selectCaretakerNote(content);
      if (selected) {
        return { body: { type: selected.type, timestamp: selected.timestamp, note: selected.note } };
      }
      return { body: { note: '' } };
    } catch (err) {
      if (err.code === 'ENOENT') return { body: { note: '' } };
      logger.error('Error reading caretaker note:', err);
      return { status: 500, body: { error: 'Failed to read caretaker note.' } };
    }
  }

  async function saveNote(tPaths, body) {
    const { date, note } = Object(body);
    const resolved = notePath(tPaths.observationsDir, date, 'Valid date parameter (YYYY-MM-DD) is required.');
    if (resolved.status) return resolved;

    if (note !== undefined && typeof note !== 'string') return { status: 400, body: { error: 'Note must be text.' } };

    try {
      const entry = {
        type: 'caretaker_note',
        timestamp: dateFactory().toISOString(),
        note: note || ''
      };
      await observationLog.appendObservationEntry(tPaths.observationsDir, `${date}-observations.jsonl`, entry);

      return { body: { success: true, entry } };
    } catch (err) {
      logger.error('Failed to save caretaker note:', err);
      return { status: 500, body: { error: 'Failed to save caretaker note: ' + err.message } };
    }
  }

  return { getNote, saveNote };
}

module.exports = { createCaretakerNoteService, validDate };

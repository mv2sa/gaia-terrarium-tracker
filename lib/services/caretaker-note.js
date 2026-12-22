'use strict';

const { createObservationLogStore } = require('../observation-log-store');
const { selectCaretakerNote } = require('../caretaker-note-select');

const { isValidCivilDate: validDate } = require('../civil-date');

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
      const append = () => observationLog.appendObservationEntry(tPaths.observationsDir, `${date}-observations.jsonl`, entry);
      if (tPaths.demo) {
        // A reset may have queued between request scoping and the append.
        await deps.withWorkspaceLifecycleLock(tPaths.workspaceRoot, () => {
          deps.assertWorkspaceGeneration(tPaths);
          return append();
        });
      } else await append();

      return { body: { success: true, entry } };
    } catch (err) {
      if (err.code === 'DEMO_WORKSPACE_STALE') {
        return { status: 409, body: { code: err.code, error: 'The workspace changed. Reload before saving.' } };
      }
      logger.error('Failed to save caretaker note:', err);
      return { status: 500, body: { error: 'Failed to save caretaker note: ' + err.message } };
    }
  }

  return { getNote, saveNote };
}

module.exports = { createCaretakerNoteService, validDate };

'use strict';

const { isValidCivilDate } = require('../civil-date');

function createObservationsService(deps) {
  const { fs, path, getLocalDateStr, cameraFramesForDate, demoCameraFramesForDate, timelapseImageUrl, pathInsideDir } = deps;

  function observationJsonlPath(observationsDir, dateStr) {
    if (!isValidCivilDate(dateStr)) return null;
    const filePath = path.resolve(observationsDir, `${dateStr}-observations.jsonl`);
    return pathInsideDir(filePath, observationsDir) ? filePath : null;
  }

  function readObservationEntries(filePath) {
    return fs.readFileSync(filePath, 'utf8').split('\n').flatMap(line => {
      if (!line.trim()) return [];
      try {
        const entry = JSON.parse(line);
        return entry && typeof entry === 'object' ? [entry] : [];
      } catch (_) { return []; }
    });
  }

  function listObservations(tPaths, requestedDate) {
    const dateStr = requestedDate || getLocalDateStr();
    const obsFile = observationJsonlPath(tPaths.observationsDir, dateStr);
    if (!obsFile) return { status: 400, body: { error: 'Invalid observation date' } };
    const observations = fs.existsSync(obsFile)
      ? readObservationEntries(obsFile).filter(entry => entry.type === 'caretaker_note' && typeof entry.note === 'string')
        .map(entry => ({ type: 'caretaker_note', timestamp: entry.timestamp, note: entry.note }))
      : [];
    const hasCameraHistorySource = tPaths.terrarium?.has_camera !== false || !!tPaths.terrarium?.camera_prefix;
    if (hasCameraHistorySource) {
      try {
        // The injected timelapse enumerator owns file safety, enclosure ownership and demo scoping.
        // Camera history is a read-only projection; analysis logs never establish frame existence.
        const frames = tPaths.demo === true
          ? demoCameraFramesForDate(tPaths, dateStr)
          : cameraFramesForDate(dateStr, tPaths.terrarium?.camera_prefix || '', tPaths.terrariumId);
        observations.push(...frames.map(frame => ({
          type: 'camera_frame',
          image: frame.path,
          image_url: timelapseImageUrl(frame.path, tPaths.terrariumId),
          image_time: frame.mtime.toISOString()
        })));
      } catch (err) {
        if (err.code !== 'CAMERA_PREFIX_REQUIRED') throw err;
        return { status: err.status || 409, body: { error: err.message, code: err.code, camera_status: err.cameraStatus } };
      }
    }
    return { body: observations };
  }

  // Historical readers remain available to backup and canonical sensor evidence consumers.
  // They do not feed the active observations response or rewrite the archived source records.
  function readObservationsRange(observationsDir, startDate, endDate) {
    if (!observationsDir || !fs.existsSync(observationsDir)) return [];
    let files;
    try { files = fs.readdirSync(observationsDir); } catch (_) { return []; }
    const out = [];
    for (const file of files) {
      const match = file.match(/^(\d{4}-\d{2}-\d{2})-observations\.jsonl$/);
      if (!match || match[1] < startDate || match[1] > endDate) continue;
      try {
        out.push(...readObservationEntries(path.join(observationsDir, file)).map(entry => ({ ...entry, date: match[1] })));
      } catch (_) {}
    }
    return out;
  }

  function readObservationRecordsForDates(observationsDir, dateList = []) {
    const records = [];
    if (!observationsDir || !fs.existsSync(observationsDir) || !Array.isArray(dateList)) return records;
    for (const dateStr of dateList) {
      const obsFile = observationJsonlPath(observationsDir, dateStr);
      if (!obsFile || !fs.existsSync(obsFile)) continue;
      records.push(...readObservationEntries(obsFile).map(entry => ({ entry, source_civil_date: dateStr })));
    }
    return records;
  }

  return { observationJsonlPath, readObservationEntries, listObservations, readObservationsRange, readObservationRecordsForDates };
}

module.exports = { createObservationsService };

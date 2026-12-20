'use strict';

const { createMediaOriginals } = require('./media-originals');
const { parseCameraFrameFilename } = require('./camera-filename');
const { captureTimestamp, createUploadCaptureTime, filenameCaptureTime } = require('./upload-capture-time');
const { createSourceLogs } = require('./timeline-source-logs');
const { sourceFailure, sourceLimits, validDate, assertScope, stableId, storageTime,
  instantMetadata, createBudget } = require('./timeline-source-common');
const { projectLedger } = require('./resident-note-ledger');

function buildResidentTimelineItem(chain, residentLookup, timezone, scope) {
  const rootAt = (chain.root && typeof chain.root.entered_at === 'string')
    ? captureTimestamp(chain.root.entered_at)
    : null;
  const meta = instantMetadata(rootAt, 'recorded_timestamp', timezone);
  const resInfo = residentLookup(chain.resident_id);
  const effectiveDate = validDate(chain.date) ? chain.date : chain.firstFileDate;
  return {
    id: stableId(scope, 'note', [effectiveDate, chain.note_id], [effectiveDate, chain.note_id]),
    type: 'note',
    kind: 'resident',
    ...meta,
    date: effectiveDate,
    note_id: chain.note_id,
    resident: {
      id: chain.resident_id ?? null,
      name: resInfo.name ?? null,
      // Bind the action to the authority that supplied the displayed name, not
      // the possibly much older revision recorded when the note was written.
      context_epoch: resInfo.context_epoch,
      archived: Boolean(resInfo.archived)
    },
    note: chain.quarantined ? null : chain.currentLeaf.note,
    edited: Boolean(chain.revisions && chain.revisions.length > 1),
    unavailable: Boolean(chain.quarantined),
    source: chain.root?.source ?? null
  };
}

function groupAndSortResidentChains(ledger) {
  const residentChainsByDate = new Map();
  for (const chain of ledger.chainsById.values()) {
    const effectiveDate = validDate(chain.date) ? chain.date : chain.firstFileDate;
    let list = residentChainsByDate.get(effectiveDate);
    if (!list) {
      list = [];
      residentChainsByDate.set(effectiveDate, list);
    }
    list.push(chain);
  }
  for (const list of residentChainsByDate.values()) {
    list.sort((a, b) => {
      const aTime = (a.root && typeof a.root.entered_at === 'string') ? a.root.entered_at : '';
      const bTime = (b.root && typeof b.root.entered_at === 'string') ? b.root.entered_at : '';
      const timeCmp = bTime.localeCompare(aTime);
      if (timeCmp !== 0) return timeCmp;
      return b.note_id.localeCompare(a.note_id);
    });
  }
  return residentChainsByDate;
}

function createTimelineSources({ fs, path, openOriginal = createMediaOriginals({ fs, path }),
  readCameraFrames, readDemoFrames, makeMedia, timezone, now = Date.now, limits, resolveResidents }) {
  const bounds = sourceLimits(limits);
  if (typeof timezone !== 'string' || !timezone) throw sourceFailure('TIMELINE_SOURCE_INVALID_TIMEZONE');
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); }
  catch (_) { throw sourceFailure('TIMELINE_SOURCE_INVALID_TIMEZONE'); }
  const logs = createSourceLogs({ fs, path, openOriginal, limits: bounds });
  const { uploadedIdentity } = createUploadCaptureTime({ path });

  async function* camera(scope, { signal } = {}) {
    assertScope(scope, path);
    const read = scope.tPaths.demo ? readDemoFrames : readCameraFrames;
    if (typeof read !== 'function') throw sourceFailure('TIMELINE_SOURCE_UNAVAILABLE');
    const spend = createBudget(bounds, now, signal);
    await spend('maxRecords', 0);
    for await (const frame of read(scope)) {
      await spend('maxRecords');
      const relativePath = frame.relativePath;
      if (typeof relativePath !== 'string' || path.isAbsolute(relativePath) || /[\0\\]/.test(relativePath) ||
          relativePath.split('/').some(part => !part || part === '.' || part === '..')) throw sourceFailure('TIMELINE_SOURCE_INVALID_PATH');
      const filename = path.basename(relativePath);
      if (frame.filename !== filename) throw sourceFailure('TIMELINE_SOURCE_INVALID_PATH');
      const parsed = parseCameraFrameFilename(filename);
      let metadata;
      if (scope.tPaths.demo) {
        metadata = instantMetadata(captureTimestamp(frame.at), 'demo_asset', timezone);
      } else {
        if (!parsed?.validTimestamp) continue;
        const stamp = parsed.timestamp;
        const date = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
        const directoryDate = relativePath.match(/^(\d{4})\/(\d{2})\/(\d{2})\//);
        if ((directoryDate && date !== directoryDate.slice(1).join('-')) ||
            (frame.expectedDate && frame.expectedDate !== date)) continue;
        const localTime = `${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}`;
        metadata = { date, sortTime: Number(stamp.slice(8, 10)) * 3600 + Number(stamp.slice(10, 12)) * 60 + Number(stamp.slice(12, 14)), time: { at: null,
          basis: 'filename', precision: 'local_clock', localTime, timezone, offset: null,
          ambiguity: 'unresolved' } };
      }
      yield { id: stableId(scope, 'camera', [relativePath, frame.identity], relativePath), type: 'camera', ...metadata,
        storage_time: storageTime(frame.mtimeMs),
        media: await makeMedia(scope, { kind: scope.tPaths.demo ? 'demo_asset' : 'camera', relativePath, identity: frame.identity }) };
    }
  }

  async function captureTimes(scope, spend, uploads, initialBytes) {
    let bytes = initialBytes;
    const tPaths = { ...scope.tPaths, terrariumId: scope.terrariumId };
    for await (const file of logs.files(tPaths.observationsDir, logs.logName, spend)) {
      for await (const { row, line } of logs.rows(tPaths.observationsDir, file, spend)) {
        const name = uploadedIdentity(row.image, tPaths);
        if (!uploads.has(name)) continue;
        const imageTime = captureTimestamp(row.image_time);
        const at = imageTime || captureTimestamp(row.observation?.datetime);
        if (!at) continue;
        const rank = imageTime ? 2 : 1;
        const upload = uploads.get(name);
        const previous = upload.capture;
        // Directory enumeration order cannot change metadata precedence or revision choice.
        if (previous && (previous.rank > rank || (previous.rank === rank &&
            (previous.file > file.name || (previous.file === file.name && previous.line > line))))) continue;
        const value = { at, rank, file: file.name, line,
          basis: imageTime ? 'historical_image_time' : 'historical_observation_datetime' };
        bytes += Buffer.byteLength(JSON.stringify([name, value])) + 128 - (previous ? previous.bytes : 0);
        value.bytes = Buffer.byteLength(JSON.stringify([name, value])) + 128;
        if (bytes > bounds.maxMapBytes) throw sourceFailure('TIMELINE_SOURCE_LIMIT');
        upload.capture = value;
      }
    }
  }

  async function* upload(scope, { signal } = {}) {
    assertScope(scope, path);
    const spend = createBudget(bounds, now, signal);
    await spend('maxRecords', 0);
    const uploads = new Map();
    let bytes = 0;
    for await (const file of logs.files(scope.tPaths.photosDir, name => !name.startsWith('.') && /\.jpe?g$/i.test(name), spend)) {
      await spend('maxRecords');
      bytes += Buffer.byteLength(JSON.stringify([file.name, file.identity])) + 512;
      if (uploads.size >= bounds.maxMapEntries || bytes > bounds.maxMapBytes) throw sourceFailure('TIMELINE_SOURCE_LIMIT');
      uploads.set(file.name, file);
    }
    if (!uploads.size) return;
    await captureTimes(scope, spend, uploads, bytes);
    for (const file of uploads.values()) {
      await spend('maxRecords', 0);
      const historical = file.capture;
      const at = historical ? historical.at : filenameCaptureTime(file.name);
      yield { id: stableId(scope, 'upload', [file.name, file.identity], file.name), type: 'upload',
        ...instantMetadata(at, historical ? historical.basis : 'filename', timezone),
        storage_time: storageTime(file.stat.mtimeMs), uploaded_at: null,
        media: await makeMedia(scope, { kind: 'upload', relativePath: file.name, identity: file.identity }) };
    }
  }

  async function* note(scope, { signal } = {}) {
    assertScope(scope, path);
    const spend = createBudget(bounds, now, signal);
    await spend('maxRecords', 0);

    const caretakerItemsByFile = [];
    const residentRows = [];
    let mapBytes = 0;

    for await (const file of logs.files(scope.tPaths.observationsDir, logs.logName, spend)) {
      const fileDate = file.name.slice(0, 10);
      let previous;
      let revision = 0;
      const fileCaretakers = [];

      for await (const { row, line } of logs.rows(scope.tPaths.observationsDir, file, spend)) {
        if (row.type === 'caretaker_note' && typeof row.note === 'string') {
          const noteBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 128;
          if (mapBytes + noteBytes > bounds.maxMapBytes) throw sourceFailure('TIMELINE_SOURCE_LIMIT');
          mapBytes += noteBytes;
          if (previous) fileCaretakers.push(previous);
          previous = {
            id: stableId(scope, 'note', [file.name, line, row], [file.name, line]),
            type: 'note',
            ...instantMetadata(captureTimestamp(row.timestamp), 'recorded_timestamp', timezone),
            date: fileDate,
            note: row.note,
            revision: { number: ++revision, current: false }
          };
        } else if (row.type === 'resident_note') {
          const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 128;
          if (mapBytes + rowBytes > bounds.maxMapBytes || residentRows.length + 1 > bounds.maxMapEntries) {
            throw sourceFailure('TIMELINE_SOURCE_LIMIT');
          }
          mapBytes += rowBytes;
          residentRows.push({ ...row, _fileDate: fileDate, _line: line });
        }
      }
      if (previous) fileCaretakers.push({ ...previous, revision: { ...previous.revision, current: true } });
      caretakerItemsByFile.push({ fileDate, items: fileCaretakers });
    }

    residentRows.sort((a, b) => {
      const dateCmp = a._fileDate.localeCompare(b._fileDate);
      if (dateCmp !== 0) return dateCmp;
      return a._line - b._line;
    });

    let residentLookup;
    if (residentRows.length > 0) {
      try {
        residentLookup = typeof resolveResidents === 'function'
          ? await resolveResidents(scope)
          : (id => ({ id: id ?? null, name: null, archived: false }));
      } catch (_) {
        throw sourceFailure('TIMELINE_SOURCE_UNAVAILABLE');
      }
    }

    const ledger = projectLedger(residentRows, {
      terrariumId: scope.terrariumId
    });

    const residentChainsByDate = groupAndSortResidentChains(ledger);

    for (const { fileDate, items } of caretakerItemsByFile) {
      for (const item of items) {
        yield item;
      }
      const chains = residentChainsByDate.get(fileDate) || [];
      for (const chain of chains) {
        await spend('maxRecords', 0);
        yield buildResidentTimelineItem(chain, residentLookup, timezone, scope);
      }
      residentChainsByDate.delete(fileDate);
    }

    for (const chains of residentChainsByDate.values()) {
      for (const chain of chains) {
        await spend('maxRecords', 0);
        yield buildResidentTimelineItem(chain, residentLookup, timezone, scope);
      }
    }
  }
  return { camera, upload, note };
}

module.exports = { createTimelineSources };

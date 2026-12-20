'use strict';

const { withFileMutationLock } = require('../fs-mutation-lock');
const { TERRARIUM_ID } = require('../resident-profile-schema');
const { WEIGHT_SUBJECT_ID } = require('../resident-weight-ledger');
const { weightCivilClock, weightDateOccupied } = require('../resident-weight-values');
const { createObservationLogStore } = require('../observation-log-store');
const {
  noteError,
  computeRequestHash,
  validateGregorianDate,
  validateCreateBody,
  validateReviseBody,
  validateLinkBody,
  validateNoteText,
  isRowTextValid,
  parseCandidateLine,
  projectLedger,
  projectResidentView,
  projectDateView,
  committedRevisionReplay
} = require('../resident-note-ledger');
const {
  scanLimits,
  scanObservations,
  matchesFileIdentity,
  OBS_FILE_REGEX
} = require('../resident-note-scan');
const { splitBufferLines } = require('../caretaker-note-select');

function findCaretakerSourceInRaw(raw, sourceTimestamp, sourceLineSha256, cryptoImpl) {
  if (!raw || raw.length === 0) return null;
  const lines = splitBufferLines(raw);
  for (const lineBytes of lines) {
    if (lineBytes.length === 0) continue;
    const hash = cryptoImpl.createHash('sha256').update(lineBytes).digest('hex');
    if (hash !== sourceLineSha256) continue;

    let parsed;
    try {
      parsed = JSON.parse(lineBytes.toString('utf8'));
    } catch (_) {
      throw noteError('NOTE_SOURCE_CHANGED', 409);
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        parsed.type !== 'caretaker_note' || parsed.timestamp !== sourceTimestamp ||
        typeof parsed.note !== 'string') {
      throw noteError('NOTE_SOURCE_CHANGED', 409);
    }

    let isValidUtf8 = true;
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(lineBytes);
    } catch (_) {
      isValidUtf8 = false;
    }

    if (!isValidUtf8 || !isRowTextValid(parsed.note, 16000)) {
      throw noteError('NOTE_SOURCE_UNSUPPORTED', 400);
    }

    return { note: parsed.note, timestamp: parsed.timestamp };
  }
  return null;
}

function extractGeneralNote(selectedGeneral, validLinkedRoots, date) {
  if (!selectedGeneral) return null;

  const linkedResidentIds = new Set();
  for (const root of validLinkedRoots) {
    if (root.source.date === date &&
        root.source.timestamp === selectedGeneral.timestamp &&
        root.source.line_sha256 === selectedGeneral.line_sha256) {
      linkedResidentIds.add(root.resident_id);
    }
  }

  return {
    timestamp: selectedGeneral.timestamp ?? null,
    note: selectedGeneral.note,
    line_sha256: selectedGeneral.line_sha256,
    linked_resident_ids: [...linkedResidentIds].sort()
  };
}

function checkDuplicateLink(ledger, residentId, date, sourceTimestamp, sourceLineSha256) {
  for (const root of ledger.validLinkedRoots) {
    if (root.resident_id === residentId &&
        root.source.date === date &&
        root.source.timestamp === sourceTimestamp &&
        root.source.line_sha256 === sourceLineSha256) {
      throw noteError('NOTE_ALREADY_LINKED', 409);
    }
  }
}

function parseRowsFromDateBuffer(raw, fileDate) {
  const lines = splitBufferLines(raw);
  const rows = [];
  let skippedLines = 0;
  for (const line of lines) {
    const parsed = parseCandidateLine(line);
    if (parsed) {
      if (parsed.error) {
        skippedLines++;
      } else {
        rows.push({ ...parsed.row, _fileDate: fileDate });
      }
    }
  }
  return { rows, skippedLines };
}

function assertCanonicalFilesUnchanged(fs, observationsDir, targetDate, fileIdentities, limits) {
  let dirEntries;
  try {
    dirEntries = fs.readdirSync(observationsDir);
  } catch (err) {
    if (err.code === 'ENOENT') {
      dirEntries = [];
    } else {
      throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
    }
  }

  if (dirEntries.length > limits.maxEntries) {
    throw noteError('NOTE_SCAN_LIMIT', 503);
  }

  const scannedDates = new Set(fileIdentities.keys());
  const currentCanonicalDates = new Set();
  for (const entry of dirEntries) {
    const match = OBS_FILE_REGEX.exec(entry);
    if (!match) continue;
    currentCanonicalDates.add(match[1]);
  }

  for (const date of currentCanonicalDates) {
    if (date !== targetDate && !scannedDates.has(date)) {
      throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
    }
  }
  for (const date of scannedDates) {
    if (date !== targetDate && !currentCanonicalDates.has(date)) {
      throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
    }
  }

  for (const [date, info] of fileIdentities.entries()) {
    if (date === targetDate) continue;
    let currentStat;
    try {
      currentStat = fs.statSync(info.filePath);
    } catch (_) {
      throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
    }
    if (!matchesFileIdentity(info.stat, currentStat)) {
      throw noteError('NOTE_HISTORY_UNAVAILABLE', 503);
    }
  }
}

function assertNoteEpoch(expected, authority) {
  if (typeof expected !== 'string' || expected !== authority.context_epoch) {
    throw noteError('NOTE_EPOCH_CONFLICT', 409, 'The residents or enclosure settings changed. Check the resident before saving.');
  }
}

// Exact retries (including pre-epoch clients) acknowledge an existing operation,
// never a new write. Only after that lookup require the epoch the keeper read.
function replayOrCheckEpoch(ledger, body, fingerprint, authority, residentId) {
  const prior = ledger.allRevisions.get(body.operation_id);
  if (!prior) {
    assertNoteEpoch(body.context_epoch, authority);
    if (!authority.residents.some(row => row.id === residentId)) throw noteError('NOTE_RESIDENT_NOT_FOUND', 404);
    return null;
  }
  if (!prior.isValidV1 || prior.row.request_hash !== fingerprint) {
    throw noteError('NOTE_OPERATION_CONFLICT', 409);
  }
  // The operation identifies its own revision, not later edits made for a replacement.
  const current = body.context_epoch === authority.context_epoch && prior.row.context_epoch === body.context_epoch &&
    authority.residents.some(row => row.id === residentId);
  const item = prior.quarantined || !current ? committedRevisionReplay(prior) : ledger.validItemsById.get(prior.row.note_id);
  return { item, replayed: true };
}

function validateAppendSnapshot({
  fs,
  observationsDir,
  targetDate,
  fileIdentities,
  limits,
  scanRows,
  skippedLinesByDate,
  raw,
  terrariumId,
  residentId,
  body,
  authority,
  fingerprint
}) {
  assertCanonicalFilesUnchanged(fs, observationsDir, targetDate, fileIdentities, limits);

  const { rows: targetDayRows, skippedLines: targetDaySkipped } = parseRowsFromDateBuffer(raw, targetDate);
  const otherDaysRows = scanRows.filter(r => r._fileDate !== targetDate);
  let otherDaysSkipped = 0;
  for (const [d, count] of skippedLinesByDate.entries()) {
    if (d !== targetDate) otherDaysSkipped += count;
  }
  const combinedRows = [...otherDaysRows, ...targetDayRows];
  const combinedLedger = projectLedger(combinedRows, {
    terrariumId,
    skippedLines: otherDaysSkipped + targetDaySkipped
  });

  return { replay: replayOrCheckEpoch(combinedLedger, body, fingerprint, authority, residentId), combinedLedger };
}

function createResidentNotesService(deps) {
  const {
    fs,
    crypto,
    now = () => new Date(),
    loadAuthority,
    assertRepairClearLocked,
    resolveScope,
    authorize,
    restoreBlocked,
    withDemoFence,
    assertWorkspaceGeneration,
    assertDemoQuota,
    installationTimezone,
    lock = withFileMutationLock,
    limits,
    logger
  } = deps;

  const effectiveLimits = scanLimits(limits);
  const observationLogStore = deps.observationLogStore || createObservationLogStore({ fs });
  const checkOccupied = deps.weightDateOccupied || weightDateOccupied;

  function assertLiveScope(req, p, terrarium) {
    const actor = authorize(req, p);
    const live = resolveScope(req, terrarium);
    if (live.notesDir !== p.notesDir) {
      throw noteError('NOTE_SCOPE_CHANGED', 409);
    }
    if (!p.demo && restoreBlocked()) {
      throw noteError('NOTE_RESTORE_BLOCKED', 503);
    }
    if (p.demo && typeof assertWorkspaceGeneration === 'function') {
      assertWorkspaceGeneration(p);
    }
    return { actor, live };
  }

  function assertDateAndOccupancy(date, authority, residentId, nowMs) {
    validateGregorianDate(date);
    const today = weightCivilClock(installationTimezone)(nowMs);
    if (date > today) {
      throw noteError('NOTE_FUTURE_DATE', 400);
    }
    let occupied = false;
    try {
      occupied = checkOccupied(date, authority, residentId, installationTimezone);
    } catch (_) {
      throw noteError('NOTE_INVALID_DATE', 400);
    }
    if (!occupied) {
      throw noteError('NOTE_OUTSIDE_RESIDENCY', 409);
    }
  }

  async function scopedWrite(input, task) {
    const { terrarium, resident_id: residentId } = input.query || {};
    if (typeof terrarium !== 'string' || !TERRARIUM_ID.test(terrarium) ||
        typeof residentId !== 'string' || !WEIGHT_SUBJECT_ID.test(residentId)) {
      throw noteError('NOTE_SCOPE_REQUIRED', 400);
    }
    const p = resolveScope(input.request, terrarium);
    const work = () => lock(`${p.baselineJsonFile}.mutation-lock`, async () => {
      assertLiveScope(input.request, p, terrarium);
      await assertRepairClearLocked(p);
      const { actor } = assertLiveScope(input.request, p, terrarium);
      return task({ p, terrarium, residentId, actor });
    }, { fsImpl: fs, busyError: () => noteError('NOTE_LOCK_BUSY', 409) });
    return p.demo ? withDemoFence(p, work, { isWrite: true }) : work();
  }

  async function create(input) {
    validateCreateBody(input.body);
    return scopedWrite(input, async context => {
      const { p, terrarium, residentId, actor } = context;

      const fingerprint = computeRequestHash(crypto, {
        operation: 'create',
        body: input.body,
        terrarium_id: p.terrariumId,
        resident_id: residentId,
        note_id: null
      });

      const { rows: scanRows, skippedLines: scanSkipped, skippedLinesByDate, fileIdentities } = await scanObservations({
        fs,
        observationsDir: p.observationsDir,
        limits,
        now,
        logger
      });

      assertLiveScope(input.request, p, terrarium);

      const ledger = projectLedger(scanRows, { terrariumId: p.terrariumId, skippedLines: scanSkipped });
      const authority = loadAuthority(p);
      const prior = replayOrCheckEpoch(ledger, input.body, fingerprint, authority, residentId);
      if (prior) return prior;

      assertDateAndOccupancy(input.body.date, authority, residentId, now().getTime());

      const entry = {
        type: 'resident_note',
        version: 1,
        note_id: input.body.operation_id,
        revision_id: input.body.operation_id,
        revises: null,
        terrarium_id: p.terrariumId,
        resident_id: residentId,
        date: input.body.date,
        note: input.body.note,
        source: null,
        context_epoch: authority.context_epoch,
        entered_at: now().toISOString(),
        actor,
        request_hash: fingerprint
      };

      const targetFileName = `${input.body.date}-observations.jsonl`;
      let resultItem;
      await observationLogStore.conditionalAppendObservationEntry(
        p.observationsDir,
        targetFileName,
        (_entries, raw) => {
          assertLiveScope(input.request, p, terrarium);

          const { replay } = validateAppendSnapshot({
            fs,
            observationsDir: p.observationsDir,
            targetDate: input.body.date,
            fileIdentities,
            limits: effectiveLimits,
            scanRows,
            skippedLinesByDate,
            raw,
            terrariumId: p.terrariumId,
            residentId,
            body: input.body,
            authority: loadAuthority(p),
            fingerprint
          });

          if (replay) {
            resultItem = replay;
            return { append: null, result: resultItem };
          }

          const needsSeparator = raw && raw.length > 0 && raw[raw.length - 1] !== 10;
          const serializedEntry = `${JSON.stringify(entry)}\n`;
          const appendBytes = (needsSeparator ? 1 : 0) + Buffer.byteLength(serializedEntry, 'utf8');
          if (typeof assertDemoQuota === 'function') {
            assertDemoQuota(p, appendBytes);
          }

          resultItem = {
            item: {
              note_id: entry.note_id,
              date: entry.date,
              note: entry.note,
              revision_id: entry.revision_id,
              source: null,
              created_at: entry.entered_at,
              updated_at: entry.entered_at,
              actor: entry.actor,
              revisions: [{
                revision_id: entry.revision_id,
                note: entry.note,
                entered_at: entry.entered_at,
                actor: entry.actor
              }]
            },
            replayed: false
          };

          return { append: entry, result: resultItem };
        }
      );

      return resultItem;
    });
  }

  async function revise(input) {
    const noteId = input.recordId || input.noteId;
    validateReviseBody(input.body, noteId);

    return scopedWrite(input, async context => {
      const { p, terrarium, residentId, actor } = context;

      const fingerprint = computeRequestHash(crypto, {
        operation: 'revise',
        body: input.body,
        terrarium_id: p.terrariumId,
        resident_id: residentId,
        note_id: noteId
      });

      const { rows: scanRows, skippedLines: scanSkipped, skippedLinesByDate, fileIdentities } = await scanObservations({
        fs,
        observationsDir: p.observationsDir,
        limits,
        now,
        logger
      });

      assertLiveScope(input.request, p, terrarium);

      const ledger = projectLedger(scanRows, { terrariumId: p.terrariumId, skippedLines: scanSkipped });
      const authority = loadAuthority(p);
      const prior = replayOrCheckEpoch(ledger, input.body, fingerprint, authority, residentId);
      if (prior) return prior;

      const chain = ledger.chainsById.get(noteId);
      if (!chain || chain.quarantined || chain.resident_id !== residentId || chain.root?.terrarium_id !== p.terrariumId) {
        throw noteError('NOTE_REVISION_CONFLICT', 409);
      }
      assertDateAndOccupancy(chain.root.date, authority, residentId, now().getTime());
      if (input.body.note === chain.currentLeaf.note) {
        throw noteError('NOTE_UNCHANGED', 400);
      }
      const maxChars = chain.root.source !== null ? 16000 : 4000;
      validateNoteText(input.body.note, maxChars);

      const targetFileName = `${chain.root.date}-observations.jsonl`;
      let resultItem;
      await observationLogStore.conditionalAppendObservationEntry(
        p.observationsDir,
        targetFileName,
        (_entries, raw) => {
          assertLiveScope(input.request, p, terrarium);

          const { replay, combinedLedger } = validateAppendSnapshot({
            fs,
            observationsDir: p.observationsDir,
            targetDate: chain.root.date,
            fileIdentities,
            limits: effectiveLimits,
            scanRows,
            skippedLinesByDate,
            raw,
            terrariumId: p.terrariumId,
            residentId,
            body: input.body,
            authority: loadAuthority(p),
            fingerprint
          });

          if (replay) {
            resultItem = replay;
            return { append: null, result: resultItem };
          }

          const currentChain = combinedLedger.chainsById.get(noteId);
          if (!currentChain || currentChain.quarantined || currentChain.resident_id !== residentId || currentChain.root?.terrarium_id !== p.terrariumId) {
            throw noteError('NOTE_REVISION_CONFLICT', 409);
          }
          if (input.body.note === currentChain.currentLeaf.note) {
            throw noteError('NOTE_UNCHANGED', 400);
          }

          const currentMaxChars = currentChain.root.source !== null ? 16000 : 4000;
          validateNoteText(input.body.note, currentMaxChars);

          const entry = {
            type: 'resident_note',
            version: 1,
            note_id: noteId,
            revision_id: input.body.operation_id,
            revises: currentChain.currentLeaf.revision_id,
            terrarium_id: p.terrariumId,
            resident_id: residentId,
            date: currentChain.root.date,
            note: input.body.note,
            source: null,
            context_epoch: authority.context_epoch,
            entered_at: now().toISOString(),
            actor,
            request_hash: fingerprint
          };

          const needsSeparator = raw && raw.length > 0 && raw[raw.length - 1] !== 10;
          const serializedEntry = `${JSON.stringify(entry)}\n`;
          const appendBytes = (needsSeparator ? 1 : 0) + Buffer.byteLength(serializedEntry, 'utf8');
          if (typeof assertDemoQuota === 'function') {
            assertDemoQuota(p, appendBytes);
          }

          resultItem = {
            item: {
              note_id: currentChain.note_id,
              date: currentChain.root.date,
              note: entry.note,
              revision_id: entry.revision_id,
              source: currentChain.root.source ?? null,
              created_at: currentChain.root.entered_at,
              updated_at: entry.entered_at,
              actor: entry.actor,
              revisions: [
                ...currentChain.revisions.map(r => ({
                  revision_id: r.revision_id,
                  note: r.note,
                  entered_at: r.entered_at,
                  actor: r.actor
                })),
                {
                  revision_id: entry.revision_id,
                  note: entry.note,
                  entered_at: entry.entered_at,
                  actor: entry.actor
                }
              ]
            },
            replayed: false
          };

          return { append: entry, result: resultItem };
        }
      );

      return resultItem;
    });
  }

  async function link(input) {
    validateLinkBody(input.body);
    return scopedWrite(input, async context => {
      const { p, terrarium, residentId, actor } = context;

      const fingerprint = computeRequestHash(crypto, {
        operation: 'link',
        body: input.body,
        terrarium_id: p.terrariumId,
        resident_id: residentId,
        note_id: null
      });

      const { rows: scanRows, skippedLines: scanSkipped, skippedLinesByDate, fileIdentities } = await scanObservations({
        fs,
        observationsDir: p.observationsDir,
        limits,
        now,
        logger
      });

      assertLiveScope(input.request, p, terrarium);

      const ledger = projectLedger(scanRows, { terrariumId: p.terrariumId, skippedLines: scanSkipped });
      const authority = loadAuthority(p);
      const prior = replayOrCheckEpoch(ledger, input.body, fingerprint, authority, residentId);
      if (prior) return prior;

      assertDateAndOccupancy(input.body.date, authority, residentId, now().getTime());
      checkDuplicateLink(ledger, residentId, input.body.date, input.body.source_timestamp, input.body.source_line_sha256);

      const targetFileName = `${input.body.date}-observations.jsonl`;
      let resultItem;
      await observationLogStore.conditionalAppendObservationEntry(
        p.observationsDir,
        targetFileName,
        (_entries, raw) => {
          assertLiveScope(input.request, p, terrarium);

          const { replay, combinedLedger } = validateAppendSnapshot({
            fs,
            observationsDir: p.observationsDir,
            targetDate: input.body.date,
            fileIdentities,
            limits: effectiveLimits,
            scanRows,
            skippedLinesByDate,
            raw,
            terrariumId: p.terrariumId,
            residentId,
            body: input.body,
            authority: loadAuthority(p),
            fingerprint
          });

          if (replay) {
            resultItem = replay;
            return { append: null, result: resultItem };
          }

          checkDuplicateLink(combinedLedger, residentId, input.body.date, input.body.source_timestamp, input.body.source_line_sha256);

          const match = findCaretakerSourceInRaw(raw, input.body.source_timestamp, input.body.source_line_sha256, crypto);
          if (!match) {
            throw noteError('NOTE_SOURCE_CHANGED', 409);
          }

          const source = {
            type: 'caretaker_note',
            date: input.body.date,
            timestamp: input.body.source_timestamp,
            line_sha256: input.body.source_line_sha256
          };

          const entry = {
            type: 'resident_note',
            version: 1,
            note_id: input.body.operation_id,
            revision_id: input.body.operation_id,
            revises: null,
            terrarium_id: p.terrariumId,
            resident_id: residentId,
            date: input.body.date,
            note: match.note,
            source,
            context_epoch: authority.context_epoch,
            entered_at: now().toISOString(),
            actor,
            request_hash: fingerprint
          };

          const needsSeparator = raw && raw.length > 0 && raw[raw.length - 1] !== 10;
          const serializedEntry = `${JSON.stringify(entry)}\n`;
          const appendBytes = (needsSeparator ? 1 : 0) + Buffer.byteLength(serializedEntry, 'utf8');
          if (typeof assertDemoQuota === 'function') {
            assertDemoQuota(p, appendBytes);
          }

          resultItem = {
            item: {
              note_id: entry.note_id,
              date: entry.date,
              note: entry.note,
              revision_id: entry.revision_id,
              source: entry.source,
              created_at: entry.entered_at,
              updated_at: entry.entered_at,
              actor: entry.actor,
              revisions: [{
                revision_id: entry.revision_id,
                note: entry.note,
                entered_at: entry.entered_at,
                actor: entry.actor
              }]
            },
            replayed: false
          };

          return { append: entry, result: resultItem };
        }
      );

      return resultItem;
    });
  }

  async function list(input) {
    const { terrarium, resident_id: residentId, date } = input.query || {};
    if (typeof terrarium !== 'string' || !TERRARIUM_ID.test(terrarium)) {
      throw noteError('NOTE_SCOPE_REQUIRED', 400);
    }
    if (residentId !== undefined && date !== undefined) {
      throw noteError('NOTE_SCOPE_INVALID', 400);
    }
    if (residentId === undefined && date === undefined) {
      throw noteError('NOTE_SCOPE_REQUIRED', 400);
    }
    if (residentId !== undefined && (typeof residentId !== 'string' || !WEIGHT_SUBJECT_ID.test(residentId))) {
      throw noteError('NOTE_SCOPE_REQUIRED', 400);
    }
    if (date !== undefined) {
      validateGregorianDate(date);
    }

    const p = resolveScope(input.request, terrarium);
    assertLiveScope(input.request, p, terrarium);

    const authority = loadAuthority(p);
    if (residentId !== undefined) {
      const resident = authority.residents.find(r => r.id === residentId);
      if (!resident) throw noteError('NOTE_RESIDENT_NOT_FOUND', 404);
    }

    const work = async () => {
      const { rows, skippedLines, generalNotesByDate } = await scanObservations({
        fs,
        observationsDir: p.observationsDir,
        limits,
        now,
        logger,
        crypto
      });

      assertLiveScope(input.request, p, terrarium);
      const latestAuthority = loadAuthority(p);
      // Never label rows scanned before a replacement with its new epoch.
      assertNoteEpoch(authority.context_epoch, latestAuthority);

      if (residentId !== undefined) {
        const projection = projectResidentView(rows, {
          terrariumId: p.terrariumId,
          residentId,
          skippedLines
        });
        return {
          terrarium_id: p.terrariumId,
          resident_id: residentId,
          context_epoch: latestAuthority.context_epoch,
          installation_timezone: installationTimezone,
          items: projection.items,
          unavailable: projection.unavailable,
          skipped_lines: projection.skipped_lines
        };
      } else {
        const ledger = projectLedger(rows, { terrariumId: p.terrariumId, skippedLines });
        const selectedGeneral = generalNotesByDate?.get(date) ?? null;
        const generalNote = extractGeneralNote(selectedGeneral, ledger.validLinkedRoots, date);
        const projection = projectDateView(rows, {
          terrariumId: p.terrariumId,
          date,
          skippedLines,
          generalNote
        });
        return {
          terrarium_id: p.terrariumId,
          date,
          context_epoch: latestAuthority.context_epoch,
          installation_timezone: installationTimezone,
          general_note: generalNote,
          items: projection.items,
          unavailable: projection.unavailable,
          skipped_lines: projection.skipped_lines
        };
      }
    };

    return p.demo ? withDemoFence(p, work) : work();
  }

  return {
    create,
    revise,
    link,
    list
  };
}

module.exports = {
  createResidentNotesService
};

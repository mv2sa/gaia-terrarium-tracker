'use strict';

const { withFileMutationLock } = require('../fs-mutation-lock');
const { createDurableAtomicWriter } = require('../occupancy-persistence');
const { createResidentCareStorage } = require('../resident-care-storage');
const { createResidentCareScopeFence } = require('../resident-care-scope');
const {
  canonicalLengthMillimetres,
  measuredLengthDate,
  lengthCivilClock,
  lengthDateOccupied,
  validLengthUnit,
  lengthError,
  stableLengthPayload,
  isValidReadSeriesKey,
  validateMeasurementClassification,
  validateResidentLengthPreferences
} = require('../resident-length-values');
const {
  LENGTH_RECORD_ID,
  LENGTH_SUBJECT_ID,
  readLengthEvents,
  projectResidentLengths,
  residentLengthsCsv
} = require('../resident-length-ledger');
const { createResidentWeightSnapshotCache } = require('../resident-weight-snapshot-cache');

function seriesRank(key) {
  if (key === 'svl') return 0;
  if (key === 'total') return 1;
  return 2;
}

function buildSeriesList(items) {
  const groups = new Map();
  for (const item of items) {
    let group = groups.get(item.series_key);
    if (!group) {
      group = {
        series_key: item.series_key,
        measurement_type: item.measurement_type,
        measurement_label: item.measurement_label,
        total: 0,
        dates: []
      };
      groups.set(item.series_key, group);
    }
    group.total++;
    group.dates.push(item.measured_date);
  }
  const list = Array.from(groups.values()).map(g => {
    g.dates.sort();
    return {
      series_key: g.series_key,
      measurement_type: g.measurement_type,
      measurement_label: g.measurement_label,
      total: g.total,
      bounds: { first: g.dates[0], last: g.dates[g.dates.length - 1] }
    };
  });
  list.sort((a, b) => {
    const rankDiff = seriesRank(a.series_key) - seriesRank(b.series_key);
    if (rankDiff !== 0) return rankDiff;
    return a.series_key < b.series_key ? -1 : 1;
  });
  return list;
}

function parsePageOptions(query) {
  const integer = (value, fallback, max) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) {
      throw lengthError('LENGTH_INVALID_PAGE');
    }
    return Number(value);
  };
  const limit = integer(query.limit, 100, 500);
  if (!limit) throw lengthError('LENGTH_INVALID_PAGE');
  if (query.revision !== undefined && (typeof query.revision !== 'string' || !/^[a-f0-9]{64}$/.test(query.revision))) {
    throw lengthError('LENGTH_INVALID_PAGE');
  }

  if (query.series === undefined) {
    if (query.measured_date !== undefined || query.offset !== undefined) {
      throw lengthError('LENGTH_INVALID_PAGE');
    }
    return { limit, offset: 0, hasSeries: false };
  }

  if (!isValidReadSeriesKey(query.series)) {
    throw lengthError('LENGTH_INVALID_PAGE');
  }
  if (query.measured_date !== undefined) {
    measuredLengthDate(query.measured_date);
    if (query.limit !== undefined || query.offset !== undefined) throw lengthError('LENGTH_INVALID_PAGE');
  }
  const offset = integer(query.offset, 0, Number.MAX_SAFE_INTEGER);
  if (offset > 0 && !query.revision) throw lengthError('LENGTH_REVISION_REQUIRED');
  return { limit: query.measured_date === undefined ? limit : 1, offset, hasSeries: true };
}

function validatePreScopeRequestBody(body, correction) {
  const required = ['operation_id', 'context_epoch', 'measurement_type', 'measurement_label', 'source_value', 'source_unit', 'measured_date'];
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      required.some(key => !Object.hasOwn(body, key)) ||
      Object.keys(body).some(key => !required.concat(['note']).includes(key)) ||
      typeof body.operation_id !== 'string' || !LENGTH_RECORD_ID.test(body.operation_id) ||
      (correction !== null && (typeof correction !== 'string' || !LENGTH_RECORD_ID.test(correction)))) {
    throw lengthError('LENGTH_INVALID_REQUEST');
  }
  if (body.note !== undefined && (typeof body.note !== 'string' || Buffer.byteLength(body.note) > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(body.note))) {
    throw lengthError('LENGTH_INVALID_NOTE');
  }
}

function checkLabelConflict(state, classification, correction) {
  if (classification.measurement_type !== 'other') return;
  for (const row of state.items) {
    if (row.record_id === correction) continue;
    if (row.measurement_type === 'other' &&
        row.measurement_label.toLowerCase() === classification.measurement_label.toLowerCase() &&
        row.measurement_label !== classification.measurement_label) {
      throw lengthError('LENGTH_LABEL_CONFLICT', 409);
    }
  }
}

function createResidentLengthsService(deps) {
  const {
    fs, path, crypto, now, loadAuthority, assertRepairClearLocked, resolveScope, authorize,
    restoreBlocked, withDemoFence, installationTimezone, lock = withFileMutationLock,
    parseEvents = readLengthEvents, projectEvents = projectResidentLengths
  } = deps;

  const storage = createResidentCareStorage({
    fs,
    path,
    writePreference: createDurableAtomicWriter({ fs }),
    ledgerFilename: 'resident-lengths.jsonl',
    preferenceFilename: 'resident-length-preferences.json',
    prefix: 'LENGTH'
  });
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const cache = createResidentWeightSnapshotCache({
    nowMs: () => now().getTime(),
    maxBytes: 128 * 1024 * 1024,
    maxNamespaceBytes: 96 * 1024 * 1024
  });
  const scoped = createResidentCareScopeFence({
    fs, lock, resolveScope, authorize, restoreBlocked, assertRepairClearLocked, loadAuthority, withDemoFence,
    prefix: 'LENGTH', subjectIdPattern: LENGTH_SUBJECT_ID
  });

  function preferences(p) {
    const bytes = storage.read(p, 'resident-length-preferences.json');
    if (!bytes.length) return { version: 1, residents: {} };
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); }
    catch (_) { throw lengthError('LENGTH_PREFERENCE_UNAVAILABLE', 503); }
    if (!validateResidentLengthPreferences(value)) throw lengthError('LENGTH_PREFERENCE_UNAVAILABLE', 503);
    return value;
  }

  function snapshot({ p, residentId, authority }, requestedRevision) {
    const bytes = storage.read(p, 'resident-lengths.jsonl');
    const revision = hash(bytes);
    const namespace = JSON.stringify([p.notesDir, p.terrariumId, p.demo === true,
      p.workspaceRoot, p.workspaceGeneration, authority.context_epoch]);
    if (requestedRevision !== undefined && requestedRevision !== revision) {
      cache.invalidate(namespace);
      throw lengthError('LENGTH_HISTORY_CHANGED', 409);
    }
    const { events, skippedLines } = cache.snapshot(namespace, revision, () => parseEvents(bytes));
    const projected = cache.projection(namespace, revision, residentId, () => projectEvents(events, p.terrariumId, residentId));
    return { bytes, events, skippedLines, revision, namespace, ...projected };
  }

  function epoch(body, authority) {
    if (typeof body?.context_epoch !== 'string' || body.context_epoch !== authority.context_epoch) {
      throw lengthError('LENGTH_EPOCH_CONFLICT', 409);
    }
  }

  async function record(input) {
    const correction = input.recordId ?? null;
    validatePreScopeRequestBody(input.body, correction);
    return scoped(input, context => {
      const { p, residentId, authority, actor } = context;
      epoch(input.body, authority);
      const state = snapshot(context);
      const fingerprint = hash(stableLengthPayload({
        body: input.body,
        corrects: correction,
        resident_id: residentId,
        terrarium_id: p.terrariumId
      }));
      const prior = state.events.find(row => row.record_id === input.body.operation_id);
      if (prior) {
        if (prior.request_hash !== fingerprint) throw lengthError('LENGTH_OPERATION_CONFLICT', 409);
        return { record: structuredClone(prior), replayed: true };
      }
      if (correction !== null && !state.items.some(row => row.record_id === correction)) {
        throw lengthError('LENGTH_CORRECTION_CONFLICT', 409);
      }
      const classification = validateMeasurementClassification(input.body.measurement_type, input.body.measurement_label);
      const millimetres = canonicalLengthMillimetres(input.body.source_value, input.body.source_unit);
      const measuredDate = measuredLengthDate(input.body.measured_date);
      const enteredAt = now();
      const today = lengthCivilClock(installationTimezone)(enteredAt.getTime());
      if (measuredDate > today) throw lengthError('LENGTH_FUTURE_DATE');
      if (!lengthDateOccupied(measuredDate, authority, residentId, installationTimezone)) {
        throw lengthError('LENGTH_OUTSIDE_RESIDENCY', 409);
      }
      checkLabelConflict(state, classification, correction);
      if (state.items.some(row =>
        row.series_key === classification.series_key &&
        row.measured_date === measuredDate &&
        row.record_id !== correction
      )) {
        throw lengthError('LENGTH_DATE_CONFLICT', 409);
      }
      const event = {
        version: 1,
        type: 'resident_length',
        record_id: input.body.operation_id,
        corrects: correction,
        terrarium_id: p.terrariumId,
        resident_id: residentId,
        context_epoch: authority.context_epoch,
        measurement_type: classification.measurement_type,
        measurement_label: classification.measurement_label,
        series_key: classification.series_key,
        source_value: input.body.source_value,
        source_unit: input.body.source_unit,
        millimetres,
        measured_date: measuredDate,
        entered_at: enteredAt.toISOString(),
        note: input.body.note ?? '',
        actor,
        request_hash: fingerprint
      };
      cache.invalidate(state.namespace);
      storage.append(p, state.bytes, event);
      return { record: event, replayed: false };
    });
  }

  async function preference(input) {
    const body = input.body;
    if (!body || Object.keys(body).sort().join(',') !== 'context_epoch,unit' || !validLengthUnit(body.unit)) {
      throw lengthError('LENGTH_INVALID_PREFERENCE');
    }
    return scoped(input, ({ p, residentId, authority }) => {
      epoch(body, authority);
      const value = preferences(p);
      const previous = value.residents[residentId];
      value.residents[residentId] = { ...previous, unit: body.unit };
      storage.preference(p, value);
      return { preferred_unit: body.unit, context_epoch: authority.context_epoch };
    });
  }

  async function history(input) {
    const { limit, offset, hasSeries } = parsePageOptions(input.query || {});
    return scoped(input, context => {
      const state = snapshot(context, input.query?.revision);
      const seriesList = buildSeriesList(state.items);
      const pref = preferences(context.p).residents[context.residentId];
      const preferredUnit = pref?.unit ?? 'mm';
      if (!hasSeries) {
        return {
          terrarium_id: context.p.terrariumId,
          resident_id: context.residentId,
          context_epoch: context.authority.context_epoch,
          installation_timezone: installationTimezone,
          preferred_unit: preferredUnit,
          series_key: null,
          items: [],
          records: [],
          total: 0,
          bounds: null,
          limit,
          offset: 0,
          next_offset: null,
          series: seriesList,
          revision: state.revision,
          skipped_lines: state.skippedLines
        };
      }
      const selectedSeries = input.query.series;
      const seriesItems = state.items.filter(row => row.series_key === selectedSeries);
      const total = seriesItems.length;
      const bounds = total > 0 ? { first: seriesItems[0].measured_date, last: seriesItems[total - 1].measured_date } : null;
      const date = input.query.measured_date;
      const items = date === undefined ? seriesItems.slice(offset, offset + limit) : seriesItems.filter(row => row.measured_date === date);
      const roots = new Set(items.map(row => row.root_record_id));
      const records = state.records.filter(row => roots.has(row.root_record_id));
      return {
        terrarium_id: context.p.terrariumId,
        resident_id: context.residentId,
        context_epoch: context.authority.context_epoch,
        installation_timezone: installationTimezone,
        preferred_unit: preferredUnit,
        series_key: selectedSeries,
        items: structuredClone(items),
        records: structuredClone(records),
        total,
        bounds,
        ...(date === undefined ? {} : { measured_date: date }),
        limit,
        offset,
        next_offset: date === undefined && offset + limit < total ? offset + limit : null,
        series: seriesList,
        revision: state.revision,
        skipped_lines: state.skippedLines
      };
    });
  }

  async function exportHistory(input) {
    const format = input.query?.format ?? 'json';
    if (!['json', 'csv'].includes(format)) throw lengthError('LENGTH_INVALID_FORMAT');
    return scoped(input, context => {
      const state = snapshot(context);
      const pref = preferences(context.p).residents[context.residentId];
      const seriesList = buildSeriesList(state.items);
      const document = {
        format: 'gaia-resident-lengths',
        version: 1,
        terrarium_id: context.p.terrariumId,
        resident_id: context.residentId,
        preferred_unit: pref?.unit ?? 'mm',
        revision: state.revision,
        skipped_lines: state.skippedLines,
        series: seriesList,
        items: state.items,
        records: state.records
      };
      return {
        format,
        body: format === 'csv' ? residentLengthsCsv(state.records) : structuredClone(document)
      };
    });
  }

  return { record, preference, history, exportHistory };
}

module.exports = { createResidentLengthsService };

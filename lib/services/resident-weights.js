'use strict';

const { withFileMutationLock } = require('../fs-mutation-lock');
const { createDurableAtomicWriter } = require('../occupancy-persistence');
const { createResidentCareScopeFence } = require('../resident-care-scope');
const { createResidentWeightStorage } = require('../resident-weight-storage');
const { canonicalWeightGrams, measuredWeightDate, weightCivilClock, weightDateOccupied, validWeightUnit, weightError, stableWeightPayload, isValidWeightTarget, validateResidentWeightPreferences } = require('../resident-weight-values');
const { WEIGHT_RECORD_ID, WEIGHT_SUBJECT_ID, readWeightEvents, projectResidentWeights, residentWeightsCsv } = require('../resident-weight-ledger');
const { createResidentWeightSnapshotCache } = require('../resident-weight-snapshot-cache');

function createResidentWeightsService(deps) {
  const { fs, path, crypto, now, loadAuthority, assertRepairClearLocked, resolveScope, authorize,
    restoreBlocked, withDemoFence, installationTimezone, lock = withFileMutationLock,
    parseEvents = readWeightEvents, projectEvents = projectResidentWeights } = deps;
  const storage = createResidentWeightStorage({ fs, path, writePreference: createDurableAtomicWriter({ fs }) });
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const cache = createResidentWeightSnapshotCache({ nowMs: () => now().getTime() });
  const scoped = createResidentCareScopeFence({
    fs, lock, resolveScope, authorize, restoreBlocked, assertRepairClearLocked, loadAuthority, withDemoFence,
    prefix: 'WEIGHT', subjectIdPattern: WEIGHT_SUBJECT_ID
  });

  function preferences(p) {
    const bytes = storage.read(p, 'resident-weight-preferences.json');
    if (!bytes.length) return { version: 1, residents: {} };
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); } catch (_) { throw weightError('WEIGHT_PREFERENCE_UNAVAILABLE', 503); }
    if (!validateResidentWeightPreferences(value)) throw weightError('WEIGHT_PREFERENCE_UNAVAILABLE', 503);
    return value;
  }
  function snapshot({ p, residentId, authority }, requestedRevision) {
    const bytes = storage.read(p, 'resident-weights.jsonl');
    const revision = hash(bytes);
    const namespace = JSON.stringify([p.notesDir, p.terrariumId, p.demo === true,
      p.workspaceRoot, p.workspaceGeneration, authority.context_epoch]);
    if (requestedRevision !== undefined && requestedRevision !== revision) {
      cache.invalidate(namespace); throw weightError('WEIGHT_HISTORY_CHANGED', 409);
    }
    const { events, skippedLines } = cache.snapshot(namespace, revision, () => parseEvents(bytes));
    const projected = cache.projection(namespace, revision, residentId, () => projectEvents(events, p.terrariumId, residentId));
    return { bytes, events, skippedLines, revision, namespace, ...projected };
  }
  function epoch(body, authority) {
    if (typeof body?.context_epoch !== 'string' || body.context_epoch !== authority.context_epoch) throw weightError('WEIGHT_EPOCH_CONFLICT', 409);
  }
  function requestBody(body, correction) {
    const required = ['operation_id', 'context_epoch', 'source_value', 'source_unit', 'measured_date'];
    if (!body || typeof body !== 'object' || Array.isArray(body) || required.some(key => !Object.hasOwn(body, key)) ||
        Object.keys(body).some(key => !required.concat(['note']).includes(key)) || typeof body.operation_id !== 'string' || !WEIGHT_RECORD_ID.test(body.operation_id) ||
        (correction !== null && (typeof correction !== 'string' || !WEIGHT_RECORD_ID.test(correction)))) throw weightError('WEIGHT_INVALID_REQUEST');
    if (body.note !== undefined && (typeof body.note !== 'string' || Buffer.byteLength(body.note) > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(body.note))) throw weightError('WEIGHT_INVALID_NOTE');
  }
  function measurement(body, authority, residentId) {
    const grams = canonicalWeightGrams(body.source_value, body.source_unit);
    const measuredDate = measuredWeightDate(body.measured_date), enteredAt = now();
    const today = weightCivilClock(installationTimezone)(enteredAt.getTime());
    if (measuredDate > today) throw weightError('WEIGHT_FUTURE_DATE');
    if (!weightDateOccupied(measuredDate, authority, residentId, installationTimezone)) throw weightError('WEIGHT_OUTSIDE_RESIDENCY', 409);
    return { grams, measured_date: measuredDate, entered_at: enteredAt.toISOString() };
  }
  async function record(input) {
    const correction = input.recordId ?? null;
    requestBody(input.body, correction);
    return scoped(input, context => {
      const { p, residentId, authority, actor } = context;
      epoch(input.body, authority);
      const state = snapshot(context);
      const fingerprint = hash(stableWeightPayload({ body: input.body, corrects: correction, resident_id: residentId, terrarium_id: p.terrariumId }));
      const prior = state.events.find(row => row.record_id === input.body.operation_id);
      if (prior) {
        if (prior.request_hash !== fingerprint) throw weightError('WEIGHT_OPERATION_CONFLICT', 409);
        return { record: structuredClone(prior), replayed: true };
      }
      if (correction !== null && !state.items.some(row => row.record_id === correction)) throw weightError('WEIGHT_CORRECTION_CONFLICT', 409);
      const measured = measurement(input.body, authority, residentId);
      if (state.items.some(row => row.measured_date === measured.measured_date && row.record_id !== correction)) throw weightError('WEIGHT_DATE_CONFLICT', 409);
      const event = { version: 2, type: 'resident_weight', record_id: input.body.operation_id, corrects: correction,
        terrarium_id: p.terrariumId, resident_id: residentId, context_epoch: authority.context_epoch,
        source_value: input.body.source_value, source_unit: input.body.source_unit,
        ...measured, note: input.body.note ?? '', actor, request_hash: fingerprint };
      cache.invalidate(state.namespace);
      storage.append(p, state.bytes, event);
      return { record: event, replayed: false };
    });
  }
  async function preference(input) {
    const body = input.body;
    if (!body || Object.keys(body).sort().join(',') !== 'context_epoch,unit' || !validWeightUnit(body.unit)) throw weightError('WEIGHT_INVALID_PREFERENCE');
    return scoped(input, ({ p, residentId, authority }) => {
      epoch(body, authority);
      const value = preferences(p);
      const previous = value.residents[residentId];
      value.residents[residentId] = { ...previous, unit: body.unit };
      storage.preference(p, value);
      return { preferred_unit: body.unit, context_epoch: authority.context_epoch };
    });
  }
  async function target(input) {
    const body = input.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).sort().join(',') !== 'context_epoch,target' ||
        typeof body.context_epoch !== 'string' ||
        (body.target !== null && !isValidWeightTarget(body.target))) {
      throw weightError('WEIGHT_INVALID_TARGET');
    }
    return scoped(input, ({ p, resident, residentId, authority }) => {
      epoch(body, authority);
      if (resident.active === false) throw weightError('WEIGHT_TARGET_ARCHIVED', 409);
      const value = preferences(p);
      const previous = value.residents[residentId] || {};
      const nextRow = { ...previous, unit: previous.unit ?? 'g' };
      if (body.target !== null) {
        nextRow.target = { lower: body.target.lower, upper: body.target.upper, unit: body.target.unit };
      } else {
        delete nextRow.target;
      }
      value.residents[residentId] = nextRow;
      storage.preference(p, value);
      return {
        target: nextRow.target ?? null,
        preferred_unit: nextRow.unit,
        context_epoch: authority.context_epoch
      };
    });
  }
  function pageOptions(query) {
    if (query.measured_date !== undefined) {
      measuredWeightDate(query.measured_date);
      if (query.limit !== undefined || query.offset !== undefined) throw weightError('WEIGHT_INVALID_PAGE');
    }
    const integer = (value, fallback, max) => {
      if (value === undefined) return fallback;
      if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max) throw weightError('WEIGHT_INVALID_PAGE');
      return Number(value);
    };
    const limit = integer(query.limit, 100, 500), offset = integer(query.offset, 0, Number.MAX_SAFE_INTEGER);
    if (!limit) throw weightError('WEIGHT_INVALID_PAGE');
    if (query.revision !== undefined && (typeof query.revision !== 'string' || !/^[a-f0-9]{64}$/.test(query.revision))) throw weightError('WEIGHT_INVALID_PAGE');
    if (offset && !query.revision) throw weightError('WEIGHT_REVISION_REQUIRED');
    return { limit: query.measured_date === undefined ? limit : 1, offset };
  }
  async function history(input) {
    const { limit, offset } = pageOptions(input.query);
    return scoped(input, context => {
      const state = snapshot(context, input.query.revision);
      const date = input.query.measured_date;
      const items = date === undefined ? state.items.slice(offset, offset + limit) : state.items.filter(row => row.measured_date === date);
      const roots = new Set(items.map(row => row.root_record_id));
      const pref = preferences(context.p).residents[context.residentId];
      return { terrarium_id: context.p.terrariumId, resident_id: context.residentId, context_epoch: context.authority.context_epoch,
        installation_timezone: installationTimezone, preferred_unit: pref?.unit ?? 'g',
        target: pref?.target ? { ...pref.target } : null,
        items: structuredClone(items), records: structuredClone(state.records.filter(row => roots.has(row.root_record_id))), total: state.items.length,
        bounds: state.items.length ? { first: state.items[0].measured_date, last: state.items[state.items.length - 1].measured_date } : null,
        ...(date === undefined ? {} : { measured_date: date }),
        limit, offset, next_offset: date === undefined && offset + limit < state.items.length ? offset + limit : null,
        revision: state.revision, skipped_lines: state.skippedLines };
    });
  }
  async function exportHistory(input) {
    const format = input.query.format ?? 'json';
    if (!['json', 'csv'].includes(format)) throw weightError('WEIGHT_INVALID_FORMAT');
    return scoped(input, context => {
      const state = snapshot(context);
      const document = { format: 'gaia-resident-weights', version: 2, terrarium_id: context.p.terrariumId,
        resident_id: context.residentId, preferred_unit: preferences(context.p).residents[context.residentId]?.unit ?? 'g',
        revision: state.revision, skipped_lines: state.skippedLines, items: state.items, records: state.records };
      return { format, body: format === 'csv' ? residentWeightsCsv(state.records) : structuredClone(document) };
    });
  }
  return { record, preference, target, history, exportHistory };
}
module.exports = { createResidentWeightsService };

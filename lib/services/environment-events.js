'use strict';

const { buildEnvironmentEventsResponse, buildEnvironmentOccurrencesForWindow } = require('../environment-events');
const { parseDate, normalizeRange } = require('../trend-window');

// Retained schedule-only slice from the former trends service. Occurrence/DST
// calculations remain in the canonical environment-events implementation.
function createEnvironmentEventsService({ fs, getLocalDateStr, trendWindowResolver, hardwareCardsEnabled }) {
  function error(code, message, status = 400) {
    return Object.assign(new Error(message), { code, status });
  }
  function isHardwareCardsEnabled(tPaths) {
    if (tPaths?.demo === true || typeof hardwareCardsEnabled !== 'function') return false;
    try { return hardwareCardsEnabled() === true; } catch (_) { return false; }
  }

  function readBaseline(tPaths) {
    if (!tPaths || !tPaths.terrariumId || typeof tPaths.baselineJsonFile !== 'string' || !tPaths.baselineJsonFile) {
      throw error('ENVIRONMENT_SCOPE_REQUIRED', 'A resolved terrarium scope is required.');
    }
    let baseline;
    try {
      baseline = JSON.parse(fs.readFileSync(tPaths.baselineJsonFile, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw error('ENVIRONMENT_BASELINE_UNAVAILABLE', 'The scoped schedule baseline is unavailable.', 503);
    }
    if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
      throw error('ENVIRONMENT_BASELINE_UNAVAILABLE', 'The scoped schedule baseline is unavailable.', 503);
    }
    return baseline;
  }

  function resolveQueryWindow(query) {
    if (!trendWindowResolver || typeof trendWindowResolver.resolve !== 'function') {
      throw error('TREND_WINDOW_UNAVAILABLE', 'Trend window authority is unavailable.', 503);
    }
    for (const field of ['date', 'start', 'end']) {
      if (query[field] && !parseDate(query[field])) {
        throw error('TREND_WINDOW_RANGE_INVALID', `Invalid trend ${field} date.`);
      }
    }
    const raw = query.as_of || query.asOf;
    if (!raw) throw error('INVALID_AS_OF', 'Missing required as_of timestamp.');
    const parsed = typeof raw === 'number' ? raw : Date.parse(raw);
    if (!Number.isFinite(parsed)) throw error('INVALID_AS_OF', 'Invalid as_of timestamp.');
    try {
      return trendWindowResolver.resolve({
        range: normalizeRange(query.range), date: query.date, start: query.start, end: query.end,
        comparison: query.comparison, asOf: new Date(parsed).toISOString()
      });
    } catch (_err) {
      throw error('TREND_WINDOW_RANGE_INVALID', 'Invalid trend window range.');
    }
  }

  function serializeWindow(window) {
    const fields = ['id','mode','range','range_days','is_rolling','start_at','end_at','anchor_at','timezone',
      'duration_ms','selected_date','civil_start_date','civil_end_date','intersecting_dates'];
    const result = Object.fromEntries(fields.map(field => [field, window[field]]));
    if (window.comparison) result.comparison = serializeWindow(window.comparison);
    if (window.key) {
      Object.assign(result, { key: window.key, label: window.label, offset: window.offset,
        unit: window.unit, amount: window.amount });
    }
    return result;
  }

  function compileEnvironmentWindow({ query, tPaths }) {
    const window = resolveQueryWindow(query);
    const baseline = readBaseline(tPaths);
    const useHardware = isHardwareCardsEnabled(tPaths);
    const payload = buildEnvironmentOccurrencesForWindow(baseline, window, {
      terrarium: tPaths.terrariumId, hardwareCardsEnabled: useHardware
    });
    payload.window = serializeWindow(window);
    if (window.comparison) {
      payload.comparison = buildEnvironmentOccurrencesForWindow(baseline, window.comparison, {
        terrarium: tPaths.terrariumId, hardwareCardsEnabled: useHardware
      });
      payload.comparison.window = serializeWindow(window.comparison);
    }
    return payload;
  }

  function environmentEvents({ query, tPaths }) {
    if (query.format === 'v2') return compileEnvironmentWindow({ query, tPaths });
    const date = Object.prototype.hasOwnProperty.call(query, 'date') ? query.date : getLocalDateStr();
    if (!parseDate(date)) throw error('ENVIRONMENT_DATE_INVALID', 'Invalid event date');
    return buildEnvironmentEventsResponse(readBaseline(tPaths), {
      range: query.range, date, terrarium: tPaths.terrariumId, hardwareCardsEnabled: isHardwareCardsEnabled(tPaths)
    });
  }

  return { environmentEvents };
}

module.exports = { createEnvironmentEventsService };

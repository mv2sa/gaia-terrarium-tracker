'use strict';

// Presentation formatting helpers matching frontend display semantics.
// Canonical raw evidence is never modified or mutated here.

function reportNumber(value, { signed = false, thresholds = [], digits = 1 } = {}) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'Not recorded';
  const num = Number(value);
  if (num !== 0 && Math.abs(num) < 0.1) return `${num < 0 ? '-' : signed ? '+' : ''}<0.1`;
  const rounded = Number(num.toFixed(digits));
  // Only explicit evidence thresholds preserve a side; ordinary rounded values are not bounds.
  if (thresholds.includes(rounded) && rounded !== num) return `${num < rounded ? '<' : '>'}${rounded}`;
  return `${signed && num > 0 ? '+' : ''}${rounded}`;
}

function reportDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms)) || Number(ms) < 0) return 'Not recorded';
  const val = Number(ms);
  if (val === 0) return '0 min';
  if (val < 60000) return '<1 min';
  const minutes = Math.floor(val / 60000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${minutes} min`;
}

function convertTempC(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const c = Number(value);
  return unit === 'f' ? (c * 9 / 5) + 32 : c;
}

function convertDeltaC(value, unit) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const c = Number(value);
  return unit === 'f' ? c * 9 / 5 : c;
}

function formatTemperature(value, unit = 'c', { delta = false, rate = false, signed = false, thresholds = [] } = {}) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'Not recorded';
  const converted = delta ? convertDeltaC(value, unit) : convertTempC(value, unit);
  const suffix = unit === 'f' ? '°F' : '°C';
  return `${reportNumber(converted, { signed, thresholds })} ${suffix}${rate ? '/h' : ''}`;
}

function formatHumidity(value, { delta = false, rate = false, signed = false, thresholds = [0, 80, 100] } = {}) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return 'Not recorded';
  const num = Number(value);
  if (delta) return `${reportNumber(num, { signed })} percentage points${rate ? '/h' : ''}`;
  return `${reportNumber(num, { thresholds })}% RH`;
}

const COUNT_FIELD_PATTERN = /(?:^|_)(?:count|dates|units|samples)(?:$|_)|^n$/i;
const DELTA_FIELD_PATTERN = /(?:^|_)(?:delta|change|changes|spread|gradient|offset)(?:$|_)/i;

function formatValueDisplay(valueOrOpts, maybeOpts) {
  let value;
  let state = 'recorded';
  let field = '';
  let category = '';
  let temperatureUnit = 'c';

  if (valueOrOpts !== null && typeof valueOrOpts === 'object' && ('value' in valueOrOpts || 'state' in valueOrOpts)) {
    value = valueOrOpts.value;
    state = valueOrOpts.state || 'recorded';
    field = String(valueOrOpts.field || '');
    category = String(valueOrOpts.category || '');
    temperatureUnit = valueOrOpts.temperatureUnit || 'c';
  } else {
    value = valueOrOpts;
    const opts = maybeOpts || {};
    state = opts.state || 'recorded';
    field = String(opts.field || '');
    category = String(opts.category || '');
    temperatureUnit = opts.temperatureUnit || 'c';
  }

  if (state === 'unset') return '(unset)';
  if (state === 'unavailable') return '[unavailable]';
  if (state === 'withheld') return '[withheld]';

  if (value === null || value === undefined) return 'None';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';

  const segments = String(field || '').split('.').map(s => s.replace(/\[\d+\]/g, ''));
  const lastSegment = segments[segments.length - 1] || '';
  const lastLower = lastSegment.toLowerCase();

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'Not recorded';

    // 1. COUNT check first (e.g. temperature_sensor_count is a count, not temperature)
    if (COUNT_FIELD_PATTERN.test(lastLower)) {
      return String(Math.round(value));
    }

    // 2. DURATION checks by schema unit
    if (lastLower.endsWith('_minutes') || lastLower === 'duration_minutes') {
      return reportDuration(value * 60000);
    }
    if (lastLower.endsWith('_seconds') || lastLower === 'duration_seconds') {
      return reportDuration(value * 1000);
    }
    if (lastLower.endsWith('_ms') || lastLower === 'cadence_ms' || lastLower === 'duration_ms') {
      return reportDuration(value);
    }

    // 3. PHYSICAL TEMPERATURE check (must end in explicit _c)
    if (lastLower.endsWith('_c')) {
      const isDelta = DELTA_FIELD_PATTERN.test(lastLower);
      return formatTemperature(value, temperatureUnit, { delta: isDelta, signed: isDelta, thresholds: [] });
    }

    // 4. PHYSICAL HUMIDITY / PERCENT check
    if (lastLower.endsWith('_pct') || lastLower === 'pct') {
      const isHumidity = lastLower.includes('humidity') || lastLower === 'min_pct' || lastLower === 'max_pct';
      const isDelta = DELTA_FIELD_PATTERN.test(lastLower);
      if (isHumidity) {
        if (isDelta) {
          return formatHumidity(value, { delta: true, signed: true });
        }
        return `${reportNumber(value, { thresholds: [] })}% RH`;
      }
      return `${reportNumber(value, { thresholds: [] })}%`;
    }

    // 5. Bare unknowns retain neutral numbers without invented units
    return reportNumber(value);
  }

  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    const items = value.map((item, idx) => formatValueDisplay({
      value: item,
      state: 'recorded',
      field: `${field}[${idx}]`,
      category,
      temperatureUnit
    }));
    return `[${items.join(', ')}]`;
  }

  if (typeof value === 'object') {
    const entries = Object.entries(value);
    if (!entries.length) return '{}';
    const formattedEntries = entries.map(([key, item]) => {
      const itemField = field ? `${field}.${key}` : key;
      const formattedItem = formatValueDisplay({
        value: item,
        state: 'recorded',
        field: itemField,
        category,
        temperatureUnit
      });
      return `${key}: ${formattedItem}`;
    });
    return formattedEntries.join(', ');
  }

  return String(value);
}

function resolveEventValue(event, side, options = {}) {
  const temperatureUnit = options.temperatureUnit || 'c';
  const stateKey = `${side}_value_state`;
  const availKey = `${side}_value_available`;
  const valKey = `${side}_value`;

  if (!event || typeof event !== 'object') {
    return { value: null, available: false, state: 'unavailable', display: '[unavailable]' };
  }

  const hasVal = Object.hasOwn(event, valKey);
  const state = event[stateKey];
  const available = event[availKey];
  const rawVal = event[valKey];

  // Explicit withheld state or missing/withheld raw value
  if (state === 'withheld') {
    return { value: null, available: false, state: 'withheld', display: '[withheld]' };
  }

  // Explicit unset state (e.g. newly added or removed)
  if (state === 'unset') {
    return { value: null, available: true, state: 'unset', display: '(unset)' };
  }

  // Explicit unavailable state or contradictory/unavailable flag
  if (state === 'unavailable' || available === false || !hasVal || rawVal === undefined) {
    return { value: null, available: false, state: 'unavailable', display: '[unavailable]' };
  }

  // Recorded state with explicit null
  if (rawVal === null) {
    return { value: null, available: true, state: 'recorded', display: 'None' };
  }

  // Valid recorded value
  const display = formatValueDisplay({
    value: rawVal,
    state: 'recorded',
    field: event.field || '',
    category: event.category || '',
    temperatureUnit
  });

  return { value: rawVal, available: true, state: 'recorded', display };
}

function attachDisplayMetadata(events, options = {}) {
  if (!Array.isArray(events)) return events;
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const oldResolved = resolveEventValue(event, 'old', options);
    event.old_value = oldResolved.value;
    event.old_value_available = oldResolved.available;
    event.old_value_state = oldResolved.state;
    event.old_display = oldResolved.display;

    const newResolved = resolveEventValue(event, 'new', options);
    event.new_value = newResolved.value;
    event.new_value_available = newResolved.available;
    event.new_value_state = newResolved.state;
    event.new_display = newResolved.display;
  }
  return events;
}

module.exports = {
  reportNumber,
  reportDuration,
  convertTempC,
  convertDeltaC,
  formatTemperature,
  formatHumidity,
  formatValueDisplay,
  resolveEventValue,
  attachDisplayMetadata
};

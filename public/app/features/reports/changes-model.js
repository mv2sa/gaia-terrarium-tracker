const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const CHANGE_STATES = Object.freeze({ available: 'Available', partial: 'Partial evidence', unavailable: 'Unavailable',
  not_measured: 'Not measured', not_included: 'Not included', empty: 'No retained changes recorded in this range' });
const finite = value => typeof value === 'number' && Number.isFinite(value);
const VALUE_STATES = ['recorded', 'unset', 'unavailable', 'withheld'];

function validEvent(event) {
  if (!object(event) || !Number.isFinite(Date.parse(event.timestamp))
    || !['category', 'field', 'action'].every(field => typeof event[field] === 'string')) return false;
  return ['old', 'new'].every(side => {
    const state = `${side}_value_state`;
    const display = `${side}_display`;
    return (!Object.hasOwn(event, state) || VALUE_STATES.includes(event[state]))
      && (!Object.hasOwn(event, display) || typeof event[display] === 'string');
  });
}

function validEndpoint(value) {
  return object(value) && /^\d{4}-\d{2}-\d{2}$/.test(value.date) && finite(value.value)
    && Number.isInteger(value.n) && value.n >= 0 && finite(value.supported_ms) && value.supported_ms > 0
    && finite(value.duration_ms) && value.duration_ms > 0 && finite(value.coverage_pct);
}

function validComparison(row) {
  if (!object(row) || typeof row.series_id !== 'string' || typeof row.name !== 'string'
    || !['available', 'unavailable'].includes(row.status)
    || !['temp_c', 'humidity_pct'].includes(row.metric)
    || typeof row.continuity !== 'string'
    || !Number.isInteger(row.expected_complete_dates) || row.expected_complete_dates < 0
    || !Number.isInteger(row.comparable_complete_dates) || row.comparable_complete_dates < 0
    || !(row.reason === null || typeof row.reason === 'string')) return false;
  const temperature = row.metric === 'temp_c';
  if (row.unit !== (temperature ? 'C' : '%RH') || row.delta_unit !== (temperature ? 'C' : 'percentage_points')) return false;
  return row.status === 'available'
    ? row.continuity === 'continuous' && finite(row.delta) && validEndpoint(row.from) && validEndpoint(row.to)
    : row.delta === null;
}

// Older responses may omit changes. A malformed present DTO rejects the entire report,
// not just the enhancement, to keep its structured evidence and exact Markdown consistent.
export function validChanges(changes) {
  if (!object(changes)) return false;
  return ['climate', 'reference', 'configuration'].every(key => {
    const container = changes[key];
    if (!object(container) || !Object.hasOwn(CHANGE_STATES, container.status)
      || !(container.reason === null || typeof container.reason === 'string')) return false;
    if (key === 'configuration') return Array.isArray(container.events) && object(container.provenance)
      && ['retained_count', 'invalid_timestamp_count', 'excluded_count'].every(count =>
        !Object.hasOwn(container.provenance, count)
        || (Number.isInteger(container.provenance[count]) && container.provenance[count] >= 0))
      && container.events.every(validEvent);
    return Array.isArray(container.comparisons) && container.comparisons.every(validComparison);
  });
}

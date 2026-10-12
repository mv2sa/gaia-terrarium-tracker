'use strict';

const { periodBoundaryMs } = require('./occupancy-authority');

function measurementError(prefix, code, status = 400) {
  const fullCode = code.startsWith(`${prefix}_`) ? code : `${prefix}_${code}`;
  return Object.assign(new Error(fullCode), { code: fullCode, status });
}

function canonicalMeasurementScaled(value, unit, factors, prefix = 'MEASUREMENT') {
  if (typeof unit !== 'string' || !Object.hasOwn(factors, unit) ||
      typeof value !== 'string' || !/^\d{1,12}(?:\.\d{1,6})?$/.test(value)) {
    throw measurementError(prefix, 'INVALID_VALUE');
  }
  const [integral, fraction = ''] = value.split('.');
  const coefficient = BigInt(integral + fraction);
  if (coefficient === 0n) throw measurementError(prefix, 'INVALID_VALUE');
  const [factor, places] = factors[unit];
  const scale = fraction.length + places;
  const digits = (coefficient * BigInt(factor)).toString().padStart(scale + 1, '0');
  if (!scale) return digits;
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/0+$/, '').replace(/\.$/, '');
}

function measuredCivilDate(value, prefix = 'MEASUREMENT') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) {
    throw measurementError(prefix, 'INVALID_DATE');
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw measurementError(prefix, 'INVALID_DATE');
  }
  return value;
}

function measurementCivilClock(timezone, prefix = 'MEASUREMENT') {
  let formatter;
  try {
    if (typeof timezone !== 'string' || !timezone.trim()) throw new Error('missing zone');
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      calendar: 'gregory',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
  } catch (_) {
    throw measurementError(prefix, 'CLOCK_UNAVAILABLE', 503);
  }
  return instant => {
    if (!Number.isFinite(new Date(instant).getTime())) throw measurementError(prefix, 'CLOCK_UNAVAILABLE', 503);
    const parts = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(part => [part.type, part.value]));
    return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
  };
}

function measurementDateOccupied(date, authority, residentId, timezone, prefix = 'MEASUREMENT') {
  const civil = measurementCivilClock(timezone, prefix);
  const utc = Date.parse(`${date}T00:00:00Z`);
  const day = 86400000;
  const boundary = after => {
    let low = utc - 2 * day, high = utc + 2 * day;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (after ? civil(middle) <= date : civil(middle) < date) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const first = boundary(false), last = boundary(true);
  if (first === last) throw measurementError(prefix, 'INVALID_DATE');
  return authority.periods.some(period => {
    if (period.resident_id !== residentId) return false;
    const start = periodBoundaryMs(period, 'start', authority.installation_timezone);
    const end = periodBoundaryMs(period, 'end', authority.installation_timezone);
    return (start === null || (typeof start === 'number' && start < last)) &&
      (end === null || (typeof end === 'number' && end > first));
  });
}

function stableMeasurementPayload(value) {
  if (Array.isArray(value)) return `[${value.map(stableMeasurementPayload).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableMeasurementPayload(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

module.exports = {
  measurementError,
  canonicalMeasurementScaled,
  measuredCivilDate,
  measurementCivilClock,
  measurementDateOccupied,
  stableMeasurementPayload
};

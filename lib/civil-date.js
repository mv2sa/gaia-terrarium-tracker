'use strict';

// Use UTC to count calendar days without daylight-saving offsets. Date.parse
// can carry an invalid day into the next month, so check the round trip too.
function civilDayNumber(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return NaN;
  const stamp = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value ? stamp / 86400000 : NaN;
}

const isValidCivilDate = value => Number.isFinite(civilDayNumber(value));

module.exports = { civilDayNumber, isValidCivilDate };

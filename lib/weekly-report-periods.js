'use strict';

const { civilDate, civilDateAdd, civilMonthAdd, parseDate, partsAt } = require('./trend-window');

function latestDueSaturday(instant, timezone) {
  const today = civilDate(instant, timezone);
  const weekday = new Date(today).getUTCDay();
  const daysSinceSaturday = (weekday + 1) % 7;
  const beforeRun = daysSinceSaturday === 0 && Number(partsAt(instant, timezone).hour) % 24 < 5;
  return civilDateAdd(today, beforeRun ? -7 : -daysSinceSaturday);
}

function weeklyPeriods(saturday) {
  if (!parseDate(saturday) || new Date(saturday).getUTCDay() !== 6) throw new RangeError('Invalid weekly report date.');
  const friday = civilDateAdd(saturday, -1);
  const endings = [
    ['current', friday],
    ['previous_week', civilDateAdd(friday, -7)],
    ['previous_month', civilMonthAdd(friday, -1)],
    ['previous_3_months', civilMonthAdd(friday, -3)]
  ];
  return endings.map(([key, endDate]) => ({ key, startDate: civilDateAdd(endDate, -6), endDate }));
}

function weeklyRevision(id) {
  const match = typeof id === 'string' && /^weekly-(enclosure|reference)-(\d{4}-\d\d-\d\d)-(\d{13})$/.exec(id);
  if (!match || !parseDate(match[2]) || new Date(match[2]).getUTCDay() !== 6) {
    throw Object.assign(new Error('Invalid weekly report revision.'), { code: 'REPORT_WEEKLY_INVALID' });
  }
  const saturday = match[2];
  return { id, kind: match[1], saturday, startDate: civilDateAdd(saturday, -7), endDate: civilDateAdd(saturday, -1),
    saved_at: new Date(Number(match[3])).toISOString() };
}

module.exports = { latestDueSaturday, weeklyPeriods, weeklyRevision };

'use strict';

const { civilDate, civilDateAdd, civilDateStartInstant, resolveInstallationTimezone } = require('./trend-window');

const DATA_REPORT_TIMEFRAMES = Object.freeze([3, 7, 14, 30, 90, 365]);
const DATA_REPORT_DEFAULT_TIMEFRAME = 30;
const DATA_REPORT_MAX_DAYS = 366;

function validateDataReportTimeframe(value) {
  const n = Number(value);
  return DATA_REPORT_TIMEFRAMES.includes(n) ? n : DATA_REPORT_DEFAULT_TIMEFRAME;
}

function resolveInstallationTimezoneSafe(sensorsService) {
  try {
    const tz = sensorsService?.trendWindowResolver?.getTimezone?.();
    if (tz && typeof tz === 'string' && tz.trim()) {
      return resolveInstallationTimezone(tz.trim());
    }
  } catch (_) {}
  return 'Etc/UTC';
}

function resolveDataReportInstant(dateFactory) {
  if (typeof dateFactory === 'function') {
    const now = dateFactory();
    const ms = typeof now === 'number'
      ? now
      : (now instanceof Date ? now.getTime() : Date.parse(now));
    if (Number.isFinite(ms)) return ms;
  }
  return Date.now();
}

function resolveDataReportPeriod(options = {}) {
  const {
    timeframe,
    startDate: customStart = options.start || options.from,
    endDate: customEnd = options.end || options.to,
    timezone,
    dateFactory,
    sensorsService
  } = options;

  const resolvedTimezone = timezone
    ? resolveInstallationTimezone(timezone)
    : resolveInstallationTimezoneSafe(sensorsService);
  const instantMs = resolveDataReportInstant(dateFactory);
  const instantIso = new Date(instantMs).toISOString();
  const instantDate = civilDate(instantMs, resolvedTimezone);
  const generatedOn = new Date(instantMs).toLocaleString('en-US', { timeZone: resolvedTimezone });

  let startDate;
  let endDate;
  let startMs;
  let endMs;
  let finalDatePartial = false;
  let calculatedTimeframe;

  const datePattern = /^\d{4}-\d{2}-\d{2}$/;
  const hasCustomStart = typeof customStart === 'string' && datePattern.test(customStart.trim());
  const hasCustomEnd = typeof customEnd === 'string' && datePattern.test(customEnd.trim());

  if (hasCustomStart || hasCustomEnd) {
    if (!hasCustomStart || !hasCustomEnd) {
      throw Object.assign(new Error('Both start and end dates must be provided for a custom date range.'), { code: 'DATA_REPORT_RANGE_INVALID' });
    }
    const s = customStart.trim();
    const e = customEnd.trim();
    const sMs = Date.parse(`${s}T00:00:00Z`);
    const eMs = Date.parse(`${e}T00:00:00Z`);
    if (!Number.isFinite(sMs) || !Number.isFinite(eMs) || s > e) {
      throw Object.assign(new Error('Start date must be on or before end date.'), { code: 'DATA_REPORT_RANGE_INVALID' });
    }
    if (e > instantDate) {
      throw Object.assign(new Error('End date cannot be in the future.'), { code: 'DATA_REPORT_RANGE_INVALID' });
    }
    const daySpan = Math.round((eMs - sMs) / 86400000) + 1;
    if (daySpan > DATA_REPORT_MAX_DAYS) {
      throw Object.assign(new Error(`Custom date range cannot exceed ${DATA_REPORT_MAX_DAYS} days.`), { code: 'DATA_REPORT_RANGE_INVALID' });
    }
    startDate = s;
    endDate = e;
    calculatedTimeframe = daySpan;
    startMs = civilDateStartInstant(startDate, resolvedTimezone);

    if (endDate === instantDate) {
      finalDatePartial = instantMs !== civilDateStartInstant(instantDate, resolvedTimezone);
      endMs = instantMs;
    } else {
      finalDatePartial = false;
      endMs = civilDateStartInstant(civilDateAdd(endDate, 1), resolvedTimezone);
    }
  } else {
    calculatedTimeframe = validateDataReportTimeframe(timeframe);
    finalDatePartial = instantMs !== civilDateStartInstant(instantDate, resolvedTimezone);
    endDate = finalDatePartial ? instantDate : civilDate(instantMs - 1, resolvedTimezone);
    startDate = civilDateAdd(endDate, -(calculatedTimeframe - 1));
    startMs = civilDateStartInstant(startDate, resolvedTimezone);
    endMs = instantMs;
  }

  return {
    timeframe: calculatedTimeframe,
    timezone: resolvedTimezone,
    instantMs,
    instantIso,
    startMs,
    endMs,
    startDate,
    endDate,
    finalDatePartial,
    generatedOn
  };
}

function escapeMarkdownLine(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<\/?[^>]+(>|$)/g, '')
    .replace(/#/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeReportTableCell(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/!/g, '\\!')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/`/g, '\\`')
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/~/g, '\\~')
    .replace(/</g, '\\<')
    .replace(/>/g, '\\>')
    .replace(/&/g, '\\&')
    .replace(/#/g, '\\#')
    .replace(/:(?=\/\/)/g, '\\:')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeTableCell(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<\/?[^>]+(>|$)/g, '')
    .replace(/\|/g, '\\|')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeMarkdownBlock(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '')
    .replace(/<\/?[^>]+(>|$)/g, '')
    .replace(/^(\s*)(#{1,6}\s|>|[-+*]\s|\d+[.)]\s|```|~~~)/gm, '$1\\$2')
    .trim();
}

function formatDataReportHeading({
  enclosureName = 'Active Enclosure',
  residentName = null,
  period,
  effectiveWindow = null
}) {
  const { generatedOn, timeframe, startDate, endDate, timezone, finalDatePartial = true } = period;
  const safeEnclosure = escapeMarkdownLine(enclosureName) || 'Active Enclosure';
  let md = `# 📋 Data Report\n\n`;
  md += `Generated on: ${generatedOn}\n`;
  if (!finalDatePartial && Number.isFinite(period.endMs)) {
    md += `**Report instant:** ${period.instantIso}\n**Historical cutoff (exclusive):** ${new Date(period.endMs).toISOString()}\n`;
  }
  md += `Enclosure: ${safeEnclosure}\n`;
  if (residentName) {
    md += `Resident: ${escapeMarkdownLine(residentName)}\n`;
  }
  const finalDateStatus = finalDatePartial ? ', final date partial through report instant' : '';
  md += `Timeframe: ${timeframe} local dates (${startDate} to ${endDate} [${timezone}]${finalDateStatus})\n\n`;
  const eff = effectiveWindow || period?.effectiveWindow;
  if (eff?.isClamped) {
    md += `> ℹ️ **Note on Data Window:** Requested window is ${timeframe} days, but data recording began on **${eff.startDate}**.\n`;
    md += `> Effective coverage span is **${eff.effectiveDays} days** (${eff.startDate} – ${endDate}). Aggregate calculations are clamped to this active window.\n\n`;
  }
  return md;
}

function extractReportCivilDate(filename) {
  if (typeof filename !== 'string') return null;
  const dateMatch = filename.match(/^(\d{4}-\d{2}-\d{2})/);
  if (dateMatch) return dateMatch[1];
  const monthMatch = filename.match(/^(\d{4})-(\d{2})-monthly/);
  if (monthMatch) return `${monthMatch[1]}-${monthMatch[2]}-28`;
  const qMatch = filename.match(/^(\d{4})-Q(\d)-quarterly/);
  if (qMatch) return `${qMatch[1]}-${String(Number(qMatch[2]) * 3).padStart(2, '0')}-28`;
  const yMatch = filename.match(/^(\d{4})-yearly/);
  if (yMatch) return `${yMatch[1]}-12-31`;
  return null;
}

function isDateInRange(dateStr, startDate, endDate) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  return dateStr >= startDate && dateStr <= endDate;
}

function isRowEligibleForWindow(entry, startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return true;
  const value = entry?.observation?.datetime || entry?.image_time || entry?.timestamp || entry?.analyzed_at;
  if (typeof value !== 'string') return true;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return true;
  return ms >= startMs && ms < endMs;
}

function filterObservationFilesByRange(files, startDate, endDate) {
  if (!Array.isArray(files)) return [];
  return files
    .filter(f => /^\d{4}-\d{2}-\d{2}-observations\.jsonl$/.test(f))
    .filter(f => {
      const d = f.replace('-observations.jsonl', '');
      return isDateInRange(d, startDate, endDate);
    })
    .sort((a, b) => b.localeCompare(a));
}

function filterNarrativeReportsByRange(files, startDate, endDate, limit = 5) {
  if (!Array.isArray(files)) return [];
  return files
    .filter(f => f.endsWith('-report.json'))
    .filter(file => {
      const d = extractReportCivilDate(file);
      return d !== null && isDateInRange(d, startDate, endDate);
    })
    .sort((a, b) => b.localeCompare(a))
    .slice(0, limit);
}

module.exports = {
  DATA_REPORT_TIMEFRAMES,
  DATA_REPORT_DEFAULT_TIMEFRAME,
  validateDataReportTimeframe,
  resolveInstallationTimezoneSafe,
  resolveDataReportInstant,
  resolveDataReportPeriod,
  escapeMarkdownLine,
  escapeTableCell,
  escapeReportTableCell,
  escapeMarkdownBlock,
  formatDataReportHeading,
  extractReportCivilDate,
  isDateInRange,
  isRowEligibleForWindow,
  filterObservationFilesByRange,
  filterNarrativeReportsByRange
};

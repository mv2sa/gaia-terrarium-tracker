import { MAX_CARD_DESCRIPTION_LENGTH, MAX_CARD_TIMERS, projectLegacySchedulesToHardware } from './hardware-cards.js';
import { scheduleEntryForForm } from './schedule-time.js';

// The legacy projector is a best-effort reader. Check every source cycle
// before offering its output as a writable set of binary wall-clock timers.
const groups = [
  ['main_lights', 'light', 'Main Lights'], ['uvb_lights', 'uvb', 'UVB'],
  ['fogger', 'fogger', 'Fogger'], ['mist_king', 'mister', 'Rain / Mister'],
  ['ventilation', 'fan', 'Ventilation']
];

function cycleIssue(row, timer, type) {
  if (!row) return 'missing timer';
  const entry = scheduleEntryForForm(row);
  if (entry.timing_mode === 'duration' || row.duration_seconds) return 'fixed clock times cannot preserve this duration';
  if (!timer) return 'missing start or end time';
  const lighting = type === 'light' || type === 'uvb';
  const action = String(row.action || '').trim().toLowerCase();
  if (action && action !== (lighting ? 'on' : 'run')) return 'unsupported action';
  if (lighting || type === 'fan' || row.max_intensity_pct != null) {
    const inferred = `${row.label || ''} ${row.action || ''} ${row.desc || ''}`.match(/(\d+(?:\.\d+)?)\s*%/);
    const intensity = row.max_intensity_pct === undefined ? inferred?.[1] ?? 100 : row.max_intensity_pct;
    if (Number(intensity) !== 100) return 'intensity cannot transfer to an on/off timer';
  }
  if (row.timing_mode && row.timing_mode !== 'wall_clock_end' && row.timing_mode !== 'duration') return 'unsupported timing';
  if (timer.start_time !== entry.start_time || timer.end_time !== entry.end_time || timer.chart_visible !== entry.chart_visible) {
    return 'timing or chart visibility would change';
  }
  if (timer.label !== String(entry.label).trim()) return 'timer label would change';
  return '';
}

export function reviewHardwareImport(schedules = {}) {
  const cards = projectLegacySchedulesToHardware(schedules);
  for (const [key, type, name] of groups) {
    const group = schedules?.[key];
    const nested = type === 'uvb' || type === 'fan';
    if (nested && group != null && (typeof group !== 'object' || Array.isArray(group))) {
      return { cards: [], issue: `${name}: check the schedule format` };
    }
    const rows = (nested ? group?.timer : group) ?? [];
    const card = cards.find(item => item.type === type);
    const timers = card?.timers || [];
    if (rows.length > MAX_CARD_TIMERS) return { cards: [], issue: `${name}: ${rows.length} cycles exceed the limit of ${MAX_CARD_TIMERS}` };
    if (!Array.isArray(rows)) return { cards: [], issue: `${name}: check the cycle list` };
    for (const [index, row] of rows.entries()) {
      const issue = cycleIssue(row, timers[index], type);
      if (issue) return { cards: [], issue: `${name}, row ${index + 1}: ${issue}` };
    }
    if (rows.length !== timers.length) return { cards: [], issue: `${name}: check the number of cycles` };
    if (type === 'uvb' && ((group?.last_changed_date || '') !== (card?.uvb_last_changed_date || '') ||
        String(group?.bulb || '').trim() !== (card?.description || ''))) return { cards: [], issue: 'UVB: bulb details would change' };
    if (type === 'fan' && card) {
      // A model name or airflow note supplies no evidence of continuous power.
      if (!rows.length) card.mode = 'timer';
      const fans = String(group.fans || '').trim();
      const airflow = String(group.airflow || '').trim();
      const parts = [fans && `Fans: ${fans}`, airflow && `Airflow: ${airflow}`];
      if (card.description !== parts.filter(Boolean).join('\n')) return { cards: [], issue: 'Ventilation: fan details would change' };
    }
    if (!card) continue;
    const details = [card.description];
    for (const [index, row] of rows.entries()) {
      const note = String(row.desc || '').trim();
      if (note && note !== timers[index].label) details.push(`${timers[index].start_time}: ${note}`);
    }
    card.description = details.filter(Boolean).join('\n');
    if (card.description.length > MAX_CARD_DESCRIPTION_LENGTH) return { cards: [], issue: `${name}: notes are too long` };
  }
  return { cards, issue: '' };
}

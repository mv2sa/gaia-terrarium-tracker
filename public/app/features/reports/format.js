// Display-only precision. Canonical evidence is never changed or recomputed here.
export function reportNumber(value, { signed = false, thresholds = [] } = {}) {
  if (!Number.isFinite(value)) return 'Not recorded';
  if (value !== 0 && Math.abs(value) < 0.1) return `${value < 0 ? '-' : signed ? '+' : ''}<0.1`;
  const rounded = Number(value.toFixed(1));
  // Only explicit evidence thresholds preserve a side; ordinary rounded values are not bounds.
  if (thresholds.includes(rounded) && rounded !== value) return `${value < rounded ? '<' : '>'}${rounded}`;
  return `${signed && value > 0 ? '+' : ''}${rounded}`;
}

export function reportDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'Not recorded';
  if (ms === 0) return '0 min';
  if (ms < 60000) return '<1 min';
  const minutes = Math.floor(ms / 60000);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${minutes} min`;
}

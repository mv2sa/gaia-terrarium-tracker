import { escapeText } from './presentation.js';

const LABELS = Object.freeze({ temp_c: 'Air temperature (°C)', humidity_pct: 'Relative humidity (%)',
  coverage_pct: 'Measurement coverage (%)', sample_count: 'Contributing samples', supported_ms: 'Supported duration (ms)',
  min_c: 'Minimum (°C)', max_c: 'Maximum (°C)', min_pct: 'Minimum (%)', max_pct: 'Maximum (%)' });
const STATES = Object.freeze({ not_measured: 'Not measured', not_configured: 'Not configured', not_applicable: 'Not applicable',
  no_records: 'No records', unavailable: 'Unavailable', partial: 'Partial evidence', empty: 'No records' });

function label(key) {
  return LABELS[key] || key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_pct$/, ' (%)').replace(/_ms$/, ' (ms)')
    .replace(/_c$/, ' (°C)').replace(/_/g, ' ').replace(/^./, char => char.toUpperCase());
}

function valueHtml(value, key = '') {
  if (value == null) return '<span class="evidence-meta">Not recorded</span>';
  if (Array.isArray(value)) return value.length ? `<ol class="keeper-evidence-values">${value.map(item => `<li>${valueHtml(item, key)}</li>`).join('')}</ol>` : '<span class="evidence-meta">No entries</span>';
  if (typeof value === 'object') {
    const entries = Object.entries(value);
    return entries.length ? `<dl class="keeper-facts keeper-evidence-values">${entries.map(([name, item]) => `<div><dt>${escapeText(label(name))}</dt><dd>${valueHtml(item, name)}</dd></div>`).join('')}</dl>` : '<span class="evidence-meta">No fields recorded</span>';
  }
  let formatted = value;
  if (typeof value === 'boolean') formatted = value ? 'Yes' : 'No';
  else if (/status|state|reason/.test(key.toLowerCase()) && Object.hasOwn(STATES, value)) formatted = STATES[value];
  else if (/^unit$|_unit$/.test(key) && value === 'C') formatted = '°C';
  return `<span>${escapeText(formatted)}</span>`;
}

export function evidenceHtml(fact) {
  return `<p><strong>${escapeText(fact.label)}</strong></p><p class="evidence-meta">${escapeText(fact.section || 'Section not provided')}</p>${valueHtml(fact.value)}`;
}

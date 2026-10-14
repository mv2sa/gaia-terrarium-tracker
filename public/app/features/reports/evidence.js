import { escapeHtml as e, escapeAttr as attr } from '../../domain/html-escape.js';
import { fieldLabel, formatEvidenceValue } from './view-model.js';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isScalar = value => value === null || typeof value !== 'object';
const childPath = (path, key) => path ? `${path}.${key}` : key;

function evidenceLabel(key, path) {
  const codeMap = /(?:^|\.)(?:excluded|exclusions|source_exclusions|status_counts|qualification_counts)(?:\.|$)/.test(path);
  return e(fieldLabel(key)) + (codeMap ? ` <code class="reports-evidence-code">${e(key)}</code>` : '');
}

function tableCell(value, key, path, unit) {
  if (isScalar(value)) return e(formatEvidenceValue(value, key, path, unit));
  return `<details class="reports-cell-details"><summary>${e(fieldLabel(key))} details</summary>${renderEvidence(value, { title: fieldLabel(key), path: childPath(path, key), unit })}</details>`;
}

// Every allowlisted field and array member is retained. Disclosure is presentation, not sampling.
export function renderEvidence(value, { title = 'Evidence', path = '', unit = 'c' } = {}) {
  if (isScalar(value)) return `<p class="reports-record-text">${e(formatEvidenceValue(value, path.split('.').at(-1), path, unit))}</p>`;
  if (Array.isArray(value)) {
    if (!value.length) return '<p class="evidence-meta">No entries returned.</p>';
    if (!value.every(isObject)) return `<ol class="reports-record-list">${value.map((entry, index) => `<li>${renderEvidence(entry, { title: `${title} ${index + 1}`, path, unit })}</li>`).join('')}</ol>`;
    const keys = [...new Set(value.flatMap(entry => Object.keys(entry)))];
    if (!keys.length) return `<p class="evidence-meta">${value.length} empty records returned.</p>`;
    return `<div class="reports-table-scroll" role="region" aria-label="${attr(title)} table" tabindex="0"><table data-report-table><caption>${e(title)} · ${value.length} ${value.length === 1 ? 'record' : 'records'}</caption><thead><tr>${keys.map(key => `<th scope="col">${evidenceLabel(key, path)}</th>`).join('')}</tr></thead><tbody>${value.map(entry => {
      const rowPath = entry.metric ? childPath(path, entry.metric) : path;
      return `<tr>${keys.map(key => `<td>${tableCell(entry[key], key, rowPath, unit)}</td>`).join('')}</tr>`;
    }).join('')}</tbody></table></div>`;
  }
  const entries = Object.entries(value);
  if (!entries.length) return '<p class="evidence-meta">No fields returned.</p>';
  const scalar = entries.filter(([, entry]) => isScalar(entry));
  const groups = entries.filter(([, entry]) => !isScalar(entry));
  return `${scalar.length ? `<dl class="reports-evidence-fields">${scalar.map(([key, entry]) => `<div><dt>${evidenceLabel(key, path)}</dt><dd>${e(formatEvidenceValue(entry, key, path, unit))}</dd></div>`).join('')}</dl>` : ''}${groups.map(([key, entry]) => `<section class="reports-evidence-group"><h5>${e(fieldLabel(key))}</h5>${renderEvidence(entry, { title: fieldLabel(key), path: childPath(path, key), unit })}</section>`).join('')}`;
}

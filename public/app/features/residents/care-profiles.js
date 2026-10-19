/* v8 ignore start -- Care profile DOM orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { normalizedCareProfilesForClient } from './model.js';
import { careSheetSubjectFromForm } from './roster.js';
import { bindCareProfileActions, profileUsageMarkup } from './care-profile-actions.js';

let activeCtx = null;

export function init(ctx) {
  activeCtx = ctx;
  return ctx;
}

function dep(name) {
  return activeCtx?.deps?.[name];
}

function action(name) {
  return activeCtx?.actions?.[name];
}

function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}

function escapeHtml(...args) { return call('escapeHtml', ...args); }
function escapeAttr(...args) { return call('escapeAttr', ...args); }
function showToast(...args) { return call('showToast', ...args); }


export function updateCareSheetLabels(subject = careSheetSubjectFromForm()) {
  const label = String(subject || '').trim();
  const title = document.getElementById('care-sheet-title');
  const desc = document.getElementById('care-sheet-description');
  if (title) {
    const collapsibleTitle = title.querySelector('.settings-section-title');
    const headingMarkup = '<span class="icon ph ph-book-open-text" aria-hidden="true"></span> Care Profiles';
    if (collapsibleTitle) collapsibleTitle.innerHTML = headingMarkup;
    else title.innerHTML = headingMarkup;
  }
  if (desc) {
    desc.textContent = label
      ? `Care profiles are shared species/profile guidance. ${label} uses the selected profile; individual resident details stay in roster overrides, and enclosure targets remain keeper-reviewed below.`
      : 'Care profiles are shared species/profile guidance. Individual resident details stay in roster overrides, and enclosure targets remain keeper-reviewed below.';
  }
}

export function updateCareProfileControls() {
  const addProfile = document.getElementById('btn-add-care-profile');
  if (addProfile) addProfile.disabled = false;
}

function careProfileLabel(profile = {}) {
  return profile.common_name || profile.species || profile.id || 'Care profile';
}

export function careProfileDownloadFilename(card) {
  const commonName = card?.querySelector('[data-care-profile-field="common_name"]')?.value || '';
  const species = card?.querySelector('[data-care-profile-field="species"]')?.value || '';
  const id = card?.dataset?.careProfileId || 'care-profile';
  const base = String(commonName || species || id)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'care-profile';
  return `${base}-care-profile.md`;
}

export function downloadCareProfileMarkdown(card) {
  const textarea = card?.querySelector('[data-care-profile-field="care_sheet"]');
  const markdown = textarea?.value || '';
  if (!markdown.trim()) {
    showToast('Add care sheet text before downloading this care profile.', 'info');
    return false;
  }
  if (typeof Blob === 'undefined' || !window.URL?.createObjectURL) {
    showToast('Markdown download is not available in this browser.', 'error');
    return false;
  }

  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = window.URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = careProfileDownloadFilename(card);
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    window.URL.revokeObjectURL?.(url);
  }
  showToast('Care profile Markdown download started.', 'success');
  return true;
}


export function renderCareProfiles(data = {}) {
  const container = document.getElementById('care-profiles');
  if (!container) return;
  bindCareProfileActions(activeCtx, container);
  container.dataset.terrarium = activeCtx.state.activeTerrarium || '';
  container.removeAttribute('data-reload-required');
  const profiles = Array.isArray(data.care_profiles) && !data.care_profiles.length ? [] : normalizedCareProfilesForClient(data);
  container.innerHTML = profiles.map((profile, index) => {
    const fieldId = field => `care-profile-${index}-${field}`;
    const saved = activeCtx.state.currentBaseline?.care_profiles?.some(item => item.id === profile.id);
    return `
      <div class="care-profile-card" data-care-profile-id="${escapeAttr(profile.id)}">
        <h4>${escapeHtml(careProfileLabel(profile))}</h4>
        <div class="form-grid">
          <div class="form-group">
            <label for="${fieldId('species')}">Species</label>
            <input id="${fieldId('species')}" type="text" data-care-profile-field="species" value="${escapeAttr(profile.species)}" placeholder="e.g. Correlophus ciliatus">
          </div>
          <div class="form-group">
            <label for="${fieldId('common-name')}">Common name</label>
            <input id="${fieldId('common-name')}" type="text" data-care-profile-field="common_name" value="${escapeAttr(profile.common_name)}" placeholder="e.g. Crested gecko">
          </div>
          <div class="form-group">
            <label for="${fieldId('source')}">Source</label>
            <select id="${fieldId('source')}" class="custom-select" data-care-profile-field="source">
              ${[...new Set(['keeper', 'imported', 'missing', profile.source].filter(Boolean))].map(source =>
                `<option value="${escapeAttr(source)}"${profile.source === source ? ' selected' : ''}>${escapeHtml(source.replace(/_/g, ' '))}</option>`).join('')}
            </select>
          </div>
          <div class="form-group full-width">
            <label for="${fieldId('sheet')}">Care sheet</label>
            <div class="care-profile-actions">
              <button type="button" class="btn secondary small care-profile-download"><span class="icon ph ph-download-simple" aria-hidden="true"></span> Download .md</button>
              <label class="btn secondary small file-upload-label"><span class="icon ph ph-paperclip" aria-hidden="true"></span> Upload .txt/.md<input type="file" class="care-profile-file visually-hidden" accept=".txt,.md,text/plain,text/markdown"></label>
            </div>
            <textarea id="${fieldId('sheet')}" data-care-profile-field="care_sheet" data-preserve-whitespace="true" rows="8" placeholder="Species/profile care requirements, target ranges, diet, warning signs, and care guidance.">${escapeHtml(profile.care_sheet)}</textarea>
            <div class="care-profile-provenance" data-care-profile-provenance></div>
          </div>
        </div>
        ${profileUsageMarkup(activeCtx.state.currentBaseline || data, profile, saved)}
      </div>`;
  }).join('') || '<p class="section-desc">No saved care profiles. Add a care profile to keep shared guidance here.</p>';
  document.getElementById('care-sheet').value = profiles[0]?.care_sheet || '';
  updateCareProfileControls();
}

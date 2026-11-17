/* v8 ignore start -- Care profile DOM orchestration extracted from public/app.js; covered by smoke/visual and app integration tests. */
import { normalizedCareProfilesForClient } from './model.js';
import { careSheetSubjectFromForm } from './roster.js';
import { bindCareProfileActions, profileUsageMarkup } from './care-profile-actions.js';
import { careCandidates, speciesKey } from './keeper-care-model.js';
import { refreshKeeperCare } from './keeper-care.js';
import { canonicalCareSheet, careMarkdownWithAttribution, readCardResearch } from '../../domain/care-research-provenance.js';
import { bindCardResearch, renderCardResearch } from './care-research-attribution.js';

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

  const exported = careMarkdownWithAttribution(markdown, readCardResearch(card), card.querySelector('[data-care-profile-field="species"]')?.value);
  const blob = new Blob([exported], { type: 'text/markdown;charset=utf-8' });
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


function careProfileCardMarkup(profile, index, data) {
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
}

export function renderCareProfiles(data = {}) {
  const container = document.getElementById('care-profiles');
  if (!container) return;
  bindCareProfileActions(activeCtx, container);
  container.dataset.terrarium = activeCtx.state.activeTerrarium || '';
  container.removeAttribute('data-reload-required');
  const profiles = Array.isArray(data.care_profiles) && !data.care_profiles.length ? [] : normalizedCareProfilesForClient(data);
  container.innerHTML = profiles.map((profile, index) => careProfileCardMarkup(profile, index, data)).join('')
    || '<p class="section-desc">No saved care profiles. Add a care profile to keep shared guidance here.</p>';
  document.getElementById('care-sheet').value = profiles[0]?.care_sheet || '';
  for (const card of container.querySelectorAll('.care-profile-card')) {
    bindCardResearch(card, profiles.find(profile => profile.id === card.dataset.careProfileId)?.research_provenance);
  }
  updateCareProfileControls();
  refreshKeeperCare(activeCtx);
}

// This helper stages one profile in the existing manual form; it never persists or rebuilds
// the resident roster, another care card, enclosure fields, targets, or schedules.
export function stageKeeperCareDraft(ctx, result, captured) {
  const doc = ctx.deps?.document || document;
  const container = doc.getElementById('care-profiles');
  if (!container || container.dataset.reloadRequired === 'true' || container.dataset.terrarium !== captured.scopeId
    || ctx.state.currentBaseline !== captured.baseline || result.action !== 'draft' || result.disposition !== 'draft_ready'
    || result.species !== captured.species) return false;
  const cards = [...container.querySelectorAll('.care-profile-card')];
  const profiles = cards.map(card => ({ id: card.dataset.careProfileId,
    species: card.querySelector('[data-care-profile-field="species"]')?.value || '',
    care_sheet: card.querySelector('[data-care-profile-field="care_sheet"]')?.value || '' }));
  const candidate = careCandidates(captured.baseline, profiles).find(item => item.resident_id === captured.resident_id
    && item.species === captured.species && !item.existing.length);
  if (!candidate || (captured.targetProfileId && !candidate.blanks.some(profile => profile.id === captured.targetProfileId))
    || (!captured.targetProfileId && candidate.blanks.length)) return false;
  let card;
  if (captured.targetProfileId) {
    card = cards.find(node => node.dataset.careProfileId === captured.targetProfileId);
    const sheet = card?.querySelector('[data-care-profile-field="care_sheet"]');
    if (!sheet || sheet.value.trim()) return false;
    sheet.value = canonicalCareSheet(result.content);
  } else {
    const used = new Set(profiles.map(profile => profile.id));
    let suffix = profiles.length + 1;
    while (used.has(`care-profile-${suffix}`)) suffix += 1;
    const id = `care-profile-${suffix}`;
    const template = doc.createElement('template');
    template.innerHTML = careProfileCardMarkup({ id, species: result.species, common_name: '', source: 'llm_generated', care_sheet: canonicalCareSheet(result.content) }, id, captured.baseline);
    card = template.content.firstElementChild;
    if (!cards.length) container.replaceChildren();
    container.append(card);
    // Add a manual option without changing any selected resident assignment.
    for (const select of doc.querySelectorAll('#resident-roster [data-resident-field="care_profile_id"]')) {
      const value = select.value;
      const option = doc.createElement('option');
      option.value = id;
      option.textContent = result.species;
      select.append(option);
      select.value = value;
    }
  }
  const source = card.querySelector('[data-care-profile-field="source"]');
  if (source) {
    if (![...source.options].some(option => option.value === 'llm_generated')) {
      const option = doc.createElement('option');
      option.value = 'llm_generated';
      option.textContent = 'llm generated';
      source.append(option);
    }
    source.value = 'llm_generated';
  }
  card.querySelector('[data-care-profile-field="care_sheet"]')?.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
  renderCardResearch(card, captured.researchProvenance);
  if (!captured.targetProfileId) bindCardResearch(card, captured.researchProvenance);
  card.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
  return speciesKey(card.querySelector('[data-care-profile-field="species"]')?.value) === speciesKey(result.species);
}

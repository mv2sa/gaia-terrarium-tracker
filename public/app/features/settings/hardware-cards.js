import { renderIcon, renderEmptyState, showConfirmDialog } from '../../../components.js';
import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { experimentalFeatureEnabled, experimentalIdentityKey } from '../../core/experimental-access.js';
import { reviewHardwareImport } from '../../domain/hardware-import.js';
import {
  MAX_HARDWARE_CARDS,
  MAX_CARD_TIMERS,
  MAX_CARD_TRIGGERS,
  MAX_CARD_NAME_LENGTH,
  MAX_CARD_DESCRIPTION_LENGTH,
  MAX_TIMER_LABEL_LENGTH,
  MAX_SENSOR_LABEL_LENGTH,
  HARDWARE_TYPES,
  HARDWARE_TYPE_LIST,
  HARDWARE_MODE_LABELS,
  TRIGGER_PRECEDENCE_LABELS,
  HARDWARE_DESCRIPTION_HELPER,
  HEAT_SAFETY_NOTICE,
  CURATED_ICON_CATEGORIES,
  CURATED_ICON_LABELS,
  CURATED_ICON_SET,
  allowedModesForType,
  hardwareTargetKey,
  createEmptyHardwareCard,
  createEmptyTimerRow,
  validateHardwareCardDraft,
  createEmptyTriggerRule
} from '../../domain/hardware-cards.js';
import { isSettingsFormDirty, loadedBaselineForms, markSettingsFormClean, snapshotFormFields, updateSettingsDirtyIndicator } from './state.js';

const LEGACY_SECTION_IDS = Object.freeze([
  'settings-lighting-section',
  'settings-water-cycles-section',
  'settings-fans-section'
]);

const CLOCK_HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

let activeCtx = null;
let linkedTargets = new Set();
const initialDrafts = new WeakMap();
const savedCardRows = new WeakMap();
const starterRows = new WeakMap();
const manualDrafts = new WeakMap();
let setupReview = null;

function doc() {
  return activeCtx?.deps?.document || (typeof document !== 'undefined' ? document : null);
}

function getSection() {
  return doc()?.getElementById('settings-environmental-hardware-section') || null;
}

export function isHardwareCardsModeActive(ctx = activeCtx) {
  return experimentalFeatureEnabled(ctx, 'hardware_cards');
}

function isSmartPlugEnabled(ctx = activeCtx) {
  return experimentalFeatureEnabled(ctx, 'smart_plug_sync');
}

function announce(message) {
  const live = doc()?.getElementById('hardware-cards-live-status');
  if (live) live.textContent = message;
}

function renderTypePickerMarkup() {
  const options = HARDWARE_TYPE_LIST.map(type => {
    const spec = HARDWARE_TYPES[type];
    return `
      <button type="button" class="env-hardware-type-option" data-hw-action="create-card" data-hw-type="${escapeAttr(type)}">
        <span class="env-hardware-type-option-icon">${renderIcon(spec.defaultIcon)}</span>
        <span class="env-hardware-type-option-copy">
          <strong>${escapeHtml(spec.label)}</strong>
          <span>${escapeHtml(spec.ruleSummary)}</span>
        </span>
      </button>
    `;
  }).join('');
  return `
    <div class="env-hardware-type-picker-head">
      <h4>Choose a hardware type</h4>
      <button type="button" class="btn tertiary small" data-hw-action="close-add-picker">Cancel</button>
    </div>
    <div class="env-hardware-type-grid">${options}</div>
  `;
}

function renderIconPickerPopover(cardId, selectedIcon) {
  const categories = CURATED_ICON_CATEGORIES.map(category => {
    const buttons = category.icons.map(iconName => {
      const checked = iconName === selectedIcon;
      const label = CURATED_ICON_LABELS[iconName] || iconName;
      return `<button type="button" class="env-hardware-icon-option" role="radio" aria-checked="${checked ? 'true' : 'false'}" tabindex="${checked ? '0' : '-1'}" data-hw-action="pick-icon" data-hw-icon="${escapeAttr(iconName)}" aria-label="${escapeAttr(label)}" title="${escapeAttr(label)}">${renderIcon(iconName)}</button>`;
    }).join('');
    return `
      <div class="env-hardware-icon-category">
        <p class="env-hardware-icon-category-title">${escapeHtml(category.label)}</p>
        <div class="env-hardware-icon-grid">${buttons}</div>
      </div>
    `;
  }).join('');

  return `
    <div class="env-hardware-icon-popover" id="hw-icon-popover-${escapeAttr(cardId)}" role="radiogroup" aria-label="Choose hardware icon" hidden>
      <div class="env-hardware-icon-popover-head">
        <strong>Choose an icon</strong>
        <button type="button" class="btn tertiary small" data-hw-action="close-icon-picker">Close</button>
      </div>
      ${categories}
    </div>
  `;
}

function renderTimerRowMarkup(cardId, timer) {
  const rowId = timer.id || createEmptyTimerRow().id;
  const labelId = `hw-t-label-${cardId}-${rowId}`;
  const startId = `hw-t-start-${cardId}-${rowId}`;
  const endId = `hw-t-end-${cardId}-${rowId}`;
  const chartId = `hw-t-chart-${cardId}-${rowId}`;
  return `
    <tr data-hw-timer-row data-hw-timer-id="${escapeAttr(rowId)}">
      <td>
        <label class="env-hardware-cell-label" for="${escapeAttr(labelId)}">Label</label>
        <input type="text" id="${escapeAttr(labelId)}" class="form-control form-control-sm" data-hw-timer-field="label" maxlength="${MAX_TIMER_LABEL_LENGTH}" placeholder="e.g. Daylight" value="${escapeAttr(timer.label || '')}">
      </td>
      <td>
        <label class="env-hardware-cell-label" for="${escapeAttr(startId)}">Start</label>
        <input type="time" id="${escapeAttr(startId)}" class="form-control form-control-sm" data-hw-timer-field="start_time" required value="${escapeAttr(timer.start_time || '')}">
      </td>
      <td>
        <label class="env-hardware-cell-label" for="${escapeAttr(endId)}">End</label>
        <input type="time" id="${escapeAttr(endId)}" class="form-control form-control-sm" data-hw-timer-field="end_time" required value="${escapeAttr(timer.end_time || '')}">
      </td>
      <td>
        <label class="env-hardware-cell-label" for="${escapeAttr(chartId)}">Show on 24h chart</label>
        <label class="form-check">
          <input type="checkbox" id="${escapeAttr(chartId)}" class="switch-input" role="switch" data-hw-timer-field="chart_visible" ${timer.chart_visible !== false ? 'checked' : ''} aria-label="Show timer on 24h chart">
          <span class="switch-state" aria-hidden="true"></span>
        </label>
      </td>
      <td>
        <button type="button" class="btn tertiary small" data-hw-action="remove-timer" aria-label="Remove timer row">${renderIcon('trash')}</button>
      </td>
    </tr>
  `;
}

function renderTriggerRuleMarkup(cardId, type, rule, index) {
  const spec = HARDWARE_TYPES[type] || HARDWARE_TYPES.custom;
  const maxDur = spec.maxTriggerDurationSec || 1800;
  const ruleId = rule.id || createEmptyTriggerRule(type).id;
  const prefix = `hw-tr-${cardId}-${ruleId}`;
  return `
    <div class="env-hardware-trigger-card" data-hw-trigger-row data-hw-trigger-id="${escapeAttr(ruleId)}">
      <div class="env-hardware-trigger-head">
        <strong>Trigger rule ${index + 1}</strong>
        <button type="button" class="btn tertiary small" data-hw-action="remove-trigger" aria-label="Remove trigger rule ${index + 1}">Remove rule</button>
      </div>
      <div class="env-hardware-trigger-grid">
        <div class="form-field-sm">
          <label for="${escapeAttr(prefix)}-sensor" class="form-label-sm">Sensor probe label</label>
          <input type="text" id="${escapeAttr(prefix)}-sensor" class="form-control form-control-sm" data-hw-trigger-field="sensor_label" maxlength="${MAX_SENSOR_LABEL_LENGTH}" required placeholder="e.g. Canopy Upper" value="${escapeAttr(rule.sensor_label || '')}">
        </div>
        <div class="form-field-sm">
          <label for="${escapeAttr(prefix)}-metric" class="form-label-sm">Metric</label>
          <select id="${escapeAttr(prefix)}-metric" class="custom-select form-control-sm" data-hw-trigger-field="metric">
            <option value="temperature_c"${rule.metric === 'temperature_c' ? ' selected' : ''}>Temperature (°C)</option>
            <option value="humidity_pct"${rule.metric === 'humidity_pct' ? ' selected' : ''}>Humidity (% RH)</option>
          </select>
        </div>
        <div class="form-field-sm">
          <label for="${escapeAttr(prefix)}-direction" class="form-label-sm">Condition</label>
          <select id="${escapeAttr(prefix)}-direction" class="custom-select form-control-sm" data-hw-trigger-field="direction">
            <option value="above"${rule.direction === 'above' ? ' selected' : ''}>Above threshold</option>
            <option value="below"${rule.direction === 'below' ? ' selected' : ''}>Below threshold</option>
          </select>
        </div>
        <div class="form-field-sm">
          <label for="${escapeAttr(prefix)}-threshold" class="form-label-sm">Threshold</label>
          <input type="number" step="0.1" id="${escapeAttr(prefix)}-threshold" class="form-control form-control-sm" data-hw-trigger-field="threshold" required value="${escapeAttr(rule.threshold ?? '')}">
        </div>
        <div class="form-field-sm">
          <label for="${escapeAttr(prefix)}-deadband" class="form-label-sm">Release deadband</label>
          <input type="number" step="0.1" min="0.2" id="${escapeAttr(prefix)}-deadband" class="form-control form-control-sm" data-hw-trigger-field="release_deadband" required value="${escapeAttr(rule.release_deadband ?? '')}">
        </div>
        <div class="form-field-sm">
          <label for="${escapeAttr(prefix)}-maxdur" class="form-label-sm">Max run (sec, 1–${maxDur})</label>
          <input type="number" step="1" min="1" max="${maxDur}" id="${escapeAttr(prefix)}-maxdur" class="form-control form-control-sm" data-hw-trigger-field="max_duration_sec" required value="${escapeAttr(rule.max_duration_sec ?? '')}">
        </div>
        <div class="form-field-sm">
          <label for="${escapeAttr(prefix)}-cooldown" class="form-label-sm">Cooldown (sec, ≥60)</label>
          <input type="number" step="1" min="60" max="86400" id="${escapeAttr(prefix)}-cooldown" class="form-control form-control-sm" data-hw-trigger-field="cooldown_sec" required value="${escapeAttr(rule.cooldown_sec ?? '')}">
        </div>
        <div class="form-field-sm">
          <label for="${escapeAttr(prefix)}-cap" class="form-label-sm">Max runs / 24h (1–48)</label>
          <input type="number" step="1" min="1" max="48" id="${escapeAttr(prefix)}-cap" class="form-control form-control-sm" data-hw-trigger-field="max_runs_per_24h" required value="${escapeAttr(rule.max_runs_per_24h ?? '')}">
        </div>
        <div class="form-field-sm">
          <label for="${escapeAttr(prefix)}-stale" class="form-label-sm">Stale cutoff (sec)</label>
          <input type="number" step="1" min="60" max="3600" id="${escapeAttr(prefix)}-stale" class="form-control form-control-sm" data-hw-trigger-field="max_stale_sec" required value="${escapeAttr(rule.max_stale_sec ?? 600)}">
        </div>
      </div>
    </div>
  `;
}

function renderSmartPlugPanelMarkup(card, smartPlugOn) {
  const target = hardwareTargetKey(card.id);
  const safeId = escapeAttr(card.id);
  const cardName = card.name || HARDWARE_TYPES[card.type]?.label || 'Hardware';
  const descText = card.mode === 'always_on'
    ? 'Link this Always On card to a dedicated bench plug for verified permanent On/Off switching (0 on-device schedule jobs). Save card changes first.'
    : card.mode === 'trigger' || card.mode === 'timer_and_trigger'
      ? 'Link this card to a dedicated bench plug to arm bounded sensor-trigger actuation (hardware toggle_after auto-off, fail-closed on stale readings). Save changes first.'
      : 'Link this card’s saved daily timers to a dedicated test bulb, not to enclosure equipment. Save changes first; all saved daily cycles sync automatically.';

  return `
    <section id="smart-plug-hw-${safeId}" class="smart-plug-sync smart-plug-target" data-plug-target="${escapeAttr(target)}" data-hw-plug-panel aria-labelledby="smart-plug-hw-heading-${safeId}"${smartPlugOn ? '' : ' hidden'}>
      <h4 id="smart-plug-hw-heading-${safeId}" tabindex="-1">Smart Plug Sync<span class="visually-hidden"> — ${escapeHtml(cardName)}</span> <span class="experimental-badge">Experimental</span></h4>
      <p class="section-desc">${escapeHtml(descText)}</p>
      <p class="smart-plug-feedback section-desc" data-plug-target-status role="status"></p>
      <div class="smart-plug-target-actions">
        <button type="button" class="btn secondary small" data-plug-retry data-draft-policy="ignore" hidden>Refresh plug status</button>
        <button type="button" class="btn secondary small" data-plug-open-setup data-draft-policy="ignore" hidden>Go to Setup &amp; Hardware</button>
      </div>
      <div class="smart-plug-timing" data-plug-target-control hidden>
        <div class="smart-plug-timing-title"><strong data-plug-target-name></strong><span data-plug-hours></span></div>
        <div class="smart-plug-timing-controls">
          <label class="form-check experimental-features-switch">
            <input type="checkbox" role="switch" class="switch-input" data-plug-toggle data-draft-policy="ignore" data-dirty-ignore="true" aria-describedby="smart-plug-hw-help-${safeId} smart-plug-hw-status-${safeId}">
            <span>Smart Plug Sync</span>
            <span class="switch-state" aria-hidden="true"></span>
          </label>
          <div class="form-field-sm" data-plug-picker>
            <label for="smart-plug-hw-choice-${safeId}" class="form-label">Registered plug</label>
            <select id="smart-plug-hw-choice-${safeId}" class="custom-select" data-plug-choice data-dirty-ignore="true" data-draft-policy="ignore"></select>
          </div>
        </div>
        <div class="env-hardware-steady-power" data-plug-steady-control hidden>
          <div class="env-hardware-steady-copy">
            <strong>Permanent relay state</strong>
            <span id="hw-power-summary-${safeId}" data-plug-steady-summary role="status"></span>
          </div>
          <label class="form-check experimental-features-switch">
            <input type="checkbox" role="switch" class="switch-input" data-plug-steady-toggle data-draft-policy="ignore" data-dirty-ignore="true" aria-describedby="hw-power-summary-${safeId}" aria-label="Last known setting for ${escapeAttr(cardName)}">
            <span>Last known setting</span>
            <span class="switch-state" aria-hidden="true"></span>
          </label>
        </div>
        <p id="smart-plug-hw-help-${safeId}" class="section-desc" data-plug-help></p>
        <p id="smart-plug-hw-status-${safeId}" class="smart-plug-status" data-plug-status role="status" hidden><strong data-plug-status-label></strong><span data-plug-status-detail></span></p>
      </div>
    </section>
  `;
}

function renderModeControl(card, smartPlugOn, isLinked) {
  const safeId = escapeAttr(card.id);
  const modes = allowedModesForType(card.type, { triggersAllowed: smartPlugOn });
  const effectiveModes = modes.includes(card.mode) ? modes : [...modes, card.mode];
  return effectiveModes.length === 1
    ? `
      <div class="env-hardware-mode-static">
        <span class="form-label-sm">Operating mode</span>
        <span class="env-hardware-mode-value">${escapeHtml(HARDWARE_MODE_LABELS[card.mode] || card.mode)}</span>
        <input type="hidden" data-hw-field="mode" value="${escapeAttr(card.mode)}">
      </div>
    `
    : `
      <div class="form-field-sm">
        <label for="hw-mode-${safeId}" class="form-label-sm">Operating mode</label>
        <select id="hw-mode-${safeId}" class="custom-select form-control-sm" data-hw-field="mode"${isLinked ? ' disabled aria-disabled="true"' : ''}>
          ${effectiveModes.map(m => `<option value="${escapeAttr(m)}"${m === card.mode ? ' selected' : ''}>${escapeHtml(HARDWARE_MODE_LABELS[m] || m)}</option>`).join('')}
        </select>
      </div>
    `;
}

function renderCardModeAndTypeFields(card, spec, { smartPlugOn, isLinked }) {
  const safeId = escapeAttr(card.id);
  const modeControl = renderModeControl(card, smartPlugOn, isLinked);
  const photoperiodControl = spec.supportsPhotoperiod
    ? `
      <div class="form-field-sm">
        <label class="form-check">
          <input type="checkbox" id="hw-photo-${safeId}" class="switch-input" role="switch" data-hw-field="photoperiod_primary" ${card.photoperiod_primary === true ? 'checked' : ''} aria-describedby="hw-photo-help-${safeId}">
          <span>Primary photoperiod light</span>
          <span class="switch-state" aria-hidden="true"></span>
        </label>
        <span id="hw-photo-help-${safeId}" class="section-desc">Drives the Day/Night split in Trends and Reports.</span>
      </div>
    `
    : '';

  const uvbDateControl = spec.supportsUvbDate
    ? `
      <div class="form-field-sm">
        <label for="hw-uvb-date-${safeId}" class="form-label-sm">Last bulb changed</label>
        <input type="date" id="hw-uvb-date-${safeId}" class="custom-date-input form-control-sm" data-hw-field="uvb_last_changed_date" value="${escapeAttr(card.uvb_last_changed_date || '')}">
      </div>
    `
    : '';

  return `<div class="env-hardware-fields">${modeControl}${photoperiodControl}${uvbDateControl}</div>`;
}

function renderCardTimersAndTriggers(card, spec, { smartPlugOn }) {
  const safeId = escapeAttr(card.id);
  const showTimers = card.mode === 'timer' || card.mode === 'timer_and_trigger';
  const showTriggers = smartPlugOn && (card.mode === 'trigger' || card.mode === 'timer_and_trigger');
  const timers = Array.isArray(card.timers) ? card.timers : [];
  const triggers = Array.isArray(card.triggers) ? card.triggers : [];
  const timerRowsHtml = timers.map(t => renderTimerRowMarkup(card.id, t)).join('');
  const timersBlock = `
    <div class="env-hardware-subsection" data-hw-timers-section${showTimers ? '' : ' hidden'}>
      <h4 id="hw-timers-heading-${safeId}">Daily timers</h4>
      <table class="schedule-table env-hardware-timer-table" role="table" aria-labelledby="hw-timers-heading-${safeId}">
        <thead role="rowgroup">
          <tr role="row">
            <th scope="col" role="columnheader">Label</th>
            <th scope="col" role="columnheader">Start</th>
            <th scope="col" role="columnheader">End</th>
            <th scope="col" role="columnheader">24h Chart</th>
            <th scope="col" role="columnheader"><span class="visually-hidden">Actions</span></th>
          </tr>
        </thead>
        <tbody role="rowgroup" data-hw-timers-body>${timerRowsHtml}</tbody>
      </table>
      <div>
        <button type="button" class="btn secondary small" data-hw-action="add-timer"${timers.length >= MAX_CARD_TIMERS ? ' disabled' : ''}>+ Add Timer</button>
      </div>
    </div>
  `;

  if (!spec.triggerCapable) return timersBlock;
  const triggerPrecedence = card.trigger_precedence || 'window_gated';
  const triggerRowsHtml = triggers.map((tr, idx) => renderTriggerRuleMarkup(card.id, card.type, tr, idx)).join('');
  return `${timersBlock}
    <div class="env-hardware-subsection" data-hw-triggers-section${showTriggers ? '' : ' hidden'}>
      <h4>Sensor trigger rules</h4>
      <p class="section-desc">Keyed strictly by logical sensor probe label. Triggers execute only while a registered Smart Plug is linked; missing or stale readings fail closed and never replay.</p>
      <div class="form-field-sm" data-hw-precedence-wrap${card.mode === 'timer_and_trigger' ? '' : ' hidden'}>
        <label for="hw-precedence-${safeId}" class="form-label-sm">Timer + trigger precedence</label>
        <select id="hw-precedence-${safeId}" class="custom-select form-control-sm" data-hw-field="trigger_precedence">
          ${Object.entries(TRIGGER_PRECEDENCE_LABELS).map(([val, lbl]) => `<option value="${escapeAttr(val)}"${triggerPrecedence === val ? ' selected' : ''}>${escapeHtml(lbl)}</option>`).join('')}
        </select>
      </div>
      <div class="env-hardware-trigger-list" data-hw-triggers-body>${triggerRowsHtml}</div>
      <div>
        <button type="button" class="btn secondary small" data-hw-action="add-trigger"${triggers.length >= MAX_CARD_TRIGGERS ? ' disabled' : ''}>+ Add Trigger Rule</button>
      </div>
    </div>
  `;
}

function renderHardwareCardMarkup(card, { smartPlugOn }) {
  const spec = HARDWARE_TYPES[card.type] || HARDWARE_TYPES.custom;
  const icon = CURATED_ICON_SET.has(card.icon) ? card.icon : spec.defaultIcon;
  const iconLabel = CURATED_ICON_LABELS[icon] || icon;
  const isLinked = linkedTargets.has(hardwareTargetKey(card.id));
  const safeId = escapeAttr(card.id);
  const heatNotice = spec.requiresThermostatWarning
    ? `<p class="env-hardware-safety-callout" role="note"><strong>Safety notice:</strong> ${escapeHtml(HEAT_SAFETY_NOTICE)}</p>`
    : '';
  const lockNotice = isLinked
    ? '<p class="env-hardware-lock-note" data-hw-lock-note>Smart Plug Sync is linked. Stop sync and wait for verified OFF before changing mode or removing this card.</p>'
    : '<p class="env-hardware-lock-note" data-hw-lock-note hidden></p>';

  return `
    <article class="env-hardware-card" data-hw-card data-hw-id="${safeId}" data-hw-type="${escapeAttr(card.type)}">
      <div class="env-hardware-card-header">
        <div class="env-hardware-card-identity">
          <input type="hidden" data-hw-field="icon" value="${escapeAttr(icon)}">
          <button type="button" class="env-hardware-icon-trigger" data-hw-action="toggle-icon-picker" aria-expanded="false" aria-controls="hw-icon-popover-${safeId}" aria-label="Change icon (current: ${escapeAttr(iconLabel)})" title="Change icon">
            <span data-hw-icon-preview>${renderIcon(icon)}</span>
            <span class="env-hardware-icon-caret icon ph ph-caret-down" aria-hidden="true"></span>
          </button>
          <div class="env-hardware-name-wrap">
            <label for="hw-name-${safeId}">Hardware name</label>
            <input type="text" id="hw-name-${safeId}" class="form-control" data-hw-field="name" required maxlength="${MAX_CARD_NAME_LENGTH}" placeholder="e.g. ${escapeAttr(spec.label)}" value="${escapeAttr(card.name || '')}">
          </div>
        </div>
        <div class="env-hardware-card-meta-actions">
          <span class="env-hardware-type-badge">${escapeHtml(spec.label)}</span>
          <button type="button" class="btn tertiary small" data-hw-action="remove-card" aria-label="Remove ${escapeAttr(card.name || spec.label)}"${isLinked ? ' disabled aria-disabled="true"' : ''}>Remove</button>
        </div>
      </div>
      ${renderIconPickerPopover(card.id, icon)}
      ${lockNotice}
      ${heatNotice}
      ${renderCardModeAndTypeFields(card, spec, { smartPlugOn, isLinked })}
      <div class="env-hardware-description-group">
        <label for="hw-desc-${safeId}" class="form-label-sm">Hardware details &amp; notes</label>
        <textarea id="hw-desc-${safeId}" class="form-control" rows="2" maxlength="${MAX_CARD_DESCRIPTION_LENGTH}" data-hw-field="description" aria-describedby="hw-desc-help-${safeId}" placeholder="${escapeAttr(spec.descriptionPlaceholder)}">${escapeHtml(card.description || '')}</textarea>
        <span id="hw-desc-help-${safeId}" class="section-desc">${escapeHtml(HARDWARE_DESCRIPTION_HELPER)}</span>
      </div>
      ${renderCardTimersAndTriggers(card, spec, { smartPlugOn })}
      ${renderSmartPlugPanelMarkup(card, smartPlugOn)}
    </article>
  `;
}

function updateEmptyAndCountState() {
  const d = doc();
  const list = d?.getElementById('hardware-cards-list');
  const empty = d?.getElementById('hardware-cards-empty');
  const count = d?.getElementById('hardware-cards-count');
  const addBtn = d?.getElementById('btn-add-hardware-card');
  if (!list) return;
  const total = list.querySelectorAll('[data-hw-card]').length;
  if (count) count.textContent = `${total} of ${MAX_HARDWARE_CARDS} cards`;
  const manual = manualDrafts.has(list);
  const blocked = Boolean(list.dataset.importIssue) && !manual;
  const start = d.getElementById('hardware-cards-start-empty');
  if (start) start.hidden = !blocked;
  if (addBtn) {
    addBtn.hidden = blocked;
    addBtn.disabled = blocked || total >= MAX_HARDWARE_CARDS;
    if (addBtn.disabled) delete addBtn.dataset.hydraPanelDisabled;
  }
  if (empty) {
    if (total === 0 && !blocked) {
      empty.hidden = false;
      empty.innerHTML = renderEmptyState({
        icon: 'plug',
        title: 'No hardware cards configured yet',
        message: 'Add each enclosure light, UVB fixture, fan, mister, fogger, pump, or heater as its own card.'
      });
    } else {
      empty.hidden = true;
      empty.innerHTML = '';
    }
  }
  const notice = d?.getElementById('hardware-cards-projection-notice');
  if (notice) {
    notice.hidden = !blocked && !manual && !list.dataset.projected;
    notice.textContent = manual
      ? 'Manual setup. Only the cards you save will be used in card mode. Turn off Hardware Cards to use your original schedules.'
      : blocked
      ? `Cannot import ${list.dataset.importIssue}. Schedules are unchanged. Turn off Hardware Cards to review the original tables.`
      : list.dataset.projected ? 'Preview only. Review all cards before saving. Your original schedules stay in the legacy tables.' : '';
  }
  const review = d.getElementById('hardware-cards-review');
  if (review) review.hidden = !list.dataset.projected && !(manual && total);
}

function draftScopeKey(ctx = activeCtx) {
  const st = ctx?.state;
  return JSON.stringify([st?.activeTerrarium, experimentalIdentityKey(ctx)]);
}

function clearCardListDraft(list) {
  if (!list) return;
  setupReview?.abort();
  manualDrafts.delete(list);
  initialDrafts.delete(list);
  list.innerHTML = '';
  delete list.dataset.hwDraftScope;
  delete list.dataset.projected;
  delete list.dataset.importIssue;
  const reviewed = doc()?.getElementById('hardware-cards-reviewed');
  if (reviewed) reviewed.checked = false;
  setAddPickerOpen(false);
  updateEmptyAndCountState();
}

function renderCardList(cards) {
  const d = doc();
  const list = d?.getElementById('hardware-cards-list');
  if (!list) return;
  const smartPlugOn = isSmartPlugEnabled();
  list.innerHTML = cards.map(card => renderHardwareCardMarkup(card, { smartPlugOn })).join('');
  list.dataset.hwDraftScope = draftScopeKey();
  list.dataset.smartPlugOn = String(smartPlugOn);
  updateEmptyAndCountState();
}

export function populateHardwareCards(baseline = {}, collapsedLighting = false) {
  const section = getSection();
  if (!section) return;
  const list = doc()?.getElementById('hardware-cards-list');
  clearCardListDraft(list);
  if (!list || !isHardwareCardsModeActive()) return;
  if (Array.isArray(baseline?.hardware)) {
    renderCardList(baseline.hardware);
    const saved = new Map(baseline.hardware.map(card => [card.id, card]));
    for (const el of list.querySelectorAll('[data-hw-card]')) savedCardRows.set(el, saved.get(el.dataset.hwId));
  } else if (collapsedLighting) {
    list.dataset.importIssue = 'lighting transitions: the original changes cannot be shown as simple timers';
    renderCardList([]);
  } else {
    const { cards, issue } = reviewHardwareImport(baseline?.schedules);
    if (cards.length) list.dataset.projected = 'true';
    if (issue) list.dataset.importIssue = issue;
    renderCardList(cards);
  }
  // The experimental decision can arrive after the rest of the baseline. Only a fresh
  // population establishes this comparison point, never a re-render of an edited card.
  if (list) initialDrafts.set(list, collectHardwareCardsDraft());
}

export function initialHardwareCardsDraft() {
  return initialDrafts.get(doc()?.getElementById('hardware-cards-list'));
}

// The finished-row serializer deliberately omits incomplete rows. Keep the
// same field snapshot as dirty tracking to guard drafts across feature changes.
export function legacyScheduleSnapshot() {
  return JSON.stringify(LEGACY_SECTION_IDS.map(id => snapshotFormFields(doc()?.getElementById(id))));
}

// A mode switch hides controls without deleting the keeper's edits. Only the
// untouched starter row added automatically by the editor can be omitted.
function rememberStarter(row) {
  if (row) starterRows.set(row, JSON.stringify(snapshotFormFields(row)));
}

function draftRows(el, kind, active) {
  return [...el.querySelectorAll(`[data-hw-${kind}-row]`)].filter(row =>
    active || !starterRows.has(row) || JSON.stringify(snapshotFormFields(row)) !== starterRows.get(row));
}

function inactiveRuleIssue(card) {
  if (card.mode === 'timer_and_trigger') return null;
  if (card.mode !== 'timer' && card.timers.length && validateHardwareCardDraft({ ...card, mode: 'timer' }).some(e => e.field.startsWith('timers'))) {
    return { message: `Switch ${card.name} to Timer to finish or remove the incomplete timer before saving.` };
  }
  if (card.mode !== 'trigger' && card.triggers.length && (card.triggers.some(rule => Object.values(rule).includes(null)) ||
      validateHardwareCardDraft({ ...card, mode: 'trigger' }).some(e => e.field.startsWith('triggers')))) {
    return { message: `Switch ${card.name} to Trigger to finish or remove the incomplete rule before saving.` };
  }
  return null;
}

export function prepareHardwareSave(patch, loaded) {
  const { originalLegacy, saved, collapsedLighting } = loaded;
  const list = doc()?.getElementById('hardware-cards-list');
  if (!list) return null;
  const field = doc().getElementById('hardware-cards-reviewed');
  const initial = initialDrafts.get(list);
  const active = isHardwareCardsModeActive();
  if (!active && initial && (field?.checked || JSON.stringify(collectHardwareCardsDraft()) !== JSON.stringify(initial))) {
    return { message: 'Hardware edits are hidden. Reopen Hardware Cards before saving or reload to discard the edits.' };
  }
  if (!active) return null;
  if (!initial || list.dataset.hwDraftScope !== draftScopeKey()) return { message: 'Reload hardware settings before saving.' };
  if (originalLegacy !== legacyScheduleSnapshot()) return { message: 'Schedule edits are hidden. Turn off Hardware Cards to review them before saving.' };
  if (list.dataset.projected) {
    if (field?.checked) patch.hardware = collectHardwareCardsDraft();
    else if (patch.hardware) return { field, message: 'Review and confirm the imported cards before saving.' };
  }
  if ((collapsedLighting || list.dataset.importIssue) && patch.hardware) {
    if (manualDrafts.get(list) !== loaded || !patch.hardware.length) return { message: 'Cannot import these schedules. Review the original tables.' };
    if (!field?.checked) return { field, message: 'Review and confirm the new cards before saving.' };
  }
  for (const card of patch.hardware || []) {
    if (!isSmartPlugEnabled()) {
      const prior = saved.hardware?.find(item => item.id === card.id);
      const before = initial.find(item => item.id === card.id);
      const activates = card.mode === 'trigger' || card.mode === 'timer_and_trigger';
      if ((activates && prior?.mode !== card.mode) || before?.trigger_precedence !== card.trigger_precedence ||
          JSON.stringify(before?.triggers || []) !== JSON.stringify(card.triggers)) {
        return { message: 'Trigger edits are hidden. Review them when Smart Plug Sync is available or reload to discard them.' };
      }
      if (prior?.triggers) card.triggers = prior.triggers;
    }
    const issue = inactiveRuleIssue(card);
    if (issue) return issue;
  }
  return null;
}

function triggerNumber(row, key) {
  const input = row.querySelector(`[data-hw-trigger-field="${key}"]`);
  return input?.value ? input.valueAsNumber : null;
}

export function collectHardwareCardsDraft() {
  const list = doc()?.getElementById('hardware-cards-list');
  if (!list) return [];
  const cards = [];
  for (const el of list.querySelectorAll('[data-hw-card]')) {
    const id = el.dataset.hwId;
    const saved = savedCardRows.get(el);
    const type = el.dataset.hwType;
    const spec = HARDWARE_TYPES[type] || HARDWARE_TYPES.custom;
    const name = el.querySelector('[data-hw-field="name"]')?.value?.trim() || '';
    const icon = el.querySelector('[data-hw-field="icon"]')?.value?.trim() || spec.defaultIcon;
    const description = el.querySelector('[data-hw-field="description"]')?.value?.trim() || '';
    const mode = el.querySelector('[data-hw-field="mode"]')?.value || spec.baseModes[0];
    const timers = draftRows(el, 'timer', mode === 'timer' || mode === 'timer_and_trigger').map(row => ({
        id: row.dataset.hwTimerId,
        label: row.querySelector('[data-hw-timer-field="label"]')?.value?.trim() || '',
        start_time: row.querySelector('[data-hw-timer-field="start_time"]')?.value?.trim() || '',
        end_time: row.querySelector('[data-hw-timer-field="end_time"]')?.value?.trim() || '',
        chart_visible: row.querySelector('[data-hw-timer-field="chart_visible"]')?.checked !== false
      }));
    const triggers = draftRows(el, 'trigger', mode === 'trigger' || mode === 'timer_and_trigger').map(row => ({
        id: row.dataset.hwTriggerId,
        sensor_label: row.querySelector('[data-hw-trigger-field="sensor_label"]')?.value?.trim() || '',
        metric: row.querySelector('[data-hw-trigger-field="metric"]')?.value || 'humidity_pct',
        direction: row.querySelector('[data-hw-trigger-field="direction"]')?.value || 'below',
        threshold: triggerNumber(row, 'threshold'),
        release_deadband: triggerNumber(row, 'release_deadband'),
        max_duration_sec: triggerNumber(row, 'max_duration_sec'),
        cooldown_sec: triggerNumber(row, 'cooldown_sec'),
        max_runs_per_24h: triggerNumber(row, 'max_runs_per_24h'),
        max_stale_sec: triggerNumber(row, 'max_stale_sec')
      }));
    const card = { id, type, name, icon, description, mode, timers, triggers };
    if (spec.supportsPhotoperiod) {
      card.photoperiod_primary = Boolean(el.querySelector('[data-hw-field="photoperiod_primary"]')?.checked);
    }
    if (spec.supportsUvbDate) {
      const uvbDate = el.querySelector('[data-hw-field="uvb_last_changed_date"]')?.value?.trim() || '';
      if (uvbDate) card.uvb_last_changed_date = uvbDate;
    }
    const precedence = el.querySelector('[data-hw-field="trigger_precedence"]')?.value;
    if (mode === 'timer_and_trigger' || saved?.trigger_precedence || precedence === 'timer_plus_override') {
      card.trigger_precedence = precedence || 'window_gated';
    }
    cards.push(card);
  }
  return cards;
}

export function validateHardwareCardsDom() {
  const list = doc()?.getElementById('hardware-cards-list');
  if (!list || !isHardwareCardsModeActive()) return [];
  const issues = [];
  for (const el of list.querySelectorAll('[data-hw-card]')) {
    const type = el.dataset.hwType;
    const spec = HARDWARE_TYPES[type] || HARDWARE_TYPES.custom;
    const nameInput = el.querySelector('[data-hw-field="name"]');
    const nameVal = nameInput?.value?.trim() || '';
    if (!nameVal) {
      issues.push({ field: nameInput, message: `Enter a name for this ${spec.label} card before saving.` });
    }
    const mode = el.querySelector('[data-hw-field="mode"]')?.value || spec.baseModes[0];
    if (mode === 'timer' || mode === 'timer_and_trigger') {
      for (const row of el.querySelectorAll('[data-hw-timer-row]')) {
        const startEl = row.querySelector('[data-hw-timer-field="start_time"]');
        const endEl = row.querySelector('[data-hw-timer-field="end_time"]');
        const start = startEl?.value?.trim() || '';
        const end = endEl?.value?.trim() || '';
        if (!CLOCK_HHMM_RE.test(start)) {
          issues.push({ field: startEl, message: `Enter a valid start time in ${nameVal || spec.label}.` });
        }
        if (!CLOCK_HHMM_RE.test(end)) {
          issues.push({ field: endEl, message: `Enter a valid end time in ${nameVal || spec.label}.` });
        } else if (start && start === end) {
          issues.push({ field: endEl, message: `End time must differ from start time in ${nameVal || spec.label}.` });
        }
      }
    }
    if (isSmartPlugEnabled() && (mode === 'trigger' || mode === 'timer_and_trigger')) {
      const triggerRows = Array.from(el.querySelectorAll('[data-hw-trigger-row]'));
      if (!triggerRows.length) {
        const modeEl = el.querySelector('[data-hw-field="mode"]');
        issues.push({ field: modeEl || nameInput, message: `Add at least one sensor trigger rule in ${nameVal || spec.label}.` });
      }
      const maxDur = spec.maxTriggerDurationSec || 1800;
      for (const row of triggerRows) {
        const sensorEl = row.querySelector('[data-hw-trigger-field="sensor_label"]');
        if (!sensorEl?.value?.trim()) {
          issues.push({ field: sensorEl, message: `Enter a logical sensor probe label in ${nameVal || spec.label}.` });
        }
        const metric = row.querySelector('[data-hw-trigger-field="metric"]')?.value || 'humidity_pct';
        const thEl = row.querySelector('[data-hw-trigger-field="threshold"]');
        const th = thEl?.valueAsNumber;
        if (!Number.isFinite(th) || (metric === 'temperature_c' ? (th < -10 || th > 60) : (th < 0 || th > 100))) {
          issues.push({ field: thEl, message: `Enter a valid threshold in ${nameVal || spec.label}.` });
        }
        const dbEl = row.querySelector('[data-hw-trigger-field="release_deadband"]');
        const db = Number(dbEl?.value);
        if (!Number.isFinite(db) || (metric === 'temperature_c' ? (db < 0.2 || db > 15) : (db < 1 || db > 40))) {
          issues.push({ field: dbEl, message: `Enter a valid hysteresis deadband in ${nameVal || spec.label}.` });
        }
        const durEl = row.querySelector('[data-hw-trigger-field="max_duration_sec"]');
        const dur = Number(durEl?.value);
        if (!Number.isInteger(dur) || dur < 1 || dur > maxDur) {
          issues.push({ field: durEl, message: `Enter a max run duration between 1 and ${maxDur} seconds in ${nameVal || spec.label}.` });
        }
        const cdEl = row.querySelector('[data-hw-trigger-field="cooldown_sec"]');
        const cd = Number(cdEl?.value);
        if (!Number.isInteger(cd) || cd < 60 || cd > 86400) {
          issues.push({ field: cdEl, message: `Enter a cooldown between 60 and 86400 seconds in ${nameVal || spec.label}.` });
        }
        const capEl = row.querySelector('[data-hw-trigger-field="max_runs_per_24h"]');
        const cap = Number(capEl?.value);
        if (!Number.isInteger(cap) || cap < 1 || cap > 48) {
          issues.push({ field: capEl, message: `Enter a daily run cap between 1 and 48 in ${nameVal || spec.label}.` });
        }
        const stale = row.querySelector('[data-hw-trigger-field="max_stale_sec"]');
        if (!Number.isInteger(stale.valueAsNumber) || stale.valueAsNumber < 60 || stale.valueAsNumber > 3600) {
          issues.push({ field: stale, message: 'Enter a stale cutoff between 60 and 3600 seconds.' });
        }
      }
    }
  }
  return issues;
}

export function updateHardwareCardLinkLocks(nextLinkedTargets) {
  linkedTargets = new Set(nextLinkedTargets || []);
  const list = doc()?.getElementById('hardware-cards-list');
  if (!list) return;
  for (const el of list.querySelectorAll('[data-hw-card]')) {
    const isLinked = linkedTargets.has(hardwareTargetKey(el.dataset.hwId));
    const modeSelect = el.querySelector('select[data-hw-field="mode"]');
    if (modeSelect) {
      modeSelect.disabled = isLinked;
      modeSelect.setAttribute('aria-disabled', String(isLinked));
    }
    const removeBtn = el.querySelector('[data-hw-action="remove-card"]');
    if (removeBtn) {
      removeBtn.disabled = isLinked;
      removeBtn.setAttribute('aria-disabled', String(isLinked));
    }
    const lockNote = el.querySelector('[data-hw-lock-note]');
    if (lockNote) {
      lockNote.hidden = !isLinked;
      lockNote.textContent = isLinked ? 'Smart Plug Sync is linked. Stop sync and wait for verified OFF before changing mode or removing this card.' : '';
    }
  }
}

export function syncHardwareCardsSurface(ctx = activeCtx) {
  if (ctx) activeCtx = ctx;
  const d = doc();
  const section = getSection();
  if (!section) return;
  const list = d.getElementById('hardware-cards-list');
  const scope = draftScopeKey(activeCtx);
  const hadDraftScope = Boolean(list?.dataset?.hwDraftScope);
  const hasMatchingDraft = Boolean(list && list.dataset.hwDraftScope === scope);
  if (hadDraftScope && !hasMatchingDraft) {
    clearCardListDraft(list);
  }

  const active = isHardwareCardsModeActive(activeCtx);
  if (!active) setupReview?.abort();
  const wasActive = section.dataset.hwSurfaceActive === 'true';
  const wasDirty = isSettingsFormDirty('enclosureBaseline');
  const smartPlugOn = isSmartPlugEnabled(activeCtx);

  section.hidden = !active;
  section.dataset.hwSurfaceActive = String(active);
  for (const legacyId of LEGACY_SECTION_IDS) {
    const legacy = d.getElementById(legacyId);
    if (legacy) legacy.hidden = active;
  }

  if (active) {
    if (hasMatchingDraft) {
      // A transient UNKNOWN decision must never round-trip an in-progress
      // draft through the save serializer (which trims and parses controls).
      if (list.dataset.smartPlugOn !== String(smartPlugOn)) {
        for (const el of list.querySelectorAll('[data-hw-card]')) {
          const control = el.querySelector('[data-hw-field="mode"]');
          const card = { id: el.dataset.hwId, type: el.dataset.hwType, mode: control.value };
          control.parentElement.outerHTML = renderModeControl(card, smartPlugOn, linkedTargets.has(hardwareTargetKey(card.id)));
          const triggers = el.querySelector('[data-hw-triggers-section]');
          if (triggers) triggers.hidden = !smartPlugOn || !['trigger', 'timer_and_trigger'].includes(card.mode);
        }
        list.dataset.smartPlugOn = String(smartPlugOn);
      }
    } else if (activeCtx?.state?.currentBaseline && (!Object.hasOwn(activeCtx.state, 'baselineFormTerrarium') ||
        activeCtx.state.activeTerrarium === activeCtx.state.baselineFormTerrarium)) {
      const loaded = loadedBaselineForms.get(d.getElementById('baseline-form'));
      const matching = loaded?.terrarium === activeCtx.state.activeTerrarium;
      populateHardwareCards(matching ? loaded.saved : activeCtx.state.currentBaseline, matching && loaded.collapsedLighting);
    } else {
      updateEmptyAndCountState();
    }
    if (!wasDirty) markSettingsFormClean('enclosureBaseline');
  } else if (wasActive) {
    // Keep same-terrarium, same-identity DOM drafts across transient UNKNOWN focus revalidation.
    if (!wasDirty) markSettingsFormClean('enclosureBaseline');
  }
}

function closeAllIconPopovers(exceptCard = null) {
  const list = doc()?.getElementById('hardware-cards-list');
  if (!list) return;
  for (const card of list.querySelectorAll('[data-hw-card]')) {
    if (card === exceptCard) continue;
    const popover = card.querySelector('.env-hardware-icon-popover');
    const trigger = card.querySelector('[data-hw-action="toggle-icon-picker"]');
    if (popover) popover.hidden = true;
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }
}

function setAddPickerOpen(open) {
  const d = doc();
  const picker = d?.getElementById('hardware-card-type-picker');
  const btn = d?.getElementById('btn-add-hardware-card');
  if (!picker || !btn) return;
  if (open && !picker.innerHTML) picker.innerHTML = renderTypePickerMarkup();
  picker.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
  if (open) picker.querySelector('[data-hw-action="create-card"]')?.focus();
}

function handleModeChange(cardEl, selectEl) {
  const mode = selectEl.value;
  const type = cardEl.dataset.hwType;
  const smartPlugOn = isSmartPlugEnabled();
  const timersSection = cardEl.querySelector('[data-hw-timers-section]');
  const triggersSection = cardEl.querySelector('[data-hw-triggers-section]');
  const precedenceWrap = cardEl.querySelector('[data-hw-precedence-wrap]');
  const showTimers = mode === 'timer' || mode === 'timer_and_trigger';
  const showTriggers = smartPlugOn && (mode === 'trigger' || mode === 'timer_and_trigger');
  if (timersSection) {
    timersSection.hidden = !showTimers;
    if (showTimers && !cardEl.querySelector('[data-hw-timer-row]')) {
      const tbody = cardEl.querySelector('[data-hw-timers-body]');
      if (tbody) tbody.insertAdjacentHTML('beforeend', renderTimerRowMarkup(cardEl.dataset.hwId, createEmptyTimerRow()));
      rememberStarter(tbody?.lastElementChild);
    }
  }
  if (triggersSection) {
    triggersSection.hidden = !showTriggers;
    if (showTriggers && !cardEl.querySelector('[data-hw-trigger-row]')) {
      const body = cardEl.querySelector('[data-hw-triggers-body]');
      if (body) body.insertAdjacentHTML('beforeend', renderTriggerRuleMarkup(cardEl.dataset.hwId, type, createEmptyTriggerRule(type), 0));
      rememberStarter(body?.lastElementChild);
    }
  }
  if (precedenceWrap) precedenceWrap.hidden = mode !== 'timer_and_trigger';
  updateSettingsDirtyIndicator();
}

async function startManualSetup(button, signal) {
  const ctx = activeCtx;
  const list = doc().getElementById('hardware-cards-list');
  const form = doc().getElementById('baseline-form');
  const loaded = loadedBaselineForms.get(form);
  const revision = loaded?.revision;
  const scope = draftScopeKey(ctx);
  const current = () => button.isConnected && !button.closest('[hidden]') && !signal?.aborted && ctx === activeCtx &&
    isHardwareCardsModeActive(ctx) && scope === draftScopeKey() && list?.dataset.hwDraftScope === scope &&
    list.dataset.importIssue && !manualDrafts.has(list) && !list.childElementCount && revision && !loaded.uncertain &&
    loadedBaselineForms.get(form) === loaded && loaded.revision === revision && loaded.terrarium === ctx.state.activeTerrarium &&
    loaded.terrarium === ctx.state.baselineFormTerrarium && !ctx.deps?.hasPendingSettingsWrite?.(loaded.terrarium);
  if (setupReview || !current()) return;
  const review = new AbortController();
  setupReview = review;
  try {
    const name = ctx.deps?.getTerrariumName?.();
    const target = name && name !== loaded.terrarium ? `${name} (${loaded.terrarium})` : loaded.terrarium;
    const confirm = ctx.deps?.showConfirmDialog || showConfirmDialog;
    const approved = await confirm({
      title: 'Set up hardware separately?', confirmLabel: 'Start with empty cards', cancelLabel: 'Cancel',
      message: `No schedules will be imported for ${target}. After you review and save, card mode will use only your new cards. Turn off Hardware Cards to use the original schedules again. No plugs will be linked.`,
      signal: review.signal, scrollable: true, reviewLabel: 'Manual hardware setup'
    }).catch(() => false);
    if (!approved || review.signal.aborted || !current()) return;
    manualDrafts.set(list, loaded);
    updateEmptyAndCountState();
    doc().getElementById('btn-add-hardware-card')?.focus();
  } finally { setupReview = null; }
}

async function handleRemoveCard(cardEl) {
  const cardId = cardEl.dataset.hwId;
  if (linkedTargets.has(hardwareTargetKey(cardId))) return;
  const name = cardEl.querySelector('[data-hw-field="name"]')?.value?.trim() || HARDWARE_TYPES[cardEl.dataset.hwType]?.label || 'Hardware card';
  const confirmFn = activeCtx?.deps?.showConfirmDialog || showConfirmDialog;
  const approved = await confirmFn({
    title: `Remove ${name}?`,
    message: `Remove “${name}” from Environmental Hardware? Your change is kept once you save settings.`,
    confirmLabel: 'Remove card',
    variant: 'danger'
  }).catch(() => false);
  if (!approved || !cardEl.isConnected || !isHardwareCardsModeActive() || linkedTargets.has(hardwareTargetKey(cardId))) return;
  const review = doc()?.getElementById('hardware-cards-reviewed');
  if (review) review.checked = false;
  cardEl.remove();
  updateEmptyAndCountState();
  updateSettingsDirtyIndicator();
  announce(`Removed ${name}.`);
  doc()?.getElementById('btn-add-hardware-card')?.focus();
}

function handleIconPickerKeydown(event, popover) {
  const radios = Array.from(popover.querySelectorAll('[role="radio"]'));
  if (!radios.length) return;
  const currentIndex = radios.indexOf(event.target);
  if (event.key === 'Escape') {
    event.preventDefault();
    const card = popover.closest('[data-hw-card]');
    popover.hidden = true;
    const trigger = card?.querySelector('[data-hw-action="toggle-icon-picker"]');
    trigger?.setAttribute('aria-expanded', 'false');
    trigger?.focus();
    return;
  }
  if (currentIndex < 0) return;
  let nextIndex = -1;
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % radios.length;
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + radios.length) % radios.length;
  else if (event.key === 'Home') nextIndex = 0;
  else if (event.key === 'End') nextIndex = radios.length - 1;
  if (nextIndex >= 0) {
    event.preventDefault();
    radios.forEach((btn, idx) => { btn.tabIndex = idx === nextIndex ? 0 : -1; });
    radios[nextIndex].focus();
  }
}

export function initHardwareCards(ctx) {
  activeCtx = ctx;
  return ctx;
}

export function bindHardwareCards(ctx, { signal } = {}) {
  if (ctx) activeCtx = ctx;
  const section = getSection();
  if (!section || section.dataset.hwBound === 'true') return;
  section.dataset.hwBound = 'true';
  const options = signal ? { signal } : undefined;
  const uncheckReview = () => {
    const field = doc()?.getElementById('hardware-cards-reviewed');
    if (field) field.checked = false;
  };
  section.addEventListener('input', event => {
    if (event.target.closest('[data-hw-card]') && event.target.dataset.dirtyIgnore !== 'true') uncheckReview();
  }, options);

  section.addEventListener('click', event => {
    const actionEl = event.target.closest('[data-hw-action]');
    if (!actionEl || !section.contains(actionEl)) return;
    const action = actionEl.dataset.hwAction;
    if (action === 'start-empty') {
      void startManualSetup(actionEl, signal);
      return;
    }
    if (['create-card', 'pick-icon', 'add-timer', 'remove-timer', 'add-trigger', 'remove-trigger'].includes(action)) uncheckReview();
    if (action === 'toggle-add-picker') {
      const picker = doc()?.getElementById('hardware-card-type-picker');
      setAddPickerOpen(Boolean(picker?.hidden));
      return;
    }
    if (action === 'close-add-picker') {
      setAddPickerOpen(false);
      doc()?.getElementById('btn-add-hardware-card')?.focus();
      return;
    }
    if (action === 'create-card') {
      const list = doc()?.getElementById('hardware-cards-list');
      if (!list || (list.dataset.importIssue && !manualDrafts.has(list)) || list.querySelectorAll('[data-hw-card]').length >= MAX_HARDWARE_CARDS) return;
      const card = createEmptyHardwareCard(actionEl.dataset.hwType);
      list.insertAdjacentHTML('beforeend', renderHardwareCardMarkup(card, { smartPlugOn: isSmartPlugEnabled() }));
      list.dataset.hwDraftScope = draftScopeKey();
      setAddPickerOpen(false);
      updateEmptyAndCountState();
      updateSettingsDirtyIndicator();
      const created = list.querySelector(`[data-hw-card][data-hw-id="${card.id}"]`);
      rememberStarter(created?.querySelector('[data-hw-timer-row]'));
      created?.querySelector('[data-hw-field="name"]')?.focus();
      announce(`Added ${HARDWARE_TYPES[card.type]?.label || 'hardware'} card.`);
      return;
    }
    const cardEl = actionEl.closest('[data-hw-card]');
    if (!cardEl) return;
    if (action === 'remove-card') {
      void handleRemoveCard(cardEl);
      return;
    }
    if (action === 'toggle-icon-picker') {
      const popover = cardEl.querySelector('.env-hardware-icon-popover');
      if (!popover) return;
      const opening = popover.hidden;
      closeAllIconPopovers(cardEl);
      popover.hidden = !opening;
      actionEl.setAttribute('aria-expanded', String(opening));
      if (opening) {
        (popover.querySelector('[role="radio"][aria-checked="true"]') || popover.querySelector('[role="radio"]'))?.focus();
      }
      return;
    }
    if (action === 'close-icon-picker') {
      const popover = cardEl.querySelector('.env-hardware-icon-popover');
      const trigger = cardEl.querySelector('[data-hw-action="toggle-icon-picker"]');
      if (popover) popover.hidden = true;
      trigger?.setAttribute('aria-expanded', 'false');
      trigger?.focus();
      return;
    }
    if (action === 'pick-icon') {
      const iconName = actionEl.dataset.hwIcon;
      if (!CURATED_ICON_SET.has(iconName)) return;
      const hiddenInput = cardEl.querySelector('[data-hw-field="icon"]');
      if (hiddenInput) hiddenInput.value = iconName;
      const preview = cardEl.querySelector('[data-hw-icon-preview]');
      if (preview) preview.innerHTML = renderIcon(iconName);
      const popover = cardEl.querySelector('.env-hardware-icon-popover');
      popover?.querySelectorAll('[role="radio"]').forEach(btn => {
        const selected = btn.dataset.hwIcon === iconName;
        btn.setAttribute('aria-checked', String(selected));
        btn.tabIndex = selected ? 0 : -1;
      });
      if (popover) popover.hidden = true;
      const trigger = cardEl.querySelector('[data-hw-action="toggle-icon-picker"]');
      const label = CURATED_ICON_LABELS[iconName] || iconName;
      trigger?.setAttribute('aria-expanded', 'false');
      trigger?.setAttribute('aria-label', `Change icon (current: ${label})`);
      trigger?.focus();
      updateSettingsDirtyIndicator();
      return;
    }
    if (action === 'add-timer') {
      const tbody = cardEl.querySelector('[data-hw-timers-body]');
      if (!tbody) return;
      const existing = tbody.querySelectorAll('[data-hw-timer-row]').length;
      if (existing >= MAX_CARD_TIMERS) return;
      tbody.insertAdjacentHTML('beforeend', renderTimerRowMarkup(cardEl.dataset.hwId, createEmptyTimerRow()));
      actionEl.disabled = existing + 1 >= MAX_CARD_TIMERS;
      tbody.lastElementChild?.querySelector('[data-hw-timer-field="label"]')?.focus();
      updateSettingsDirtyIndicator();
      return;
    }
    if (action === 'remove-timer') {
      const row = actionEl.closest('[data-hw-timer-row]');
      row?.remove();
      const addBtn = cardEl.querySelector('[data-hw-action="add-timer"]');
      if (addBtn) addBtn.disabled = cardEl.querySelectorAll('[data-hw-timer-row]').length >= MAX_CARD_TIMERS;
      updateSettingsDirtyIndicator();
      return;
    }
    if (action === 'add-trigger') {
      const body = cardEl.querySelector('[data-hw-triggers-body]');
      if (!body) return;
      const existing = body.querySelectorAll('[data-hw-trigger-row]').length;
      if (existing >= MAX_CARD_TRIGGERS) return;
      body.insertAdjacentHTML('beforeend', renderTriggerRuleMarkup(cardEl.dataset.hwId, cardEl.dataset.hwType, createEmptyTriggerRule(cardEl.dataset.hwType), existing));
      actionEl.disabled = existing + 1 >= MAX_CARD_TRIGGERS;
      body.lastElementChild?.querySelector('[data-hw-trigger-field="sensor_label"]')?.focus();
      updateSettingsDirtyIndicator();
      return;
    }
    if (action === 'remove-trigger') {
      const row = actionEl.closest('[data-hw-trigger-row]');
      row?.remove();
      cardEl.querySelectorAll('[data-hw-trigger-row]').forEach((rule, index) => {
        rule.querySelector('strong').textContent = `Trigger rule ${index + 1}`;
        rule.querySelector('[data-hw-action="remove-trigger"]').setAttribute('aria-label', `Remove trigger rule ${index + 1}`);
      });
      const addBtn = cardEl.querySelector('[data-hw-action="add-trigger"]');
      if (addBtn) addBtn.disabled = cardEl.querySelectorAll('[data-hw-trigger-row]').length >= MAX_CARD_TRIGGERS;
      updateSettingsDirtyIndicator();
    }
  }, options);

  section.addEventListener('change', event => {
    const modeSelect = event.target.closest('select[data-hw-field="mode"]');
    if (modeSelect && section.contains(modeSelect)) {
      const cardEl = modeSelect.closest('[data-hw-card]');
      if (cardEl) handleModeChange(cardEl, modeSelect);
      return;
    }
    if (event.target.closest('[data-hw-card]') && event.target.dataset?.dirtyIgnore !== 'true') {
      updateSettingsDirtyIndicator();
    }
  }, options);

  section.addEventListener('keydown', event => {
    const popover = event.target.closest('.env-hardware-icon-popover');
    if (popover && !popover.hidden) handleIconPickerKeydown(event, popover);
  }, options);

  if (signal) {
    signal.addEventListener('abort', () => {
      section.dataset.hwBound = 'false';
    }, { once: true });
  }
}

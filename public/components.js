function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>'"]/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;'
  }[ch]));
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/`/g, '&#96;');
}

function safeHref(href) {
  const value = String(href || '').trim();
  if (/^(https?:|mailto:|\/|#)/i.test(value)) return value;
  return '#';
}

function safeOnClick(handler) {
  const value = String(handler || '').trim();
  return /^[A-Za-z_$][\w$]*(\(\))?$/.test(value) ? value : '';
}

function byId(id) {
  return typeof id === 'string' ? document.getElementById(id) : id;
}

function openModal(id) {
  const modal = byId(id);
  if (!modal) return null;
  modal.hidden = false;
  document.body.classList.add('modal-open');
  return modal;
}

function closeModal(id) {
  const modal = byId(id);
  if (!modal) return null;
  modal.hidden = true;
  // Named locks (including the caretaker log) keep the body fixed until their last release.
  // A visible parent such as the legacy profile also retains the marker under its lightbox.
  if (document.body.style.position === 'fixed') return modal;
  if (!document.querySelector('.lightbox-modal:not([hidden]), .photo-picker-modal:not([hidden]), .benchmark-modal:not([hidden]), .onboarding-overlay:not([hidden]), .system-dialog-modal:not([hidden]), #legacy-profile-modal:not([hidden])')) {
    document.body.classList.remove('modal-open');
  }
  return modal;
}

function isModalOpen(id) {
  const modal = byId(id);
  return !!modal && modal.hidden !== true;
}

function normalizeCta(cta) {
  if (!cta) return '';
  if (typeof cta === 'string') return escapeHtml(cta);
  const onClick = safeOnClick(cta.onClick);
  const tag = cta.href ? 'a' : 'button';
  const attrs = [
    cta.id ? `id="${escapeAttr(cta.id)}"` : '',
    cta.href ? `href="${escapeAttr(safeHref(cta.href))}"` : '',
    tag === 'button' ? `type="${escapeAttr(cta.type || 'button')}"` : '',
    cta.className ? `class="${escapeAttr(cta.className)}"` : 'class="btn secondary"',
    onClick ? `onclick="${escapeAttr(onClick)}"` : ''
  ].filter(Boolean).join(' ');
  return `<${tag} ${attrs}>${escapeHtml(cta.label || 'Continue')}</${tag}>`;
}

const CUSTOM_ICON_SVGS = Object.freeze({
  'keeper-ai': '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><g transform="scale(8)" stroke-width="2"><path d="M16 12C10 13 6 10 5 5c6-1 10 2 11 7Zm0 0c0-5 4-8 11-8-1 6-5 9-11 8Z"/><path d="M16 12v3"/><path d="M6.5 22c0-4.4 3.7-7 9.5-7s9.5 2.6 9.5 7-3.7 7-9.5 7-9.5-2.6-9.5-7Z"/><circle cx="12" cy="21.5" r="1" fill="currentColor" stroke="none"/><circle cx="20" cy="21.5" r="1" fill="currentColor" stroke="none"/><path d="M13.5 24c1.2 1.4 3.8 1.4 5 0"/></g></svg>',
  residents: '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><g transform="rotate(42 128 128)"><path d="M128 28Q132 28 136 32L156 52Q168 66 152 76Q142 82 144 94C144 106 160 114 160 132C160 150 146 160 140 174C128 194 140 212 160 210C174 208 184 194 174 180C202 194 190 238 158 234C126 230 108 208 112 182C116 164 94 150 94 132C94 112 112 106 112 94Q114 82 104 76Q88 66 100 52L120 32Q124 28 128 28Z"/><path d="M104 104 70 108 56 72 38 60M56 72 34 88M152 100 184 96 194 68 212 56M194 68 216 84"/><path d="M104 154 68 140 46 174 24 178M46 174 38 198M152 156 188 140 210 174 232 178M210 174 216 196"/></g></svg>',
  'cleanup-crew': '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><path d="M36 164c0-56 40-92 96-92s88 36 88 92Z"/><path d="M92 80l12 84M136 72v92M176 84l-12 80"/><path d="M40 144l-20-20"/><path d="M72 164l-8 24M112 164v24M152 164v24M188 164l8 24"/></svg>',
  substrate: '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><rect x="36" y="44" width="184" height="168" rx="20"/><path d="M36 96c30-10 60 10 92 0s62-10 92 0"/><path d="M36 148h184"/><circle cx="76" cy="180" r="8" fill="currentColor" stroke="none"/><circle cx="128" cy="180" r="8" fill="currentColor" stroke="none"/><circle cx="180" cy="180" r="8" fill="currentColor" stroke="none"/></svg>',
  misting: '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><path d="M40 48h64"/><path d="M72 48v28l24 16"/><path d="M116 104l68 24M104 120l44 44"/><path d="M88 184h128M64 216h128"/><circle cx="208" cy="144" r="9" fill="currentColor" stroke="none"/></svg>',
  vivarium: '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><rect x="40" y="36" width="176" height="184" rx="16"/><path d="M40 176h176"/><path d="M128 176v-56"/><path d="M128 136c0-26 22-44 48-44 0 26-22 44-48 44Z"/><path d="M128 148c0-20-18-34-38-34 0 20 18 34 38 34Z"/><path d="M96 64h64"/></svg>',
  'uv-rays': '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><path d="M40 84h176"/><path d="M64 84a64 64 0 0 1 128 0"/><path d="M72 124v40M128 124v64M184 124v40"/><path d="M96 208c10-12 22-12 32 0s22 12 32 0"/></svg>',
  'heat-lamp': '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><path d="M128 32v24"/><path d="M64 136a64 64 0 0 1 128 0Z"/><path d="M84 168c-8 14 8 24 0 38M128 168c-8 14 8 24 0 38M172 168c-8 14 8 24 0 38"/></svg>',
  'water-pump': '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><rect x="52" y="108" width="136" height="96" rx="16"/><path d="M120 108V60h68"/><path d="M188 156h32"/><circle cx="120" cy="156" r="24"/><path d="M120 132v48M96 156h48"/></svg>',
  drops: '<svg class="icon-svg" viewBox="0 0 256 256" aria-hidden="true" focusable="false"><path d="M96 44C96 44 48 106 48 144a48 48 0 0 0 96 0c0-38-48-100-48-100Z"/><path d="M176 112c0 0-32 42-32 68a32 32 0 0 0 64 0c0-26-32-68-32-68Z"/></svg>'
});

const PHOSPHOR_ICON_ALIASES = Object.freeze({
  '⚠️': 'warning',
  '⚠': 'warning',
  '✅': 'check-circle',
  'ℹ️': 'info',
  'ℹ': 'info',
  '📷': 'camera',
  '📸': 'clock-counter-clockwise',
  '📹': 'video-camera',
  '📊': 'chart-line',
  '📋': 'clipboard-text',
  '⚙️': 'gear-six',
  '⚙': 'gear-six',
  '🤖': 'robot',
  '🏡': 'house',
  '🏠': 'vivarium',
  '🪴': 'vivarium',
  '🦎': 'residents',
  '🍂': 'cleanup-crew',
  '💦': 'misting',
  '💨': 'fan',
  '💡': 'lightbulb',
  '🎯': 'target',
  '🌡️': 'thermometer',
  '🌡': 'thermometer',
  '🧭': 'compass',
  '🛰️': 'circuitry',
  '🛰': 'circuitry',
  '🎬': 'film-slate',
  '📅': 'calendar-blank',
  '⏹️': 'stop',
  '⏹': 'stop',
  '🗑️': 'trash',
  '🗑': 'trash',
  '↗️': 'arrow-square-out',
  '↗': 'arrow-square-out',
  '⬇️': 'download-simple',
  '⬇': 'download-simple',
  '🔄': 'arrow-clockwise',
  '↻': 'arrow-clockwise',
  '🔁': 'arrows-clockwise',
  '➕': 'plus',
  '🌱': 'plant',
  '🌿': 'potted-plant',
  '💾': 'floppy-disk',
  '🗂️': 'archive',
  '🗂': 'archive',
  '🗄️': 'database',
  '🗄': 'database',
  '🛟': 'lifebuoy',
  '👥': 'users',
  '🔑': 'key',
  '🧪': 'flask',
  '📎': 'paperclip',
  '📥': 'upload-simple',
  '📝': 'notepad',
  '📜': 'scroll',
  '×': 'x',
  '▾': 'caret-down',
  '▸': 'caret-right',
  '?': 'question',
  error: 'x-circle',
  success: 'check-circle'
});

const VALID_PHOSPHOR_NAMES = new Set([
  'house', 'house-line', 'clock-counter-clockwise', 'camera', 'chart-line', 'clipboard-text',
  'gear-six', 'robot', 'thermometer', 'drop', 'target', 'lightbulb', 'sun', 'moon', 'cloud-fog',
  'cloud-rain', 'fan', 'circuitry', 'compass', 'video-camera', 'address-book', 'notepad',
  'book-open-text', 'plant', 'potted-plant', 'stack', 'bug', 'arrows-clockwise', 'scroll',
  'scales', 'ruler', 'plus', 'floppy-disk', 'upload-simple', 'paperclip', 'download-simple',
  'trash', 'arrow-square-out', 'arrow-clockwise', 'film-slate', 'stop', 'calendar-blank',
  'file-text', 'flask', 'archive', 'database', 'lifebuoy', 'users', 'key', 'warning',
  'x-circle', 'check-circle', 'info', 'minus-circle', 'spinner-gap', 'x', 'caret-down',
  'caret-right', 'play', 'pause', 'question',
  'lightbulb-filament', 'sun-horizon', 'sun-dim', 'lamp', 'sparkle',
  'flame', 'fire', 'thermometer-hot', 'snowflake',
  'waves', 'shower', 'funnel', 'wind', 'spiral', 'gauge',
  'plug', 'power', 'lightning', 'timer', 'leaf', 'speaker-high', 'wrench'
]);

function renderIcon(token, { className = '' } = {}) {
  const raw = String(token == null ? '' : token).trim();
  if (!raw) return '';
  const resolved = PHOSPHOR_ICON_ALIASES[raw] || raw.replace(/^ph-/, '');
  const extraClass = className ? ` ${escapeAttr(className)}` : '';
  if (Object.prototype.hasOwnProperty.call(CUSTOM_ICON_SVGS, resolved)) {
    return `<span class="icon icon-custom icon-${escapeAttr(resolved)}${extraClass}" data-icon="${escapeAttr(resolved)}" aria-hidden="true">${CUSTOM_ICON_SVGS[resolved]}</span>`;
  }
  if (VALID_PHOSPHOR_NAMES.has(resolved)) {
    return `<span class="icon ph ph-${escapeAttr(resolved)}${extraClass}" data-icon="${escapeAttr(resolved)}" aria-hidden="true"></span>`;
  }
  return escapeHtml(raw);
}

function renderEmptyState({ icon = '', title = '', message = '', cta = '', centered = false, className = '' } = {}) {
  const classes = ['empty-state', centered ? 'centered' : '', className].filter(Boolean).map(escapeAttr).join(' ');
  return `
    <div class="${classes}">
      ${icon ? `<span class="empty-state-icon">${renderIcon(icon)}</span>` : ''}
      ${title ? `<h3>${escapeHtml(title)}</h3>` : ''}
      ${message ? `<p>${escapeHtml(message)}</p>` : ''}
      ${normalizeCta(cta)}
    </div>
  `;
}

function renderErrorState({ icon = 'x-circle', title = 'Something went wrong', message = '', retry = '' } = {}) {
  return `
    <div class="error-state">
      ${icon ? `<span class="error-state-icon">${renderIcon(icon)}</span>` : ''}
      <h3>${escapeHtml(title)}</h3>
      ${message ? `<p>${escapeHtml(message)}</p>` : ''}
      ${normalizeCta(retry)}
    </div>
  `;
}

export function canFocus(el) {
  // Busy triggers such as Clear quality cache use aria-disabled to stay keyboard focusable.
  if (!el?.isConnected || el.ownerDocument !== document || typeof el.focus !== 'function' ||
      el.matches(':disabled, input[type="hidden"]') ||
      el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  for (let node = el; node; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
        style.contentVisibility === 'hidden' || style.opacity === '0') return false;
  }
  return true;
}

function focusableElements(root) {
  return Array.from(root.querySelectorAll('a[href], button, input, select, textarea, [tabindex]'))
    .filter(el => el.tabIndex >= 0 && canFocus(el));
}

function trapDialogTab(event, card) {
  event.stopImmediatePropagation();
  const items = focusableElements(card);
  const edge = event.shiftKey ? items[0] : items.at(-1);
  if (items.includes(document.activeElement) && document.activeElement !== edge) return;
  event.preventDefault();
  const target = event.shiftKey ? items.at(-1) : items[0];
  if (target) target.focus();
  else if (canFocus(card)) card.focus();
}

function ensureSystemDialog() {
  let modal = document.getElementById('system-dialog-modal');
  if (modal) return modal;

  modal = document.createElement('div');
  modal.id = 'system-dialog-modal';
  modal.className = 'system-dialog-modal';
  modal.hidden = true;
  modal.innerHTML = `
    <div class="system-dialog-card glass-card" role="dialog" aria-modal="true" aria-labelledby="system-dialog-title" aria-describedby="system-dialog-message" tabindex="-1">
      <div class="system-dialog-icon" id="system-dialog-icon" aria-hidden="true">${renderIcon('warning')}</div>
      <div class="system-dialog-copy">
        <h3 id="system-dialog-title"></h3>
        <div class="system-dialog-message" id="system-dialog-message"></div>
      </div>
      <div class="system-dialog-actions">
        <button type="button" class="btn secondary" id="system-dialog-cancel">Cancel</button>
        <button type="button" class="btn primary" id="system-dialog-confirm">Continue</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  return modal;
}

function renderSystemDialogMessage(messageEl, message, sections) {
  const structuredSections = Array.isArray(sections)
    ? sections
      .map(section => ({
        heading: typeof section?.heading === 'string' ? section.heading.trim() : '',
        body: typeof section?.body === 'string' ? section.body.trim() : ''
      }))
      .filter(section => section.heading && section.body)
    : [];

  messageEl.replaceChildren();
  if (structuredSections.length === 0) {
    const paragraph = document.createElement('p');
    paragraph.textContent = message;
    messageEl.appendChild(paragraph);
  } else {
    structuredSections.forEach((section, index) => {
      const sectionEl = document.createElement('section');
      if (index > 0) sectionEl.style.marginTop = 'var(--space-3-5)';
      const heading = document.createElement('h4');
      heading.textContent = section.heading;
      heading.style.color = 'var(--forest-light)';
      heading.style.fontSize = 'var(--text-base)';
      const body = document.createElement('p');
      body.textContent = section.body;
      sectionEl.append(heading, body);
      messageEl.appendChild(sectionEl);
    });
  }

}

// Optional native-checkbox acknowledgement gate (Evergreen EV-02: the protected-export
// disclosure requires an explicit "I understand" checkbox before Confirm is reachable). Rebuilt
// fresh on every showSystemDialog() call -- renderSystemDialogMessage() already clears the
// message container first -- so the checkbox always starts unchecked and Confirm always starts
// disabled again for a brand-new dialog, never carrying state from a previous open.
function renderSystemDialogAcknowledge(messageEl, confirmBtn, acknowledge) {
  if (!acknowledge || typeof acknowledge.label !== 'string' || !acknowledge.label.trim()) {
    confirmBtn.disabled = false;
    return null;
  }
  const wrap = document.createElement('label');
  wrap.className = 'form-check system-dialog-acknowledge';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = acknowledge.id || 'system-dialog-acknowledge-input';
  const span = document.createElement('span');
  span.textContent = acknowledge.label;
  wrap.append(input, span);
  messageEl.appendChild(wrap);
  confirmBtn.disabled = true;
  return input;
}

function configureSystemDialogReview(messageEl, scrollable, reviewLabel) {
  if (scrollable) {
    messageEl.style.overflowY = 'auto';
    messageEl.style.paddingInlineEnd = 'var(--space-1)';
    messageEl.tabIndex = 0;
    messageEl.setAttribute('role', 'region');
    messageEl.setAttribute('aria-label', reviewLabel);
    return;
  }
  messageEl.style.overflowY = '';
  messageEl.style.paddingInlineEnd = '';
  messageEl.removeAttribute('tabindex');
  messageEl.removeAttribute('role');
  messageEl.removeAttribute('aria-label');
}

let retireActiveDialog = null;
let dialogGeneration = 0;

// A swipe can move on to the card, but a repeated reading key at the end of
// the focused review must not scroll its focus ring or consent out of view.
function keepReviewInView(event, review) {
  if (event.target !== review || event.altKey || event.metaKey || event.ctrlKey) return;
  const up = ['Home', 'PageUp', 'ArrowUp'].includes(event.key) || (event.key === ' ' && event.shiftKey);
  const down = ['End', 'PageDown', 'ArrowDown', ' '].includes(event.key);
  if (!up && !down) return;
  review.scrollIntoView?.({ block: 'nearest' });
  const remaining = up ? review.scrollTop : review.scrollHeight - review.clientHeight - review.scrollTop;
  if (remaining <= 1) event.preventDefault();
}

function showSystemDialog({
  signal,
  title = 'Confirm action',
  message = '',
  sections = [],
  scrollable = false,
  actionReview = false,
  fitReview = false,
  reviewLabel = 'Dialog details',
  icon = '⚠️',
  confirmLabel = 'Continue',
  cancelLabel = 'Cancel',
  variant = 'primary',
  acknowledge = null
} = {}) {
  if (signal?.aborted) return Promise.resolve(false);
  const generation = ++dialogGeneration;
  // Replace a prompt without focusing its trigger in between the two dialogs.
  const previousFocus = retireActiveDialog?.() ?? document.activeElement;
  const modal = ensureSystemDialog();
  const titleEl = modal.querySelector('#system-dialog-title');
  // A reused scrollport can restore its previous offset on the first key in
  // Firefox, even if it reported zero when opened. Keep the labelled ID.
  const previousMessage = modal.querySelector('#system-dialog-message');
  const messageEl = fitReview ? previousMessage.cloneNode(false) : previousMessage;
  if (fitReview) previousMessage.replaceWith(messageEl);
  const iconEl = modal.querySelector('#system-dialog-icon');
  const confirmBtn = modal.querySelector('#system-dialog-confirm');
  const cancelBtn = modal.querySelector('#system-dialog-cancel');
  const card = modal.querySelector('.system-dialog-card');

  card.classList.toggle('action-review', actionReview);
  card.classList.toggle('fit-review', fitReview);
  // Action reviews already define their own message and card scrollports.
  const scrollReview = scrollable && !actionReview && !fitReview;
  card.classList.toggle('scroll-review', scrollReview);
  titleEl.textContent = title;
  renderSystemDialogMessage(messageEl, message, sections);
  configureSystemDialogReview(messageEl, scrollable, reviewLabel);
  const gate = renderSystemDialogAcknowledge(messageEl, confirmBtn, acknowledge);
  iconEl.innerHTML = renderIcon(icon);
  confirmBtn.textContent = confirmLabel;
  cancelBtn.textContent = cancelLabel || 'Cancel';
  cancelBtn.hidden = !cancelLabel;
  confirmBtn.className = `btn ${variant === 'danger' ? 'danger' : 'primary'}`;
  card.dataset.variant = variant;

  return new Promise(resolve => {
    let settled = false;
    const cleanup = (result, restoreFocus = true) => {
      if (settled) return;
      settled = true;
      retireActiveDialog = null;
      clearTimeout(focusTimer);
      signal?.removeEventListener('abort', onCancel);
      gate?.removeEventListener('change', onAcknowledge);
      gate?.removeEventListener('focus', revealConsent);
      if (signal) messageEl.replaceChildren();
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKeydown, true);
      closeModal(modal);
      if (restoreFocus && canFocus(previousFocus)) previousFocus.focus();
      // Focus restoration can synchronously open another prompt. Only the final
      // dismissal may release a history navigation waiting behind this layer.
      if (restoreFocus && generation === dialogGeneration && modal.hidden) {
        modal.dispatchEvent(new Event('system-dialog-closed'));
      }
      resolve(result);
    };
    const onAcknowledge = () => { confirmBtn.disabled = !gate.checked; };
    const revealConsent = (event) => {
      if (event.type === 'focus' && !gate.matches(':focus-visible')) return;
      if (scrollable) messageEl.scrollIntoView?.({ block: 'nearest' });
      gate.closest('label')?.scrollIntoView?.({ block: 'nearest' });
    };
    const onConfirm = () => {
      if (confirmBtn.disabled || (gate && (!messageEl.contains(gate) || !gate.checked))) return;
      cleanup(true);
    };
    const onCancel = () => cleanup(false);
    const onBackdrop = (event) => {
      if (event.target === modal && cancelLabel) cleanup(false);
    };
    const onKeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        cleanup(!cancelLabel);
        return;
      }
      if (scrollable) keepReviewInView(event, messageEl);
      if (gate && event.target === gate && event.key === ' ') revealConsent(event);
      if (event.key === 'Tab') trapDialogTab(event, card);
    };

    retireActiveDialog = () => {
      const focused = document.activeElement;
      const trigger = modal.contains(focused) || focused === document.body ? previousFocus : focused;
      cleanup(false, false);
      return trigger;
    };
    signal?.addEventListener('abort', onCancel, { once: true });
    gate?.addEventListener('change', onAcknowledge);
    gate?.addEventListener('focus', revealConsent);
    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKeydown, true);
    // A replacement can reuse the focused action. Start its review at the text,
    // but respect a move to another control after the new prompt opened.
    const carriedFocus = scrollable && modal.contains(document.activeElement) ? document.activeElement : null;
    const focusTimer = setTimeout(() => {
      const items = focusableElements(card);
      if (document.activeElement !== carriedFocus && items.includes(document.activeElement)) return;
      // An overflowing ordinary warning has just one scrollport. Start there
      // so keyboard users can read it before tabbing to consent or actions.
      if (!scrollable && card.scrollHeight > card.clientHeight && canFocus(card)) {
        card.focus({ preventScroll: true });
        return;
      }
      const preferred = scrollable ? messageEl : gate || confirmBtn;
      const target = items.includes(preferred) ? preferred : items[0] || card;
      if (canFocus(target)) target.focus();
      if (!settled && (scrollReview || fitReview) && target === messageEl) messageEl.scrollIntoView?.({ block: 'nearest' });
    }, 0);
    openModal(modal);
    card.scrollTop = 0;
    if (scrollable) messageEl.scrollTop = 0;
  });
}

function showConfirmDialog(options = {}) {
  return showSystemDialog({
    cancelLabel: 'Cancel',
    ...options
  });
}

function showAlertDialog(options = {}) {
  return showSystemDialog({
    title: options.title || 'Notice',
    message: options.message || '',
    icon: options.icon || 'ℹ️',
    confirmLabel: options.confirmLabel || 'OK',
    cancelLabel: ''
  });
}

// The guide and the editor use the same association between the section list
// and its single enclosure-wide action. The editor supplies its submit button.
function setupEnclosureSave(actions, button, summaryId, description = '') {
  actions.classList.add('settings-baseline-actions');
  const summary = document.createElement('p');
  summary.id = summaryId;
  summary.className = 'section-desc';
  summary.textContent = description;
  summary.hidden = !description;
  actions.prepend(summary);
  button?.setAttribute('aria-describedby', summary.id);
}

function setEnclosureSaveLabel(button, label) {
  const icon = document.createElement('span');
  icon.className = 'icon ph ph-floppy-disk';
  icon.setAttribute('aria-hidden', 'true');
  button.replaceChildren(icon, ` ${label}`);
}

const TerrariumUI = {
  openModal,
  closeModal,
  isModalOpen,
  renderIcon,
  renderEmptyState,
  renderErrorState,
  showConfirmDialog,
  showAlertDialog
};

if (typeof window !== 'undefined') {
  window.TerrariumUI = TerrariumUI;
  window.openModal = openModal;
  window.closeModal = closeModal;
  window.isModalOpen = isModalOpen;
  window.renderIcon = renderIcon;
  window.renderEmptyState = renderEmptyState;
  window.renderErrorState = renderErrorState;
  window.showConfirmDialog = showConfirmDialog;
  window.showAlertDialog = showAlertDialog;
}

export {
  TerrariumUI,
  setupEnclosureSave,
  setEnclosureSaveLabel,
  openModal,
  closeModal,
  isModalOpen,
  renderIcon,
  renderEmptyState,
  renderErrorState,
  showConfirmDialog,
  showAlertDialog
};
export default TerrariumUI;

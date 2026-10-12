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
  // `modal-open` is a shared body-scroll-lock marker, so it may only be cleared once no other
  // modal is still visible. #legacy-profile-modal is included here because the shared photo
  // lightbox opens *above* it (and closes first): clearing the marker then would leave the still
  // open profile modal with an unlocked body and no modal-open styling.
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

function renderEmptyState({ icon = '', title = '', message = '', cta = '', centered = false, className = '' } = {}) {
  const classes = ['empty-state', centered ? 'centered' : '', className].filter(Boolean).map(escapeAttr).join(' ');
  return `
    <div class="${classes}">
      ${icon ? `<span class="empty-state-icon">${escapeHtml(icon)}</span>` : ''}
      ${title ? `<h3>${escapeHtml(title)}</h3>` : ''}
      ${message ? `<p>${escapeHtml(message)}</p>` : ''}
      ${normalizeCta(cta)}
    </div>
  `;
}

function renderErrorState({ icon = '⚠️', title = 'Something went wrong', message = '', retry = '' } = {}) {
  return `
    <div class="error-state">
      ${icon ? `<span class="error-state-icon">${escapeHtml(icon)}</span>` : ''}
      <h3>${escapeHtml(title)}</h3>
      ${message ? `<p>${escapeHtml(message)}</p>` : ''}
      ${normalizeCta(retry)}
    </div>
  `;
}

function focusableElements(root) {
  return Array.from(root.querySelectorAll([
    'a[href]',
    'button:not([disabled]):not([hidden])',
    'input:not([disabled]):not([hidden])',
    'select:not([disabled]):not([hidden])',
    'textarea:not([disabled]):not([hidden])',
    '[tabindex]:not([tabindex="-1"]):not([hidden])'
  ].join(','))).filter(el => {
    const style = window.getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  });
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
      <div class="system-dialog-icon" id="system-dialog-icon" aria-hidden="true">⚠️</div>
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
  input.addEventListener('change', () => { confirmBtn.disabled = !input.checked; });
  return input;
}

function configureSystemDialogReview(messageEl, scrollable, reviewLabel) {
  if (scrollable) {
    // The surrounding grid keeps the title and actions outside this viewport-bounded review region.
    messageEl.style.maxBlockSize = 'calc(100dvh - (var(--space-15) * 4))';
    messageEl.style.overflowY = 'auto';
    messageEl.style.overscrollBehavior = 'contain';
    messageEl.style.paddingInlineEnd = 'var(--space-1)';
    messageEl.tabIndex = 0;
    messageEl.setAttribute('role', 'region');
    messageEl.setAttribute('aria-label', reviewLabel);
    return;
  }
  messageEl.style.maxBlockSize = '';
  messageEl.style.overflowY = '';
  messageEl.style.overscrollBehavior = '';
  messageEl.style.paddingInlineEnd = '';
  messageEl.removeAttribute('tabindex');
  messageEl.removeAttribute('role');
  messageEl.removeAttribute('aria-label');
}

function showSystemDialog({
  title = 'Confirm action',
  message = '',
  sections = [],
  scrollable = false,
  reviewLabel = 'Dialog details',
  icon = '⚠️',
  confirmLabel = 'Continue',
  cancelLabel = 'Cancel',
  variant = 'primary',
  acknowledge = null
} = {}) {
  const modal = ensureSystemDialog();
  const previousFocus = document.activeElement;
  const titleEl = modal.querySelector('#system-dialog-title');
  const messageEl = modal.querySelector('#system-dialog-message');
  const iconEl = modal.querySelector('#system-dialog-icon');
  const confirmBtn = modal.querySelector('#system-dialog-confirm');
  const cancelBtn = modal.querySelector('#system-dialog-cancel');
  const card = modal.querySelector('.system-dialog-card');

  titleEl.textContent = title;
  renderSystemDialogMessage(messageEl, message, sections);
  configureSystemDialogReview(messageEl, scrollable, reviewLabel);
  renderSystemDialogAcknowledge(messageEl, confirmBtn, acknowledge);
  iconEl.textContent = icon;
  confirmBtn.textContent = confirmLabel;
  cancelBtn.textContent = cancelLabel || 'Cancel';
  cancelBtn.hidden = !cancelLabel;
  confirmBtn.className = `btn ${variant === 'danger' ? 'danger' : 'primary'}`;
  card.dataset.variant = variant;

  return new Promise(resolve => {
    let settled = false;
    const cleanup = (result) => {
      if (settled) return;
      settled = true;
      confirmBtn.removeEventListener('click', onConfirm);
      cancelBtn.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKeydown, true);
      closeModal(modal);
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus();
      }
      resolve(result);
    };
    const onConfirm = () => { if (confirmBtn.disabled) return; cleanup(true); };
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
      if (event.key === 'Tab') {
        const focusable = focusableElements(card);
        if (focusable.length === 0) {
          event.preventDefault();
          card.focus();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };

    confirmBtn.addEventListener('click', onConfirm);
    cancelBtn.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKeydown, true);
    openModal(modal);
    setTimeout(() => (scrollable ? messageEl : confirmBtn).focus(), 0);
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

const TerrariumUI = {
  openModal,
  closeModal,
  isModalOpen,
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
  window.renderEmptyState = renderEmptyState;
  window.renderErrorState = renderErrorState;
  window.showConfirmDialog = showConfirmDialog;
  window.showAlertDialog = showAlertDialog;
}

export {
  TerrariumUI,
  openModal,
  closeModal,
  isModalOpen,
  renderEmptyState,
  renderErrorState,
  showConfirmDialog,
  showAlertDialog
};
export default TerrariumUI;

import { beforeEach, describe, expect, it, vi } from 'vitest';
import TerrariumUI from '../../public/components.js';

function loadComponents() {
  window.TerrariumUI = TerrariumUI;
  return TerrariumUI;
}

describe('public components helpers', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.body.className = '';
  });

  it('renders empty and error states with escaped content and safe CTAs', () => {
    const ui = loadComponents();

    const empty = ui.renderEmptyState({
      icon: '<leaf>',
      title: 'No <data>',
      message: 'Use "settings"',
      cta: { label: 'Open', href: 'javascript:alert(1)', onClick: 'bad-handler()' },
      centered: true,
      className: 'custom'
    });

    expect(empty).toContain('&lt;leaf&gt;');
    expect(empty).toContain('No &lt;data&gt;');
    expect(empty).toContain('Use &quot;settings&quot;');
    expect(empty).toContain('href="#"');
    expect(empty).not.toContain('javascript:');
    expect(empty).not.toContain('onclick=');
    expect(empty).toContain('empty-state centered custom');

    const error = ui.renderErrorState({
      title: 'Bad <thing>',
      message: 'Retry & recover',
      retry: { label: 'Retry', onClick: 'retryNow()' }
    });
    expect(error).toContain('Bad &lt;thing&gt;');
    expect(error).toContain('Retry &amp; recover');
    expect(error).toContain('onclick="retryNow()"');
  });

  it('opens and closes modals while maintaining body modal state', () => {
    const ui = loadComponents();
    document.body.innerHTML = `
      <div id="first" class="lightbox-modal" hidden></div>
      <div id="second" class="photo-picker-modal" hidden></div>
    `;

    expect(ui.openModal('first')).toBe(document.getElementById('first'));
    expect(ui.isModalOpen('first')).toBe(true);
    expect(document.body.classList.contains('modal-open')).toBe(true);

    ui.openModal(document.getElementById('second'));
    ui.closeModal('first');
    expect(document.body.classList.contains('modal-open')).toBe(true);

    ui.closeModal('second');
    expect(ui.isModalOpen('second')).toBe(false);
    expect(document.body.classList.contains('modal-open')).toBe(false);
    expect(ui.openModal('missing')).toBeNull();
    expect(ui.closeModal('missing')).toBeNull();
  });

  it('escapes a null/undefined title without throwing (escapeHtml null-safety)', () => {
    const ui = loadComponents();
    const error = ui.renderErrorState({ title: null });
    expect(error).toContain('<h3></h3>');
    expect(ui.renderErrorState()).toContain('Something went wrong');
  });

  it('accepts CTAs as a plain string and renders the default empty/error copy', () => {
    const ui = loadComponents();
    expect(ui.renderEmptyState({ cta: 'Just text <b>' })).toContain('Just text &lt;b&gt;');
    const bare = ui.renderEmptyState();
    expect(bare).toContain('empty-state');
    expect(bare).not.toContain('centered');
  });

  it('accepts a variety of CTA hrefs, validating scheme and building anchor/button tags', () => {
    const ui = loadComponents();

    expect(ui.renderEmptyState({ cta: { label: 'Go', href: 'https://example.com' } })).toContain('href="https://example.com"');
    expect(ui.renderEmptyState({ cta: { label: 'Go', href: 'mailto:a@b.com' } })).toContain('href="mailto:a@b.com"');
    expect(ui.renderEmptyState({ cta: { label: 'Go', href: '/relative/path' } })).toContain('href="/relative/path"');
    expect(ui.renderEmptyState({ cta: { label: 'Go', href: '#anchor' } })).toContain('href="#anchor"');

    // No href -> renders a <button>, exercising id/type/className branches.
    const buttonCta = ui.renderEmptyState({
      cta: { label: 'Click', id: 'my-cta', className: 'btn primary', type: 'submit', onClick: 'doThing()' }
    });
    expect(buttonCta).toContain('<button');
    expect(buttonCta).toContain('id="my-cta"');
    expect(buttonCta).toContain('type="submit"');
    expect(buttonCta).toContain('class="btn primary"');
    expect(buttonCta).toContain('onclick="doThing()"');

    // Default button class when none provided.
    expect(ui.renderEmptyState({ cta: { label: 'Click' } })).toContain('class="btn secondary"');

    // Invalid onClick handler text is stripped rather than rendered.
    const badHandler = ui.renderEmptyState({ cta: { label: 'Click', onClick: 'not valid js!!' } });
    expect(badHandler).not.toContain('onclick=');
  });

  it('opens/closes/checks modals passed as elements rather than id strings', () => {
    const ui = loadComponents();
    document.body.innerHTML = '<div id="third" class="benchmark-modal" hidden></div>';
    const el = document.getElementById('third');

    expect(ui.openModal(el)).toBe(el);
    expect(ui.isModalOpen(el)).toBe(true);
    expect(ui.closeModal(el)).toBe(el);
    expect(ui.isModalOpen(el)).toBe(false);
  });

  it('resolves confirm and alert dialogs and restores focus', async () => {
    const ui = loadComponents();
    document.body.innerHTML = '<button id="before">Before</button>';
    const before = document.getElementById('before');
    before.focus();

    const confirmPromise = ui.showConfirmDialog({
      title: 'Delete?',
      message: 'This cannot be undone.',
      confirmLabel: 'Delete',
      variant: 'danger'
    });
    const modal = document.getElementById('system-dialog-modal');
    expect(modal.hidden).toBe(false);
    expect(modal.querySelector('#system-dialog-title').textContent).toBe('Delete?');
    expect(modal.querySelector('#system-dialog-confirm').className).toBe('btn danger');
    modal.querySelector('#system-dialog-confirm').click();
    await expect(confirmPromise).resolves.toBe(true);
    expect(modal.hidden).toBe(true);
    expect(document.activeElement).toBe(before);

    const alertPromise = ui.showAlertDialog({ message: 'Saved' });
    document.getElementById('system-dialog-confirm').click();
    await expect(alertPromise).resolves.toBe(true);
  });

  it('renders structured scrollable review content with a fixed action row', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog({
      title: 'Review notice',
      sections: [
        { heading: 'What stays local', body: 'Photos stay local.' },
        { heading: 'Withdrawing consent', body: 'You can withdraw at any time.' }
      ],
      scrollable: true,
      reviewLabel: 'Notice review',
      confirmLabel: 'Accept notice'
    });
    const modal = document.getElementById('system-dialog-modal');
    const card = modal.querySelector('.system-dialog-card');
    const message = modal.querySelector('#system-dialog-message');

    expect(message.getAttribute('tabindex')).toBe('0');
    expect(message.getAttribute('role')).toBe('region');
    expect(message.getAttribute('aria-label')).toBe('Notice review');
    expect(message.querySelectorAll('section')).toHaveLength(2);
    expect(Array.from(message.querySelectorAll('h4')).map(heading => heading.textContent)).toEqual([
      'What stays local',
      'Withdrawing consent'
    ]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(message);

    modal.querySelector('#system-dialog-confirm').click();
    await expect(confirmPromise).resolves.toBe(true);
  });

  it('starts each fitted review at the beginning and restores ordinary dialogs on reuse', async () => {
    const ui = loadComponents();
    const options = { actionReview: true, scrollable: true, fitReview: true, reviewLabel: 'Draft warning', cancelLabel: 'Keep editing' };
    const first = ui.showConfirmDialog({ ...options, message: 'First warning' });
    const card = document.querySelector('.system-dialog-card');
    const message = document.getElementById('system-dialog-message');
    const cancel = document.getElementById('system-dialog-cancel');
    expect(card.classList.contains('fit-review')).toBe(true);
    expect(message.getAttribute('aria-label')).toBe('Draft warning');
    // Simulate retained offsets. Browser tests exercise real key scrolling.
    card.scrollTop = 45; message.scrollTop = 150;
    cancel.click(); await expect(first).resolves.toBe(false);
    const next = ui.showConfirmDialog({ ...options, message: 'Second warning' });
    const nextMessage = document.getElementById('system-dialog-message');
    expect(message.isConnected).toBe(false);
    expect([card.scrollTop, nextMessage.scrollTop]).toEqual([0, 0]);
    expect(nextMessage.textContent).toBe('Second warning');
    cancel.click(); await next;
    const alert = ui.showAlertDialog({ title: 'Empty notice', message: '' });
    expect(card.classList.contains('fit-review')).toBe(false);
    expect(nextMessage.textContent).toBe('');
    expect(nextMessage.hasAttribute('aria-label')).toBe(false);
    expect(nextMessage.hasAttribute('role')).toBe(false);
    expect(nextMessage.hasAttribute('tabindex')).toBe(false);
    const confirm = document.getElementById('system-dialog-confirm');
    await vi.waitFor(() => expect(document.activeElement).toBe(confirm));
    confirm.click(); await alert;
  });

  it('resolves false when the Cancel button is clicked', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog({ message: 'Delete?' });
    document.getElementById('system-dialog-cancel').click();
    await expect(confirmPromise).resolves.toBe(false);
  });

  it('ignores a second cleanup call once the dialog has already settled', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog({ message: 'Delete?' });
    const confirmBtn = document.getElementById('system-dialog-confirm');
    confirmBtn.click();
    // Second click after resolution should be a no-op (covers the `settled` guard).
    confirmBtn.click();
    await expect(confirmPromise).resolves.toBe(true);
  });

  it('does not attempt to restore focus when the previously focused element cannot be focused', async () => {
    const ui = loadComponents();
    document.body.innerHTML = '';
    // document.activeElement defaults to <body>, which is focusable; simulate a case with
    // no meaningfully focusable previous element by removing focus capability from body.
    document.body.focus = undefined;
    const confirmPromise = ui.showConfirmDialog({ message: 'Delete?' });
    document.getElementById('system-dialog-confirm').click();
    await expect(confirmPromise).resolves.toBe(true);
  });

  it('resolves false via Escape when a cancel option exists', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog({ message: 'Delete?' });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await expect(confirmPromise).resolves.toBe(false);
  });

  it('resolves true via Escape when there is no cancel option (alert)', async () => {
    const ui = loadComponents();
    const alertPromise = ui.showAlertDialog({ message: 'Saved' });
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await expect(alertPromise).resolves.toBe(true);
  });

  it('resolves false when clicking the modal backdrop with a cancel option', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog({ message: 'Delete?' });
    const modal = document.getElementById('system-dialog-modal');
    modal.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await expect(confirmPromise).resolves.toBe(false);
  });

  it('ignores backdrop clicks when there is no cancel option', async () => {
    const ui = loadComponents();
    const alertPromise = ui.showAlertDialog({ message: 'Saved' });
    const modal = document.getElementById('system-dialog-modal');
    modal.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    // Backdrop click should be a no-op for alerts (no cancel option); resolve via confirm.
    document.getElementById('system-dialog-confirm').click();
    await expect(alertPromise).resolves.toBe(true);
  });

  it('traps Tab focus within the dialog card, wrapping forward and backward', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog({ message: 'Delete?' });
    const modal = document.getElementById('system-dialog-modal');
    const cancelBtn = modal.querySelector('#system-dialog-cancel');
    const confirmBtn = modal.querySelector('#system-dialog-confirm');

    // Tab forward from the first focusable element mid-sequence is a no-op (no wrap needed).
    cancelBtn.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(cancelBtn);

    // A non-Tab, non-Escape key is ignored entirely.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(cancelBtn);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(confirmBtn);

    confirmBtn.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(cancelBtn);

    confirmBtn.click();
    await expect(confirmPromise).resolves.toBe(true);
  });

  it('moves focus to the dialog card when it has no focusable elements', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog({ message: 'Delete?', cancelLabel: '' });
    const modal = document.getElementById('system-dialog-modal');
    const card = modal.querySelector('.system-dialog-card');
    // Only the confirm button remains focusable; hide it to exercise the empty-focusable branch.
    modal.querySelector('#system-dialog-confirm').hidden = true;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(card);

    modal.querySelector('#system-dialog-confirm').hidden = false;
    modal.querySelector('#system-dialog-confirm').click();
    await expect(confirmPromise).resolves.toBe(true);
  });

  it('applies default title/message/icon/labels when called with no options', async () => {
    const ui = loadComponents();
    const confirmPromise = ui.showConfirmDialog();
    const modal = document.getElementById('system-dialog-modal');
    expect(modal.querySelector('#system-dialog-title').textContent).toBe('Confirm action');
    expect(modal.querySelector('#system-dialog-message').textContent).toBe('');
    expect(modal.querySelector('#system-dialog-icon [data-icon]').getAttribute('data-icon')).toBe('warning');
    expect(modal.querySelector('#system-dialog-confirm').textContent).toBe('Continue');
    modal.querySelector('#system-dialog-confirm').click();
    await expect(confirmPromise).resolves.toBe(true);

    const alertPromise = ui.showAlertDialog();
    expect(modal.querySelector('#system-dialog-title').textContent).toBe('Notice');
    document.getElementById('system-dialog-confirm').click();
    await expect(alertPromise).resolves.toBe(true);
  });

  it('focuses the confirm button asynchronously after opening', async () => {
    const ui = loadComponents();
    document.body.innerHTML = '<button id="before">Before</button>';
    const confirmPromise = ui.showConfirmDialog({ message: 'Delete?' });
    // Allow the dialog's setTimeout(0) focus callback to run.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(document.getElementById('system-dialog-confirm'));
    document.getElementById('system-dialog-confirm').click();
    await expect(confirmPromise).resolves.toBe(true);
  });

  it('falls back to a default CTA label and skips the empty error icon when explicitly blank', () => {
    const ui = loadComponents();
    expect(ui.renderEmptyState({ cta: { href: '/x' } })).toContain('>Continue</a>');
    const error = ui.renderErrorState({ icon: '', message: 'Oops' });
    expect(error).not.toContain('error-state-icon');
  });

  it('renders custom SVG icons, Phosphor glyphs, and escaped plain text fallbacks via renderIcon', () => {
    const ui = loadComponents();
    expect(ui.renderIcon('')).toBe('');
    expect(ui.renderIcon(null)).toBe('');
    expect(ui.renderIcon('🦎', { className: 'extra' })).toContain('icon-custom icon-residents extra');
    expect(ui.renderIcon('ph-robot')).toContain('ph ph-robot');
    expect(ui.renderIcon('🤖')).toContain('ph ph-robot');
    expect(ui.renderIcon('unknown-<token>')).toBe('unknown-&lt;token&gt;');
  });

  it('renders the approved Keeper sprout at exact 8x proportions using the shared custom-icon system', () => {
    document.body.innerHTML = loadComponents().renderIcon('keeper-ai');
    const icon = document.querySelector('[data-icon="keeper-ai"]'), svg = icon.querySelector('svg');
    expect(icon.className).toBe('icon icon-custom icon-keeper-ai');
    expect(icon.hasAttribute('style')).toBe(false);
    expect(icon.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('viewBox')).toBe('0 0 256 256');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('focusable')).toBe('false');
    expect(svg.querySelector('g').getAttribute('transform')).toBe('scale(8)');
    expect(svg.querySelector('g').getAttribute('stroke-width')).toBe('2');
    expect([...svg.querySelectorAll('path')].map(path => path.getAttribute('d'))).toEqual([
      'M16 12C10 13 6 10 5 5c6-1 10 2 11 7Zm0 0c0-5 4-8 11-8-1 6-5 9-11 8Z',
      'M16 12v3',
      'M6.5 22c0-4.4 3.7-7 9.5-7s9.5 2.6 9.5 7-3.7 7-9.5 7-9.5-2.6-9.5-7Z',
      'M13.5 24c1.2 1.4 3.8 1.4 5 0'
    ]);
    expect([...svg.querySelectorAll('circle')].map(eye => ['cx', 'cy', 'r', 'fill', 'stroke'].map(attr => eye.getAttribute(attr)))).toEqual([
      ['12', '21.5', '1', 'currentColor', 'none'], ['20', '21.5', '1', 'currentColor', 'none']
    ]);
    expect(svg.querySelectorAll('title, text, [tabindex], [href]')).toHaveLength(0);
  });
});

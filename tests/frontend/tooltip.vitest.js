import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function setRect(el, rect = {}) {
  const top = rect.top ?? 0;
  const left = rect.left ?? 0;
  const width = rect.width ?? 100;
  const height = rect.height ?? 40;
  const right = rect.right ?? (left + width);
  const bottom = rect.bottom ?? (top + height);
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ top, left, width, height, right, bottom })
  });
  return el;
}

function pointer(type, pointerType) {
  const event = new Event(type, { bubbles: true });
  event.pointerType = pointerType;
  return event;
}

describe('core/tooltip', () => {
  let tooltipModule;
  let doc;
  let win;

  beforeEach(async () => {
    vi.resetModules();
    // A per-test document/window keeps capture listeners (and the module's singleton state)
    // isolated: `stopImmediatePropagation` means a stale listener from a previous test could
    // otherwise consume the event before the current test's module sees it.
    doc = document.implementation.createHTMLDocument('tooltip-test');
    win = new EventTarget();
    win.innerWidth = 1024;
    win.innerHeight = 768;
    win.requestAnimationFrame = run => setTimeout(run, 0);
    tooltipModule = await import('../../public/app/core/tooltip.js');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeTrigger(text, rect = { top: 100, left: 100, width: 80, height: 30 }) {
    const button = doc.createElement('button');
    button.setAttribute('data-tooltip', text);
    setRect(button, rect);
    doc.body.appendChild(button);
    return button;
  }

  describe('init idempotency and custom deps', () => {
    it('registers event listeners once and keeps the first context', async () => {
      const addEventListenerSpy = vi.spyOn(doc, 'addEventListener');
      const winAddEventListenerSpy = vi.spyOn(win, 'addEventListener');

      const ctx1 = { deps: { document: doc, window: win } };
      const res1 = tooltipModule.init(ctx1);
      expect(res1).toBe(ctx1);

      const docCallCount = addEventListenerSpy.mock.calls.length;
      const winCallCount = winAddEventListenerSpy.mock.calls.length;
      expect(docCallCount).toBeGreaterThan(0);

      // Second call must no-op without re-attaching listeners or adopting a new context.
      const res2 = tooltipModule.init({ deps: { document: {}, window: {} } });
      expect(res2).toBe(ctx1);
      expect(addEventListenerSpy.mock.calls.length).toBe(docCallCount);
      expect(winAddEventListenerSpy.mock.calls.length).toBe(winCallCount);
    });

    it('handles initialization when window or document is missing', async () => {
      vi.resetModules();
      const freshModule = await import('../../public/app/core/tooltip.js');
      const ctx = { deps: { document: null, window: null } };
      expect(() => freshModule.init(ctx)).not.toThrow();
    });

    it('registers visualViewport resize and scroll listeners when visualViewport is present', async () => {
      vi.resetModules();
      const mockVisualViewport = {
        offsetTop: 0,
        offsetLeft: 0,
        width: 1024,
        height: 768,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      };
      const customWin = { addEventListener: vi.fn(), visualViewport: mockVisualViewport };
      const customDoc = { addEventListener: vi.fn() };
      const freshModule = await import('../../public/app/core/tooltip.js');
      freshModule.init({ deps: { document: customDoc, window: customWin } });
      expect(mockVisualViewport.addEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
      expect(mockVisualViewport.addEventListener).toHaveBeenCalledWith('scroll', expect.any(Function));
    });
  });

  describe('single tooltip node and textContent-only rendering', () => {
    it('creates exactly one tooltip node with role="tooltip", arrow and text elements', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('First tooltip text', { top: 100, left: 100, width: 100, height: 40 });

      tooltipModule.showTooltipFor(button);

      const tooltips = doc.querySelectorAll('.tooltip');
      expect(tooltips).toHaveLength(1);
      const tooltip = tooltips[0];
      expect(tooltip.getAttribute('role')).toBe('tooltip');
      expect(tooltip.id).toMatch(/^tooltip-\d+$/);

      const arrow = tooltip.querySelector('.tooltip__arrow');
      expect(arrow).not.toBeNull();
      expect(arrow.getAttribute('aria-hidden')).toBe('true');

      const textNode = tooltip.querySelector('.tooltip__text');
      expect(textNode).not.toBeNull();
      expect(textNode.textContent).toBe('First tooltip text');
    });

    it('reuses the same tooltip node across different triggers', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const btn1 = makeTrigger('First description', { top: 100, left: 100, width: 80, height: 30 });
      const btn2 = makeTrigger('Second description', { top: 200, left: 100, width: 80, height: 30 });

      tooltipModule.showTooltipFor(btn1);
      const node1 = doc.querySelector('.tooltip');
      const id1 = node1.id;

      tooltipModule.showTooltipFor(btn2);
      const tooltips = doc.querySelectorAll('.tooltip');
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toBe(node1);
      expect(tooltips[0].id).toBe(id1);
      expect(tooltips[0].querySelector('.tooltip__text').textContent).toBe('Second description');
    });

    it('sets description via textContent only and does not parse HTML markup', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const malicious = '<strong id="injected-tag">Markup</strong> &amp; <script>alert(1)</script>';
      const button = makeTrigger(malicious);

      tooltipModule.showTooltipFor(button);

      const textEl = doc.querySelector('.tooltip__text');
      expect(textEl.textContent).toBe(malicious);
      expect(doc.getElementById('injected-tag')).toBeNull();
      expect(textEl.children).toHaveLength(0);
    });
  });

  describe('host selection and viewport-fixed placement', () => {
    it('always parents the tooltip on document.body for a normal trigger', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Body host');

      tooltipModule.showTooltipFor(button);
      expect(doc.querySelector('.tooltip').parentElement).toBe(doc.body);
    });

    it('parents the tooltip on document.body even when the trigger is inside an aria-modal dialog', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const modal = doc.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      doc.body.appendChild(modal);

      const button = doc.createElement('button');
      button.setAttribute('data-tooltip', 'Inside modal');
      setRect(button, { top: 100, left: 100, width: 80, height: 30 });
      modal.appendChild(button);

      tooltipModule.showTooltipFor(button);
      expect(doc.querySelector('.tooltip').parentElement).toBe(doc.body);
    });

    it('keeps placement coordinates viewport-correct for a modal-card trigger with filter/transform/overflow', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });

      // A modal card that would create a containing block (filter/transform) and clip children.
      const card = doc.createElement('div');
      card.style.position = 'absolute';
      card.style.top = '120px';
      card.style.left = '200px';
      card.style.filter = 'blur(1px)';
      card.style.transform = 'translateZ(0)';
      card.style.overflow = 'hidden';
      doc.body.appendChild(card);

      const button = doc.createElement('button');
      button.setAttribute('data-tooltip', 'Modal card placement');
      // Stubbed viewport coordinates: the modal card origin must not offset them.
      setRect(button, { top: 300, left: 400, width: 100, height: 40 });
      card.appendChild(button);

      tooltipModule.showTooltipFor(button);
      const tooltip = doc.querySelector('.tooltip');

      // Body hosting cannot inherit the card's containing block or clip.
      expect(tooltip.parentElement).toBe(doc.body);
      // top = 300 - gap(8) - tooltipHeight(0) = 292; left = triggerCenterX(450) - 0 = 450.
      expect(tooltip.style.top).toBe('292px');
      expect(tooltip.style.left).toBe('450px');
      expect(tooltip.getAttribute('data-placement')).toBe('top');
    });
  });

  describe('showTooltipFor, hideTooltip, and isTooltipOpen state transitions', () => {
    it('updates visibility state and attributes on show and hide', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      expect(tooltipModule.isTooltipOpen()).toBe(false);

      const button = makeTrigger('State test', { top: 200, left: 200, width: 100, height: 40 });
      tooltipModule.showTooltipFor(button);
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      const tooltip = doc.querySelector('.tooltip');
      expect(tooltip.hidden).toBe(false);
      expect(tooltip.getAttribute('data-visible')).toBe('true');
      expect(tooltip.getAttribute('data-placement')).toBeDefined();

      tooltipModule.hideTooltip();
      expect(tooltipModule.isTooltipOpen()).toBe(false);
      expect(tooltip.hidden).toBe(true);
      expect(tooltip.hasAttribute('data-visible')).toBe(false);
    });

    it('ignores invalid triggers or triggers with empty data-tooltip', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      tooltipModule.showTooltipFor(null);
      expect(tooltipModule.isTooltipOpen()).toBe(false);

      tooltipModule.showTooltipFor({});
      expect(tooltipModule.isTooltipOpen()).toBe(false);

      const emptyBtn = doc.createElement('button');
      emptyBtn.setAttribute('data-tooltip', '   ');
      tooltipModule.showTooltipFor(emptyBtn);
      expect(tooltipModule.isTooltipOpen()).toBe(false);

      const noAttrBtn = doc.createElement('button');
      tooltipModule.showTooltipFor(noAttrBtn);
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('removes a native title attribute when the migrated tooltip is shown', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Migrated trigger');
      button.setAttribute('title', 'Native duplicate');
      expect(button.getAttribute('title')).toBe('Native duplicate');

      tooltipModule.showTooltipFor(button);
      expect(button.hasAttribute('title')).toBe(false);
    });
  });

  describe('aria-describedby snapshot and restore', () => {
    it('attaches tooltip ID and removes aria-describedby when trigger had none', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Aria test');
      expect(button.hasAttribute('aria-describedby')).toBe(false);

      tooltipModule.showTooltipFor(button);
      const tooltip = doc.querySelector('.tooltip');
      expect(button.getAttribute('aria-describedby')).toBe(tooltip.id);

      tooltipModule.hideTooltip();
      expect(button.hasAttribute('aria-describedby')).toBe(false);
    });

    it('preserves and restores existing aria-describedby tokens across repeated cycles', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Aria preserved test');
      button.setAttribute('aria-describedby', 'external-help extra-note');
      const initialDescribedBy = button.getAttribute('aria-describedby');

      tooltipModule.showTooltipFor(button);
      const tooltip = doc.querySelector('.tooltip');
      expect(button.getAttribute('aria-describedby')).toBe(`external-help extra-note ${tooltip.id}`);

      tooltipModule.hideTooltip();
      expect(button.getAttribute('aria-describedby')).toBe(initialDescribedBy);

      // Second cycle: tokens must not duplicate or leak.
      tooltipModule.showTooltipFor(button);
      expect(button.getAttribute('aria-describedby')).toBe(`external-help extra-note ${tooltip.id}`);

      tooltipModule.hideTooltip();
      expect(button.getAttribute('aria-describedby')).toBe(initialDescribedBy);
    });

    it('restores previous trigger describedby when switching to another trigger', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const btn1 = makeTrigger('First');
      btn1.setAttribute('aria-describedby', 'custom-1');
      const btn2 = makeTrigger('Second', { top: 200, left: 100, width: 80, height: 30 });

      tooltipModule.showTooltipFor(btn1);
      const tooltip = doc.querySelector('.tooltip');
      expect(btn1.getAttribute('aria-describedby')).toBe(`custom-1 ${tooltip.id}`);

      tooltipModule.showTooltipFor(btn2);
      expect(btn1.getAttribute('aria-describedby')).toBe('custom-1');
      expect(btn2.getAttribute('aria-describedby')).toBe(tooltip.id);
    });

    it('does not re-add the tooltip id when the trigger already carries it', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Duplicate token check');

      tooltipModule.showTooltipFor(button);
      const tooltip = doc.querySelector('.tooltip');
      button.setAttribute('aria-describedby', `existing ${tooltip.id}`);
      tooltipModule.showTooltipFor(button);

      const tokens = button.getAttribute('aria-describedby').split(' ');
      expect(tokens.filter(token => token === tooltip.id)).toHaveLength(1);
    });
  });

  describe('keyboard interaction and Escape dismissal', () => {
    it('dismisses open tooltip when Escape is pressed', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Dismiss with Escape');

      tooltipModule.showTooltipFor(button);
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('dismisses when Esc key alias is used', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Dismiss with Esc');

      tooltipModule.showTooltipFor(button);
      doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Esc', bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('ignores other key presses like Enter or Space', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Stay open on Enter');

      tooltipModule.showTooltipFor(button);
      doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(true);
    });

    it('consumes Escape so a later capture listener does not receive it while open', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const laterListener = vi.fn();
      doc.addEventListener('keydown', laterListener, true);

      const button = makeTrigger('Escape consumed');
      tooltipModule.showTooltipFor(button);

      const escapeWhileOpen = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      doc.dispatchEvent(escapeWhileOpen);
      expect(tooltipModule.isTooltipOpen()).toBe(false);
      expect(escapeWhileOpen.defaultPrevented).toBe(true);
      expect(laterListener).not.toHaveBeenCalled();

      // With no tooltip open the Escape must reach the later listener untouched.
      const escapeWhileClosed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      doc.dispatchEvent(escapeWhileClosed);
      expect(laterListener).toHaveBeenCalledTimes(1);
      expect(escapeWhileClosed.defaultPrevented).toBe(false);
    });
  });

  describe('outside press dismissal', () => {
    it('dismisses tooltip when pointerdown occurs outside trigger and tooltip', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Click outside');
      const outsideDiv = doc.createElement('div');
      doc.body.appendChild(outsideDiv);

      tooltipModule.showTooltipFor(button);
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      outsideDiv.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('does not dismiss when pointerdown occurs inside the trigger', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Inside trigger');
      const innerSpan = doc.createElement('span');
      button.appendChild(innerSpan);

      tooltipModule.showTooltipFor(button);
      innerSpan.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(true);
    });
  });

  describe('pointerover and pointerout mouse vs touch', () => {
    it('ignores pointerover with pointerType="touch"', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Ignore touch hover');

      button.dispatchEvent(pointer('pointerover', 'touch'));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('shows tooltip on mouse pointerover and hides on mouse pointerout', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Mouse hover');

      button.dispatchEvent(pointer('pointerover', 'mouse'));
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      button.dispatchEvent(pointer('pointerout', 'mouse'));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('ignores pointerout with pointerType="touch"', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Mouse then touch out');

      button.dispatchEvent(pointer('pointerover', 'mouse'));
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      button.dispatchEvent(pointer('pointerout', 'touch'));
      expect(tooltipModule.isTooltipOpen()).toBe(true);
    });

    it('does not hide on pointerout when moving into a child of the trigger', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Child hover');
      const icon = doc.createElement('span');
      button.appendChild(icon);

      button.dispatchEvent(pointer('pointerover', 'mouse'));
      const mouseOutToChild = pointer('pointerout', 'mouse');
      Object.defineProperty(mouseOutToChild, 'relatedTarget', { value: icon });
      button.dispatchEvent(mouseOutToChild);
      expect(tooltipModule.isTooltipOpen()).toBe(true);
    });
  });

  describe('focus hold logic', () => {
    it('shows tooltip on focusin and hides on focusout', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Keyboard focus');

      button.dispatchEvent(new Event('focusin', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      button.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('keeps tooltip open on pointerout when focus is still holding it', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Focus holds pointerout');

      button.dispatchEvent(new Event('focusin', { bubbles: true }));
      button.dispatchEvent(pointer('pointerover', 'mouse'));

      button.dispatchEvent(pointer('pointerout', 'mouse'));
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      button.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('keeps tooltip open on focusout when pointer is still inside', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Pointer holds focusout');

      button.dispatchEvent(pointer('pointerover', 'mouse'));
      button.dispatchEvent(new Event('focusin', { bubbles: true }));

      button.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      button.dispatchEvent(pointer('pointerout', 'mouse'));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('does not hide on focusout when moving into a child inside the trigger', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Child focusout');
      const inner = doc.createElement('span');
      button.appendChild(inner);

      button.dispatchEvent(new Event('focusin', { bubbles: true }));
      const focusOutToChild = new Event('focusout', { bubbles: true });
      Object.defineProperty(focusOutToChild, 'relatedTarget', { value: inner });
      button.dispatchEvent(focusOutToChild);
      expect(tooltipModule.isTooltipOpen()).toBe(true);
    });

    it('regression: an outside press clears the focus hold so the next hover hides on pointerout', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const a = makeTrigger('Trigger A');
      const b = makeTrigger('Trigger B', { top: 200, left: 100, width: 80, height: 30 });
      const outside = doc.createElement('div');
      doc.body.appendChild(outside);

      // Hover A, then click it so focus lands and holds the tooltip open.
      a.dispatchEvent(pointer('pointerover', 'mouse'));
      a.dispatchEvent(new Event('focusin', { bubbles: true }));
      a.dispatchEvent(new Event('click', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      // An outside press dismisses and must reset the hold flags.
      outside.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(false);

      // Hover B then leave: the stale hold must not keep B's tooltip parked open.
      b.dispatchEvent(pointer('pointerover', 'mouse'));
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      b.dispatchEvent(pointer('pointerout', 'mouse'));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });
  });

  describe('touch toggle interactions', () => {
    it('handles click on toggle trigger when already open and pointerType is not touch', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const helpBtn = doc.createElement('button');
      helpBtn.setAttribute('data-tooltip', 'Toggle help');
      helpBtn.setAttribute('data-tooltip-touch', 'toggle');
      setRect(helpBtn, { top: 100, left: 100, width: 44, height: 44 });
      doc.body.appendChild(helpBtn);

      helpBtn.dispatchEvent(pointer('pointerdown', 'touch'));
      helpBtn.dispatchEvent(new Event('click', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      // Mouse pointerdown followed by click while open keeps it open.
      helpBtn.dispatchEvent(pointer('pointerdown', 'mouse'));
      helpBtn.dispatchEvent(new Event('click', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(true);
    });

    it('toggles open and closed via tap on data-tooltip-touch="toggle"', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const helpBtn = doc.createElement('button');
      helpBtn.setAttribute('data-tooltip', 'Help explanation');
      helpBtn.setAttribute('data-tooltip-touch', 'toggle');
      setRect(helpBtn, { top: 100, left: 100, width: 44, height: 44 });
      doc.body.appendChild(helpBtn);

      // Touch tap focuses just before click; the focusin must not open on its own.
      helpBtn.dispatchEvent(pointer('pointerdown', 'touch'));
      helpBtn.dispatchEvent(new Event('focusin', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(false);

      helpBtn.dispatchEvent(new Event('click', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      helpBtn.dispatchEvent(pointer('pointerdown', 'touch'));
      helpBtn.dispatchEvent(new Event('click', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('does not toggle closed on click when trigger lacks data-tooltip-touch="toggle"', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const regularBtn = makeTrigger('Normal button', { top: 100, left: 100, width: 100, height: 40 });

      tooltipModule.showTooltipFor(regularBtn);
      regularBtn.dispatchEvent(new Event('click', { bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(true);
    });
  });

  describe('reposition, viewport departure, and detached triggers', () => {
    it('positions tooltip using visualViewport metrics when visualViewport is active', () => {
      win.visualViewport = {
        offsetTop: 10,
        offsetLeft: 20,
        width: 800,
        height: 600,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      };
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Visual viewport test', { top: 200, left: 200, width: 100, height: 40 });

      tooltipModule.showTooltipFor(button);
      const tooltip = doc.querySelector('.tooltip');
      expect(tooltip).not.toBeNull();
      expect(tooltip.style.top).toBeDefined();
    });

    it('hides on the next reposition when the trigger is no longer connected', async () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Detached trigger', { top: 100, left: 100, width: 80, height: 30 });

      tooltipModule.showTooltipFor(button);
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      button.remove();
      expect(button.isConnected).toBe(false);

      doc.dispatchEvent(new Event('scroll'));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('handles rectIntersectsViewport when trigger exits through all edges', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Boundary test');

      setRect(button, { top: 900, left: 100, width: 50, height: 50 });
      tooltipModule.showTooltipFor(button);
      expect(tooltipModule.isTooltipOpen()).toBe(false);

      setRect(button, { top: 100, left: -100, width: 50, height: 50 });
      tooltipModule.showTooltipFor(button);
      expect(tooltipModule.isTooltipOpen()).toBe(false);

      setRect(button, { top: 100, left: 1200, width: 50, height: 50 });
      tooltipModule.showTooltipFor(button);
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('handles hideTooltip when no tooltip node was ever created', () => {
      expect(() => tooltipModule.hideTooltip()).not.toThrow();
    });

    it('safely handles non-node events and non-trigger elements', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Safe events');
      doc.dispatchEvent(new Event('scroll'));
      doc.dispatchEvent(new Event('scroll'));

      const plainDiv = doc.createElement('div');
      doc.body.appendChild(plainDiv);
      plainDiv.dispatchEvent(new Event('click', { bubbles: true }));

      const otherBtn = makeTrigger('Other', { top: 300, left: 100, width: 80, height: 30 });
      otherBtn.dispatchEvent(pointer('pointerout', 'mouse'));
      otherBtn.dispatchEvent(new Event('focusout', { bubbles: true }));

      doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(tooltipModule.isTooltipOpen()).toBe(false);

      tooltipModule.showTooltipFor(button);
      expect(tooltipModule.isTooltipOpen()).toBe(true);
      const pointerDown = new Event('pointerdown', { bubbles: true });
      Object.defineProperty(pointerDown, 'target', { value: null });
      doc.dispatchEvent(pointerDown);
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('keeps relatedTarget-inside-trigger pointerout and focusout from hiding', () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const container = doc.createElement('div');
      container.setAttribute('data-tooltip', 'Parent trigger');
      const child = doc.createElement('span');
      container.appendChild(child);
      setRect(container, { top: 100, left: 100, width: 100, height: 40 });
      doc.body.appendChild(container);

      tooltipModule.showTooltipFor(container);
      const pointerOut = pointer('pointerout', 'mouse');
      Object.defineProperty(pointerOut, 'relatedTarget', { value: child });
      container.dispatchEvent(pointerOut);
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      const focusOut = new Event('focusout', { bubbles: true });
      Object.defineProperty(focusOut, 'relatedTarget', { value: child });
      container.dispatchEvent(focusOut);
      expect(tooltipModule.isTooltipOpen()).toBe(true);
    });

    it('repositions tooltip on scroll event', async () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Scroll test', { top: 200, left: 200, width: 100, height: 40 });

      tooltipModule.showTooltipFor(button);
      const tooltip = doc.querySelector('.tooltip');
      const initialTop = tooltip.style.top;

      setRect(button, { top: 300, left: 200, width: 100, height: 40 });
      doc.dispatchEvent(new Event('scroll'));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(tooltip.style.top).not.toBe(initialTop);
    });

    it('hides tooltip when trigger scrolls out of viewport', async () => {
      tooltipModule.init({ deps: { document: doc, window: win } });
      const button = makeTrigger('Exit viewport');

      tooltipModule.showTooltipFor(button);
      expect(tooltipModule.isTooltipOpen()).toBe(true);

      setRect(button, { top: -100, left: 100, width: 80, height: 30 });
      win.dispatchEvent(new Event('resize'));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(tooltipModule.isTooltipOpen()).toBe(false);
    });

    it('uses fallback setTimeout when requestAnimationFrame is unavailable', async () => {
      vi.resetModules();
      const customWin = {
        addEventListener: vi.fn(),
        innerWidth: 1024,
        innerHeight: 768,
        setTimeout: (fn, ms) => setTimeout(fn, ms)
      };
      const freshModule = await import('../../public/app/core/tooltip.js');
      freshModule.init({ deps: { document: doc, window: customWin } });
      const button = makeTrigger('Fallback timer');

      freshModule.showTooltipFor(button);
      expect(freshModule.isTooltipOpen()).toBe(true);

      doc.dispatchEvent(new Event('scroll'));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(freshModule.isTooltipOpen()).toBe(true);
    });
  });
});

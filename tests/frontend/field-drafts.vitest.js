import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindFieldDrafts,
  hasUnsavedDrafts,
  releaseFieldDrafts,
  markFieldDraftsClean,
  resolveDraftPolicy,
  draftDetails,
  fieldRole
} from '../../public/app/core/field-drafts.js';
import { installUnloadGuard, consumeLastUnloadBlock } from '../../public/app/core/unload-guard.js';

describe('field-drafts (#969 explicit draft ownership)', () => {
  let unbind;
  let uninstallGuard;

  const bind = ({ rendered = () => true } = {}) => {
    unbind?.();
    unbind = bindFieldDrafts({ doc: document, win: window, rendered });
    return unbind;
  };

  beforeEach(() => {
    document.body.innerHTML = '';
    document.body.removeAttribute('data-draft-policy');
    sessionStorage.clear();
  });

  afterEach(() => {
    unbind?.();
    unbind = null;
    uninstallGuard?.();
    uninstallGuard = null;
    document.body.innerHTML = '';
    document.body.removeAttribute('data-draft-policy');
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  describe('resolveDraftPolicy', () => {
    it('resolves policy from nearest ancestor', () => {
      document.body.innerHTML = `
        <div data-draft-policy="ignore">
          <div data-draft-policy="fields" data-draft-owner="reports" data-draft-surface="reports">
            <div data-draft-policy="semantic" data-draft-owner="sensors">
              <input id="test-input">
            </div>
          </div>
        </div>
      `;
      const input = document.getElementById('test-input');
      const resolved = resolveDraftPolicy(input);
      expect(resolved.policy).toBe('semantic');
      expect(resolved.owner).toBe('sensors');
      expect(resolved.surface).toBe('reports');
    });

    it('recognizes data-dirty-ignore="true" as intentional ignore policy', () => {
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="ignored-input" data-dirty-ignore="true">
        </div>
      `;
      const input = document.getElementById('ignored-input');
      expect(resolveDraftPolicy(input).policy).toBe('ignore');
    });

    it('returns unclassified when no policy ancestor exists', () => {
      document.body.innerHTML = '<input id="unclassified-input">';
      const input = document.getElementById('unclassified-input');
      const resolved = resolveDraftPolicy(input);
      expect(resolved.policy).toBe('unclassified');
      expect(resolved.owner).toBe('generic-field');
      expect(resolved.surface).toBe('unknown');
    });

    it('inherits finite owner and surface enums correctly with fallbacks', () => {
      document.body.innerHTML = `
        <div data-draft-owner="invalid-owner" data-draft-surface="invalid-surface">
          <input id="invalid-enums">
        </div>
        <div data-draft-owner="weights" data-draft-surface="weights" data-draft-lifecycle="review">
          <input id="valid-enums">
        </div>
      `;
      const invalid = resolveDraftPolicy(document.getElementById('invalid-enums'));
      expect(invalid.owner).toBe('generic-field');
      expect(invalid.surface).toBe('unknown');

      const valid = resolveDraftPolicy(document.getElementById('valid-enums'));
      expect(valid.owner).toBe('weights');
      expect(valid.surface).toBe('weights');
      expect(valid.lifecycle).toBe('review');
    });
  });

  describe('admission & visibility guards', () => {
    it('does not create baselines or drafts on hidden controls during synthetic event sequences', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="attr-hidden" hidden value="init">
          <div hidden>
            <input id="ancestor-hidden" value="init">
          </div>
          <div aria-hidden="true">
            <input id="aria-hidden" value="init">
          </div>
        </div>
      `;

      const fields = [
        document.getElementById('attr-hidden'),
        document.getElementById('ancestor-hidden'),
        document.getElementById('aria-hidden')
      ];

      for (const field of fields) {
        field.dispatchEvent(new Event('focusin', { bubbles: true }));
        field.dispatchEvent(new Event('beforeinput', { bubbles: true }));
        field.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
        field.value = 'mutated';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
      }

      expect(hasUnsavedDrafts()).toBe(false);
      expect(draftDetails()).toBeNull();
    });

    it('does not create baselines or drafts on CSS hidden controls', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="css-display-none" style="display: none;" value="init">
          <input id="css-visibility-hidden" style="visibility: hidden;" value="init">
          <div style="display: none;">
            <input id="ancestor-css-hidden" value="init">
          </div>
        </div>
      `;

      const ids = ['css-display-none', 'css-visibility-hidden', 'ancestor-css-hidden'];
      for (const id of ids) {
        const field = document.getElementById(id);
        field.dispatchEvent(new Event('focusin', { bubbles: true }));
        field.value = 'mutated';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }

      expect(hasUnsavedDrafts()).toBe(false);
    });

    it('allows accessible visually-hidden (opacity: 0) controls to capture baseline and track edits', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="visually-hidden-input" style="opacity: 0;" value="orig-vh">
        </div>
      `;
      const input = document.getElementById('visually-hidden-input');
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'edited-vh';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);
    });

    it('does not create baselines or drafts on disabled, readonly, inert, or disconnected controls', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="disabled-input" disabled value="init">
          <input id="readonly-input" readonly value="init">
          <input id="inert-input" inert value="init">
          <fieldset disabled>
            <input id="fieldset-disabled" value="init">
          </fieldset>
        </div>
      `;

      const ids = ['disabled-input', 'readonly-input', 'inert-input', 'fieldset-disabled'];
      for (const id of ids) {
        const field = document.getElementById(id);
        field.dispatchEvent(new Event('focusin', { bubbles: true }));
        field.value = 'mutated';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }

      const disconnected = document.createElement('input');
      disconnected.setAttribute('data-draft-policy', 'fields');
      disconnected.value = 'init';
      disconnected.dispatchEvent(new Event('focusin', { bubbles: true }));
      disconnected.value = 'mutated';
      disconnected.dispatchEvent(new Event('input', { bubbles: true }));

      expect(hasUnsavedDrafts()).toBe(false);
    });

    it('honors injected rendered predicate replacing layout check', () => {
      let allowRendered = false;
      bind({ rendered: () => allowRendered });

      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="controlled-input" value="init">
        </div>
      `;
      const input = document.getElementById('controlled-input');

      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'mutated';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);

      allowRendered = true;
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'mutated-visible';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);
    });

    it('requires default rendered geometry in production when rendered predicate is omitted', () => {
      unbind = bindFieldDrafts({ doc: document, win: window });
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="geom-input" value="init">
        </div>
      `;
      const input = document.getElementById('geom-input');
      // In jsdom without layout, getClientRects returns [] -> not admissible by default
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'mutated';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);

      // Stub geometry to simulate rendered production layout
      vi.spyOn(input, 'getClientRects').mockReturnValue([{ width: 100, height: 20 }]);
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'mutated-with-geometry';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);
    });
  });

  describe('password & credential handling', () => {
    it('strictly excludes passwords with policy ignore from draft tracking', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input type="password" id="pass-field" data-draft-policy="ignore" value="initial">
          <input type="text" id="credential-field" autocomplete="current-password" data-draft-policy="ignore" value="initial">
        </div>
      `;

      const pass = document.getElementById('pass-field');
      pass.dispatchEvent(new Event('focusin', { bubbles: true }));
      pass.value = 'super-secret-password-123';
      pass.dispatchEvent(new Event('input', { bubbles: true }));

      const cred = document.getElementById('credential-field');
      cred.dispatchEvent(new Event('focusin', { bubbles: true }));
      cred.value = 'super-secret-token-xyz';
      cred.dispatchEvent(new Event('input', { bubbles: true }));

      expect(hasUnsavedDrafts()).toBe(false);
    });

    it('identifies password field role if accidentally leaked without exposing values in details or unload guard', () => {
      uninstallGuard = installUnloadGuard(window);
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields" data-draft-owner="settings" data-draft-surface="account">
          <input type="password" id="leaked-password" value="initial-pass">
        </div>
      `;
      const input = document.getElementById('leaked-password');
      expect(fieldRole(input)).toBe('password');

      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'VERY_SECRET_RAW_PASSWORD_999';
      input.dispatchEvent(new Event('input', { bubbles: true }));

      expect(hasUnsavedDrafts()).toBe(true);
      const details = draftDetails();
      expect(details).toMatchObject({
        owner: 'settings',
        surface: 'account',
        reason: 'draft-present',
        fieldRole: 'password',
        lifecycle: 'edit'
      });
      expect(JSON.stringify(details)).not.toContain('VERY_SECRET_RAW_PASSWORD_999');

      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);

      const record = consumeLastUnloadBlock();
      expect(record).toMatchObject({
        owner: 'settings',
        draftSurface: 'account',
        reason: 'draft-present',
        fieldRole: 'password',
        lifecycle: 'edit'
      });
      expect(JSON.stringify(record)).not.toContain('VERY_SECRET_RAW_PASSWORD_999');
    });
  });

  describe('capture sources & positive edits', () => {
    it('captures baselines on focusin, beforeinput, pointerdown, and keydown without relying on isTrusted', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields" data-draft-owner="sensors" data-draft-surface="sensors">
          <input id="focus-field" value="orig-focus">
          <input id="pointer-field" value="orig-pointer">
          <input id="key-field" value="orig-key">
          <input id="beforeinput-field" value="orig-bi">
        </div>
      `;

      const f = document.getElementById('focus-field');
      f.dispatchEvent(new Event('focusin', { bubbles: true }));
      f.value = 'edited-focus';
      f.dispatchEvent(new Event('input', { bubbles: true }));
      expect(draftDetails().source).toBe('focus');
      releaseFieldDrafts(f);

      const p = document.getElementById('pointer-field');
      p.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      p.value = 'edited-pointer';
      p.dispatchEvent(new Event('input', { bubbles: true }));
      expect(draftDetails().source).toBe('pointer');
      releaseFieldDrafts(p);

      const k = document.getElementById('key-field');
      k.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
      k.value = 'edited-key';
      k.dispatchEvent(new Event('input', { bubbles: true }));
      expect(draftDetails().source).toBe('key');
      releaseFieldDrafts(k);

      const b = document.getElementById('beforeinput-field');
      b.dispatchEvent(new Event('beforeinput', { bubbles: true }));
      b.value = 'edited-bi';
      b.dispatchEvent(new Event('input', { bubbles: true }));
      expect(draftDetails().source).toBe('beforeinput');
    });

    it('does not create drafts for programmatic inputs or autofill without capture interaction', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="autofill-field" value="">
        </div>
      `;
      const input = document.getElementById('autofill-field');
      input.value = 'autofilled value';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);
    });

    it('heals draft when returned to original baseline', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="revert-field" value="original">
        </div>
      `;
      const input = document.getElementById('revert-field');
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'dirty';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);

      input.value = 'original';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);
    });
  });

  describe('whitespace & IME / composition semantics', () => {
    it('normalizes edge ASCII whitespace on comparison but treats NBSP and internal whitespace as genuine edits', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="ws-input" value="  padded text  ">
        </div>
      `;
      const input = document.getElementById('ws-input');
      input.dispatchEvent(new Event('focusin', { bubbles: true }));

      // App whitespace normalization trims leading/trailing ASCII whitespace
      input.value = 'padded text';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);

      // Internal whitespace addition is a real edit
      input.value = 'padded  text';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);

      // Non-ASCII whitespace (NBSP) is significant and preserved
      input.value = 'padded text\u00A0';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);
    });

    it('tracks IME and composition input sequences without dropping edits', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="ime-input" value="">
        </div>
      `;
      const input = document.getElementById('ime-input');
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = '日本語';
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '日本語' }));
      input.dispatchEvent(new Event('input', { bubbles: true }));

      expect(hasUnsavedDrafts()).toBe(true);
    });
  });

  describe('genuine draft retention vs stale clean baseline invalidation', () => {
    it('retains captured genuine drafts when container is hidden or detached until explicit release or reversion', () => {
      bind();
      document.body.innerHTML = `
        <div id="holder" data-draft-policy="fields" data-draft-owner="reports" data-draft-surface="reports">
          <input id="persistent-draft" value="clean">
        </div>
      `;
      const holder = document.getElementById('holder');
      const input = document.getElementById('persistent-draft');

      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'dirty';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);

      // Hide container via CSS
      holder.style.display = 'none';
      expect(hasUnsavedDrafts()).toBe(true);
      expect(draftDetails().visible).toBe(false);
      expect(draftDetails().connected).toBe(true);

      // Detach from DOM
      input.remove();
      expect(hasUnsavedDrafts()).toBe(true);
      expect(draftDetails().connected).toBe(false);

      // Explicit release clears it
      releaseFieldDrafts(input);
      expect(hasUnsavedDrafts()).toBe(false);
    });

    it('invalidates stale clean baseline when control becomes hidden or nonadmissible event arrives, fresh capturing on next visible interaction', () => {
      bind();
      document.body.innerHTML = `
        <div id="container" data-draft-policy="fields">
          <input id="stale-test" value="Initial Value">
        </div>
      `;
      const container = document.getElementById('container');
      const input = document.getElementById('stale-test');

      // User focuses while visible -> clean baseline captured
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);

      // Modal/container hides
      container.hidden = true;
      // Inadmissible event arrives while hidden -> clean baseline invalidated!
      input.dispatchEvent(new Event('focusout', { bubbles: true }));

      // Model or reset changes field value while hidden
      input.value = 'New Model Value';

      // Container reopens (visible)
      container.hidden = false;

      // Next visible user interaction fresh captures "New Model Value"
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);

      // Now edit compares against "New Model Value", not "Initial Value"
      input.value = 'New Model Value';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);

      input.value = 'Actually Edited';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);
    });

    it('recaptures clean baseline on new gesture after silent hide/show/change without edit, while preserving genuine drafts', () => {
      bind();
      document.body.innerHTML = `
        <div id="panel" data-draft-policy="fields">
          <input id="clean-input" value="model-v1">
          <input id="dirty-input" value="model-v1">
        </div>
      `;
      const panel = document.getElementById('panel');
      const cleanInput = document.getElementById('clean-input');
      const dirtyInput = document.getElementById('dirty-input');

      // Both receive initial focus
      cleanInput.dispatchEvent(new Event('focusin', { bubbles: true }));
      cleanInput.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);

      dirtyInput.dispatchEvent(new Event('focusin', { bubbles: true }));
      dirtyInput.value = 'user-dirty';
      dirtyInput.dispatchEvent(new Event('input', { bubbles: true }));
      dirtyInput.dispatchEvent(new Event('focusout', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);

      // Silent hide -> show cycle without firing events on controls
      panel.hidden = true;
      cleanInput.value = 'model-v2'; // silently changed while hidden
      panel.hidden = false;

      // New gesture on cleanInput: focuses and blurs without editing
      cleanInput.dispatchEvent(new Event('focusin', { bubbles: true }));
      cleanInput.dispatchEvent(new Event('focusout', { bubbles: true }));

      // cleanInput must NOT be considered dirty against model-v1; it was fresh-captured with model-v2!
      // And dirtyInput's genuine draft MUST persist!
      expect(hasUnsavedDrafts()).toBe(true);
      releaseFieldDrafts(dirtyInput);
      expect(hasUnsavedDrafts()).toBe(false);

      // If cleanInput is now edited away from model-v2, it becomes dirty against model-v2
      cleanInput.dispatchEvent(new Event('focusin', { bubbles: true }));
      cleanInput.value = 'user-edit-from-v2';
      cleanInput.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);
    });

    it('classifies exclusively by explicit nearest policy regardless of legacy container IDs', () => {
      bind();
      document.body.innerHTML = `
        <div>
          <div id="sensor-assignment-body" data-draft-policy="fields">
            <input id="tracked-under-former-excluded" value="orig-tracked">
          </div>
          <div id="baseline-form" data-draft-policy="semantic">
            <input id="ignored-under-former-excluded" value="orig-ignored">
          </div>
          <div id="caretaker-modal">
            <input id="unclassified-under-former-excluded" value="orig-unclassified">
          </div>
        </div>
      `;
      const tracked = document.getElementById('tracked-under-former-excluded');
      tracked.dispatchEvent(new Event('focusin', { bubbles: true }));
      tracked.value = 'edited-tracked';
      tracked.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);
      releaseFieldDrafts(tracked);
      expect(hasUnsavedDrafts()).toBe(false);

      const ignored = document.getElementById('ignored-under-former-excluded');
      ignored.dispatchEvent(new Event('focusin', { bubbles: true }));
      ignored.value = 'edited-ignored';
      ignored.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);

      const unclassified = document.getElementById('unclassified-under-former-excluded');
      unclassified.dispatchEvent(new Event('focusin', { bubbles: true }));
      unclassified.value = 'edited-unclassified';
      unclassified.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);
    });
  });

  describe('owner-scoped release and markFieldDraftsClean', () => {
    it('markFieldDraftsClean only rebaselines matching explicit owner and no-ops mismatched owner', () => {
      bind();
      document.body.innerHTML = `
        <div id="section">
          <div data-draft-policy="fields" data-draft-owner="reports">
            <input id="reports-input" value="reports-orig">
          </div>
          <div data-draft-policy="fields" data-draft-owner="settings">
            <input id="settings-input" value="settings-orig">
          </div>
        </div>
      `;
      const reports = document.getElementById('reports-input');
      const settings = document.getElementById('settings-input');

      reports.dispatchEvent(new Event('focusin', { bubbles: true }));
      reports.value = 'reports-dirty';
      reports.dispatchEvent(new Event('input', { bubbles: true }));

      settings.dispatchEvent(new Event('focusin', { bubbles: true }));
      settings.value = 'settings-dirty';
      settings.dispatchEvent(new Event('input', { bubbles: true }));

      expect(hasUnsavedDrafts()).toBe(true);

      const section = document.getElementById('section');

      // Owner mismatch on a single input is a no-op
      markFieldDraftsClean(reports, { owner: 'settings' });
      expect(hasUnsavedDrafts()).toBe(true);

      // Clean only reports owner in section
      markFieldDraftsClean(section, { owner: 'reports' });
      expect(hasUnsavedDrafts()).toBe(true); // settings is still dirty!

      // Reports input is rebaselined to 'reports-dirty'
      reports.value = 'reports-dirty';
      reports.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true); // settings still dirty

      // Clean settings owner
      markFieldDraftsClean(section, { owner: 'settings' });
      expect(hasUnsavedDrafts()).toBe(false);
    });

    it('releaseFieldDrafts with explicit owner only releases matching owner', () => {
      bind();
      document.body.innerHTML = `
        <div id="section">
          <div data-draft-policy="fields" data-draft-owner="weights">
            <input id="weights-input" value="weights-orig">
          </div>
          <div data-draft-policy="fields" data-draft-owner="timelapse">
            <input id="timelapse-input" value="timelapse-orig">
          </div>
        </div>
      `;
      const weights = document.getElementById('weights-input');
      const timelapse = document.getElementById('timelapse-input');

      weights.dispatchEvent(new Event('focusin', { bubbles: true }));
      weights.value = 'weights-dirty';
      weights.dispatchEvent(new Event('input', { bubbles: true }));

      timelapse.dispatchEvent(new Event('focusin', { bubbles: true }));
      timelapse.value = 'timelapse-dirty';
      timelapse.dispatchEvent(new Event('input', { bubbles: true }));

      const section = document.getElementById('section');

      // Release only weights owner
      releaseFieldDrafts(section, { owner: 'weights' });
      expect(hasUnsavedDrafts()).toBe(true); // timelapse still dirty!

      releaseFieldDrafts(section, { owner: 'timelapse' });
      expect(hasUnsavedDrafts()).toBe(false);
    });
  });

  describe('form reset & teardown', () => {
    it('form reset event clears drafts and baselines within that form', () => {
      bind();
      document.body.innerHTML = `
        <form id="test-form" data-draft-policy="fields">
          <input id="form-input" value="initial">
        </form>
      `;
      const form = document.getElementById('test-form');
      const input = document.getElementById('form-input');

      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'draft-value';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);

      form.dispatchEvent(new Event('reset', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);
    });

    it('unbind removes listeners and clears all state', () => {
      bind();
      document.body.innerHTML = `
        <div data-draft-policy="fields">
          <input id="teardown-input" value="initial">
        </div>
      `;
      const input = document.getElementById('teardown-input');

      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'draft';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);

      unbind();
      unbind = null;
      expect(hasUnsavedDrafts()).toBe(false);

      // After unbind, events do nothing
      input.dispatchEvent(new Event('focusin', { bubbles: true }));
      input.value = 'another-draft';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);
    });
  });
});

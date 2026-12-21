import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerUnloadGuard,
  beginAccountOperation,
  blockingReasons,
  installUnloadGuard,
  recordLastBlock,
  consumeLastUnloadBlock,
  showLastUnloadBlockDiagnostic
} from '../../public/app/core/unload-guard.js';

describe('unload-guard', () => {
  let uninstall;

  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    uninstall?.();
    uninstall = null;
    sessionStorage.clear();
    // Neutralize test guards so they do not leak across test cases
    registerUnloadGuard('test-a', () => false);
    registerUnloadGuard('test-b', () => false);
    registerUnloadGuard('test-c', () => false);
    registerUnloadGuard('throwing-guard', () => false);
    registerUnloadGuard('upload-batch', () => false);
    registerUnloadGuard('resident-lifecycle', () => false);
    registerUnloadGuard('unsaved-field-draft', () => false);
    vi.restoreAllMocks();
  });

  it('registers reasons and reflects only active/truthy ones in blockingReasons()', () => {
    registerUnloadGuard('test-a', () => true);
    registerUnloadGuard('test-b', () => false);
    registerUnloadGuard('test-c', null);

    const reasons = blockingReasons();
    expect(reasons).toContain('test-a');
    expect(reasons).not.toContain('test-b');
    expect(reasons).toContain('test-c');

    // Idempotent by name: updating test-a removes it from blocking reasons
    registerUnloadGuard('test-a', () => false);
    expect(blockingReasons()).not.toContain('test-a');

    // Non-string or empty names are ignored
    registerUnloadGuard('', () => true);
    registerUnloadGuard('   ', () => true);
    registerUnloadGuard(123, () => true);
    registerUnloadGuard(null, () => true);
    expect(blockingReasons()).not.toContain('');
    expect(blockingReasons()).not.toContain('123');
  });

  it('reference-counts account operations and attributes unload protection without values', () => {
    uninstall = installUnloadGuard(window);
    const releaseFirst = beginAccountOperation();
    const releaseSecond = beginAccountOperation();

    expect(blockingReasons()).toContain('account-operation');
    const blockedEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(blockedEvent);
    expect(blockedEvent.defaultPrevented).toBe(true);
    expect(consumeLastUnloadBlock()).toMatchObject({
      names: ['account-operation'],
      owner: 'settings',
      reason: 'operation-in-flight',
      fieldRole: 'dialog',
      lifecycle: 'active'
    });

    releaseFirst();
    releaseFirst(); // releasing one operation is idempotent and cannot clear the other
    expect(blockingReasons()).toContain('account-operation');
    releaseSecond();
    expect(blockingReasons()).not.toContain('account-operation');
  });

  it('prioritizes an unresolved resident operation over the underlying field draft', () => {
    uninstall = installUnloadGuard(window);
    registerUnloadGuard('unsaved-field-draft', () => true);
    registerUnloadGuard('resident-lifecycle', () => true);
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(consumeLastUnloadBlock()).toMatchObject({ owner: 'residents', fieldRole: 'dialog', reason: 'operation-in-flight' });
  });

  it('reports an in-flight photo batch without retaining filenames or enclosure identity', () => {
    uninstall = installUnloadGuard(window);
    registerUnloadGuard('upload-batch', () => true, () => ({ filename: 'private.jpg', terrarium: 'keeper-zone' }));
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    const record = consumeLastUnloadBlock();
    expect(record).toMatchObject({ names: ['upload-batch'], owner: 'observations', draftSurface: 'uploads', reason: 'operation-in-flight' });
    expect(JSON.stringify(record)).not.toMatch(/private\.jpg|keeper-zone/);
  });

  it('swallows a throwing reasonFn without breaking other guards', () => {
    registerUnloadGuard('throwing-guard', () => {
      throw new Error('guard failed');
    });
    registerUnloadGuard('test-a', () => true);

    const reasons = blockingReasons();
    expect(reasons).not.toContain('throwing-guard');
    expect(reasons).toContain('test-a');
  });

  it('installs a beforeunload listener that only preventsDefault and sets returnValue when a reason is active', () => {
    uninstall = installUnloadGuard(window);

    registerUnloadGuard('test-a', () => false);
    const cleanEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(cleanEvent);
    expect(cleanEvent.defaultPrevented).toBe(false);
    expect(consumeLastUnloadBlock()).toBeNull();

    registerUnloadGuard('test-a', () => true);
    const blockedEvent = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(blockedEvent);
    expect(blockedEvent.defaultPrevented).toBe(true);
    expect(blockedEvent.returnValue).toBe(false);

    const marker = consumeLastUnloadBlock();
    expect(marker).not.toBeNull();
    expect(marker.names).toEqual([]); // Arbitrary registry names still guard, but are never persisted.
    expect(typeof marker.at).toBe('string');

    // consume removes the marker
    expect(consumeLastUnloadBlock()).toBeNull();
  });

  it('uninstall function removes the listener', () => {
    uninstall = installUnloadGuard(window);
    registerUnloadGuard('test-a', () => true);

    uninstall();
    uninstall = null;

    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it('handles unavailable or throwing storage gracefully', () => {
    const brokenStorage = {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('QuotaExceededError'); },
      removeItem: () => { throw new Error('SecurityError'); }
    };

    expect(() => consumeLastUnloadBlock(brokenStorage)).not.toThrow();
    expect(consumeLastUnloadBlock(brokenStorage)).toBeNull();

    const mockWindow = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      get sessionStorage() {
        throw new Error('Access denied');
      }
    };
    const un = installUnloadGuard(mockWindow);
    const listener = mockWindow.addEventListener.mock.calls[0][1];
    const mockEvent = { preventDefault: vi.fn(), returnValue: '' };
    registerUnloadGuard('test-a', () => true);

    expect(() => listener(mockEvent)).not.toThrow();
    expect(mockEvent.preventDefault).toHaveBeenCalled();
    un();
  });

  it('shows diagnostic toast if unload block was recorded within the last 10 minutes', () => {
    const showToast = vi.fn();
    const ctx = { actions: { showToast } };

    const at = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    sessionStorage.setItem('gaia:last-unload-block', JSON.stringify({ names: ['settings-unsaved', 'data-report'], at }));

    showLastUnloadBlockDiagnostic(ctx);
    expect(showToast).toHaveBeenCalledWith('The previous page had unsaved changes. Check your work before continuing.', 'warning');
    expect(consumeLastUnloadBlock()).toBeNull();
  });

  it('keeps draft attribution and field values out of the visible notice', () => {
    const showToast = vi.fn();
    const ctx = { actions: { showToast } };
    sessionStorage.setItem('gaia:last-unload-block', JSON.stringify({
      surface: 'native-unload', owner: 'reports', reason: 'draft-present', fieldRole: 'checkbox', lifecycle: 'review',
      names: ['unsaved-field-draft'], at: new Date().toISOString()
    }));

    showLastUnloadBlockDiagnostic(ctx);
    expect(showToast).toHaveBeenCalledWith(
      'The previous page had unsaved changes. Check your work before continuing.', 'warning'
    );
    expect(showToast.mock.calls[0][0]).not.toContain('field value');
  });

  it('consumes an internal confirmation without replaying the old dialog as a refresh warning', () => {
    const showToast = vi.fn();
    sessionStorage.setItem('gaia:last-unload-block', JSON.stringify({
      surface: 'internal-confirm', owner: 'settings', reason: 'unsaved-changes', fieldRole: 'settings-form', lifecycle: 'confirming',
      names: ['settings-unsaved'], at: new Date().toISOString()
    }));

    showLastUnloadBlockDiagnostic({ actions: { showToast } });
    expect(showToast).not.toHaveBeenCalled();
    expect(consumeLastUnloadBlock()).toBeNull();
  });

  it('identifies a pending sensor change without showing internal guard names', () => {
    const showToast = vi.fn();
    recordLastBlock({ names: ['sensor-operation', 'settings-unsaved', 'sensorAssignment'], owner: 'sensors', reason: 'operation-in-flight' });
    showLastUnloadBlockDiagnostic({ actions: { showToast } });
    expect(showToast).toHaveBeenCalledWith('A sensor change was pending. Check Sensor Assignment before retrying.', 'warning');
    expect(consumeLastUnloadBlock()).toBeNull();
  });

  it('distinguishes an unconfirmed operation from an unsaved edit', () => {
    const showToast = vi.fn();
    recordLastBlock({ names: ['account-operation'], reason: 'operation-in-flight' });
    showLastUnloadBlockDiagnostic({ actions: { showToast } });
    expect(showToast).toHaveBeenCalledWith('Work was still in progress. Check its status before retrying.', 'warning');
  });

  it('ignores diagnostic marker if older than 10 minutes or corrupted', () => {
    const showToast = vi.fn();
    const ctx = { actions: { showToast } };

    const oldAt = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    sessionStorage.setItem('gaia:last-unload-block', JSON.stringify({ names: ['settings-unsaved'], at: oldAt }));

    showLastUnloadBlockDiagnostic(ctx);
    expect(showToast).not.toHaveBeenCalled();

    sessionStorage.setItem('gaia:last-unload-block', 'invalid-json');
    expect(() => showLastUnloadBlockDiagnostic(ctx)).not.toThrow();
    expect(showToast).not.toHaveBeenCalled();

    expect(() => showLastUnloadBlockDiagnostic(null)).not.toThrow();
  });

  it('persists and consumes allowlisted diagnostic fields including surface, source, connected, and visible', () => {
    recordLastBlock({
      surface: 'native-unload',
      draftSurface: 'account',
      owner: 'settings',
      reason: 'draft-present',
      fieldRole: 'password',
      lifecycle: 'edit',
      source: 'pointer',
      connected: false,
      visible: false,
      names: ['unsaved-field-draft']
    });

    const record = consumeLastUnloadBlock();
    expect(record).toMatchObject({
      surface: 'native-unload',
      draftSurface: 'account',
      owner: 'settings',
      reason: 'draft-present',
      fieldRole: 'password',
      lifecycle: 'edit',
      source: 'pointer',
      connected: false,
      visible: false,
      names: ['unsaved-field-draft']
    });

    // Extended details stay available to diagnostics without being displayed to the keeper.
    sessionStorage.setItem('gaia:last-unload-block', JSON.stringify({
      surface: 'native-unload',
      draftSurface: 'account',
      owner: 'settings',
      reason: 'draft-present',
      fieldRole: 'password',
      lifecycle: 'edit',
      source: 'pointer',
      connected: false,
      visible: false,
      names: ['unsaved-field-draft'],
      at: new Date().toISOString()
    }));
    const showToast = vi.fn();
    showLastUnloadBlockDiagnostic({ actions: { showToast } });
    expect(showToast).toHaveBeenCalledWith(
      'The previous page had unsaved changes. Check your work before continuing.',
      'warning'
    );

    // Verify storage sanitizes unknown fields and redacts secrets
    recordLastBlock({
      surface: 'unknown-surface-fallback',
      draftSurface: 'totally-invalid-surface',
      owner: 'unknown-owner-fallback',
      reason: 'unknown-reason-fallback',
      fieldRole: 'unknown-role-fallback',
      lifecycle: 'unknown-lifecycle-fallback',
      source: 'unknown-source-fallback',
      connected: 'not-a-bool',
      visible: 'not-a-bool',
      names: ['invalid-guard-name', 'unsaved-field-draft'],
      secretKey: 'SUPER_SECRET_VALUE'
    });

    const sanitized = consumeLastUnloadBlock();
    expect(sanitized).toMatchObject({
      surface: 'native-unload',
      draftSurface: 'unknown',
      owner: 'settings',
      reason: 'unsaved-changes',
      fieldRole: 'unknown',
      lifecycle: 'active',
      source: 'unknown',
      connected: true,
      visible: true,
      names: ['unsaved-field-draft']
    });
    expect(sanitized).not.toHaveProperty('secretKey');
    expect(JSON.stringify(sanitized)).not.toContain('SUPER_SECRET_VALUE');
  });
});

import { describe, expect, it, vi } from 'vitest';
import { createKeeperCarePorts } from '../../public/app/features/residents/keeper-care-ports.js';

describe('createKeeperCarePorts factory', () => {
  it('constructs ports with dynamic getters preserving exact care context fields', () => {
    let activeTab = 'tab-settings';
    const state = {
      activeSettingsSubPage: 'residents-care',
      activeTerrarium: 'habitat-1',
      currentBaseline: { context_epoch: 'epoch-123' },
      baselineFormTerrarium: 'habitat-1',
      auth: { role: 'owner', enabled: true, authenticated: true, userId: 'usr-1' },
      demoModeActive: false,
      evidenceEpoch: 'ev-1'
    };

    const ctx = {
      state,
      deps: {
        document: {
          getElementById: vi.fn(id => (id === 'baseline-form' ? { querySelectorAll: () => [] } : null))
        }
      }
    };

    const api = {
      status: vi.fn(opts => Promise.resolve({ status: true, ...opts })),
      draft: vi.fn(opts => Promise.resolve({ draft: true, ...opts })),
      compare: vi.fn(opts => Promise.resolve({ compare: true, ...opts })),
      test: vi.fn(opts => Promise.resolve({ test: true, ...opts }))
    };

    const stageDraft = vi.fn((res, cap) => true);
    const showConfirmDialog = vi.fn((...args) => Promise.resolve(true));

    const ports = createKeeperCarePorts({
      ctx,
      getActiveTabId: () => activeTab,
      canUseProvider: auth => auth?.enabled && auth?.authenticated && auth?.role === 'owner',
      identityKey: auth => `${auth?.userId}|${auth?.role}`,
      hasPendingSettingsWrite: scopeId => false,
      snapshotFormFields: form => [{ name: 'f1', value: 'v1' }],
      stageDraft,
      showConfirmDialog,
      api
    });

    const context = ports.getContext();
    expect(context.scopeId).toBe('habitat-1');
    expect(context.baseline).toBe(state.currentBaseline);
    expect(context.isOwner).toBe(true);
    expect(context.canUseProvider).toBe(true);
    expect(context.isDemo).toBe(false);
    expect(context.settingsLoaded).toBe(true);
    expect(context.settingsBusy).toBe(false);
    expect(context.epoch).toBe('usr-1|owner|ev-1|tab-settings|residents-care|habitat-1');

    // Dynamic getter behavior: changing activeTab updates settingsLoaded dynamically
    activeTab = 'tab-overview';
    expect(ports.getContext().settingsLoaded).toBe(false);

    // Fingerprint getter works with provided snapshotFormFields and document
    expect(ports.getDraftFingerprint()).toBe(JSON.stringify([{ name: 'f1', value: 'v1' }]));

    // Stage draft forwarding
    expect(ports.stageDraft({ content: 'c' }, { species: 's' })).toBe(true);
    expect(stageDraft).toHaveBeenCalledWith({ content: 'c' }, { species: 's' });

    // Confirm dialog forwarding
    ports.showConfirmDialog({ title: 'T' });
    expect(showConfirmDialog).toHaveBeenCalledWith({ title: 'T' });

    // API calls delegation
    ports.api.status({ signal: 'sig1' });
    expect(api.status).toHaveBeenCalledWith({ signal: 'sig1' });

    ports.api.draft({ scopeId: 'h1', body: {} });
    expect(api.draft).toHaveBeenCalledWith({ scopeId: 'h1', body: {} });

    ports.api.compare({ scopeId: 'h1', body: {} });
    expect(api.compare).toHaveBeenCalledWith({ scopeId: 'h1', body: {} });

    ports.api.test({ signal: 'sig2' });
    expect(api.test).toHaveBeenCalledWith({ signal: 'sig2' });
  });

  it('safely handles missing or empty options', () => {
    const ports = createKeeperCarePorts({
      api: {
        status: vi.fn(),
        draft: vi.fn(),
        compare: vi.fn(),
        test: vi.fn()
      }
    });

    expect(ports.getDraftFingerprint()).toBe('[]');
    expect(ports.stageDraft()).toBe(false);

    const context = ports.getContext();
    expect(context.scopeId).toBeUndefined();
    expect(context.canUseProvider).toBe(false);
    expect(context.settingsLoaded).toBe(false);
    expect(context.settingsBusy).toBe(false);
  });
});

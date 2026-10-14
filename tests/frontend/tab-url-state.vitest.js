import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS_SUBPAGE,
  VALID_SETTINGS_SUBPAGES,
  VALID_TABS,
  isValidTab,
  resolveTargetTab,
  resolveSettingsSubPageId,
  resolveActiveTerrariumId,
  resolveSelectedDate,
  urlStateChanged,
  parseUrlState,
  buildSyncedUrl
} from '../../public/app/features/core/tab-url-state.js';

describe('features/core/tab-url-state', () => {
  it('lists the known tabs and validates membership', () => {
    expect(VALID_TABS).toEqual(['tab-overview', 'tab-timeline', 'tab-trends', 'tab-reports', 'tab-settings']);
    expect(DEFAULT_SETTINGS_SUBPAGE).toBe('setup-hardware');
    expect(VALID_SETTINGS_SUBPAGES).toEqual([
      'setup-hardware',
      'timelapse-capture',
      'residents-care',
      'environmental-setup',
      'bioactive-inventory',
      'data-support'
    ]);
    expect(isValidTab('tab-trends')).toBe(true);
    expect(isValidTab('tab-bogus')).toBe(false);
  });

  it('opens Overview at root and preserves legacy link intent', () => {
    expect(resolveTargetTab(null)).toBe('tab-overview');
    expect(resolveTargetTab('')).toBe('tab-overview');
    expect(resolveTargetTab('tab-report')).toBe('tab-overview');
    expect(resolveTargetTab('tab-uploads')).toBe('tab-timeline');
    expect(resolveTargetTab('tab-observations')).toBe('tab-timeline');
    expect(resolveTargetTab('tab-trends')).toBe('tab-trends');
    expect(resolveTargetTab('tab-reports')).toBe('tab-reports');
    expect(resolveTargetTab('tab-bogus')).toBeNull();
  });

  it('resolves Settings sub-pages, defaulting to Setup & Hardware', () => {
    expect(resolveSettingsSubPageId('environmental-setup')).toBe('environmental-setup');
    expect(resolveSettingsSubPageId('environment-automation')).toBe('environmental-setup');
    expect(resolveSettingsSubPageId('ecosystem-inventory')).toBe('bioactive-inventory');
    expect(resolveSettingsSubPageId('unknown')).toBe('setup-hardware');
    expect(resolveSettingsSubPageId(null)).toBe('setup-hardware');
  });

  it('preserves explicit unknown enclosure scope instead of selecting real default data', () => {
    const registry = [{ id: 'a' }, { id: 'b' }];
    expect(resolveActiveTerrariumId('a', registry, 'a')).toBe('a');
    expect(resolveActiveTerrariumId('missing', registry, 'a')).toBe('missing');
    expect(resolveActiveTerrariumId(null, registry, 'b')).toBe('b');
    expect(resolveActiveTerrariumId('a', null, 'b')).toBe('a');
  });

  it('resolves the selected date, only honoring well-formed YYYY-MM-DD values', () => {
    expect(resolveSelectedDate('2024-05-01', '2024-01-01')).toBe('2024-05-01');
    expect(resolveSelectedDate('05/01/2024', '2024-01-01')).toBe('2024-01-01');
    expect(resolveSelectedDate(null, '2024-01-01')).toBe('2024-01-01');
    expect(resolveSelectedDate('', '2024-01-01')).toBe('2024-01-01');
  });

  it('detects whether the tab/date/terrarium triple changed', () => {
    const current = { tab: 'tab-report', date: '2024-05-01', terrarium: 'a', settings: null, section: null, reportScope: 'reference' };
    expect(urlStateChanged(current, { tab: 'tab-report', date: '2024-05-01', terrarium: 'a', settings: null, section: null, reportScope: 'reference' })).toBe(false);
    expect(urlStateChanged(current, { tab: 'tab-trends', date: '2024-05-01', terrarium: 'a', settings: null, section: null })).toBe(true);
    expect(urlStateChanged(current, { tab: 'tab-report', date: '2024-05-02', terrarium: 'a', settings: null, section: null })).toBe(true);
    expect(urlStateChanged(current, { tab: 'tab-report', date: '2024-05-01', terrarium: 'b', settings: null, section: null })).toBe(true);
    expect(urlStateChanged(current, { tab: 'tab-report', date: '2024-05-01', terrarium: 'a', settings: 'setup-hardware', section: null })).toBe(true);
    expect(urlStateChanged(current, { tab: 'tab-report', date: '2024-05-01', terrarium: 'a', settings: null, section: 'settings-substrate-section' })).toBe(true);
    expect(urlStateChanged(current, { tab: 'tab-report', date: '2024-05-01', terrarium: 'a', settings: null, section: null, reportScope: 'other-reference' })).toBe(true);
    expect(urlStateChanged(null, current)).toBe(true);
  });

  it('parses date/tab/terrarium out of a location.search string', () => {
    expect(parseUrlState('?date=2024-05-01&tab=tab-settings&terrarium=a&settings=environmental-setup&section=settings-environment-targets')).toEqual({
      date: '2024-05-01', tab: 'tab-settings', terrarium: 'a', settings: 'environmental-setup', section: 'settings-environment-targets', reportScope: null
    });
    expect(parseUrlState('')).toEqual({ date: null, tab: null, terrarium: null, settings: null, section: null, reportScope: null });
    expect(parseUrlState('?tab=tab-reports&reportScope=unknown-explicit').reportScope).toBe('unknown-explicit');
    expect(parseUrlState('?tab=tab-overview&reportScope=stale').reportScope).toBeNull();
  });

  it('builds a synced Settings URL preserving unrelated query params', () => {
    const url = buildSyncedUrl('/index.html', '?foo=bar&tab=tab-report', {
      date: '2024-05-01',
      tab: 'tab-settings',
      terrarium: 'a',
      settings: 'bioactive-inventory',
      section: 'settings-substrate-section'
    });
    const parsed = new URL(url, 'http://localhost');
    expect(parsed.pathname).toBe('/index.html');
    expect(parsed.searchParams.get('foo')).toBe('bar');
    expect(parsed.searchParams.get('date')).toBe('2024-05-01');
    expect(parsed.searchParams.get('tab')).toBe('tab-settings');
    expect(parsed.searchParams.get('terrarium')).toBe('a');
    expect(parsed.searchParams.get('settings')).toBe('bioactive-inventory');
    expect(parsed.searchParams.get('section')).toBe('settings-substrate-section');
  });

  it('removes Settings sub-page state when syncing away from Settings', () => {
    const url = buildSyncedUrl('/index.html', '?settings=residents-care&tab=tab-settings', {
      date: '2024-05-01',
      tab: 'tab-report',
      terrarium: 'a',
      settings: 'residents-care'
    });
    const parsed = new URL(url, 'http://localhost');
    expect(parsed.searchParams.get('tab')).toBe('tab-report');
    expect(parsed.searchParams.get('settings')).toBeNull();
    expect(parsed.searchParams.get('section')).toBeNull();
  });

  it('never emits a new reportScope and removes legacy state outside Reports or on explicit resolution', () => {
    const reportsUrl = buildSyncedUrl('/', '?tab=tab-overview&terrarium=header-enclosure', {
      date: '2026-10-12', tab: 'tab-reports', terrarium: 'header-enclosure', reportScope: 'reference-zone'
    });
    const reportsParams = new URL(reportsUrl, 'http://localhost').searchParams;
    expect(reportsParams.get('terrarium')).toBe('header-enclosure');
    expect(reportsParams.has('reportScope')).toBe(false);

    const resolvedUrl = buildSyncedUrl('/', '?tab=tab-reports&reportScope=unknown', { date: '2026-10-12', tab: 'tab-reports', terrarium: 'header-enclosure', reportScope: null });
    expect(new URL(resolvedUrl, 'http://localhost').searchParams.has('reportScope')).toBe(false);

    const overviewUrl = buildSyncedUrl('/', '?tab=tab-reports&reportScope=reference-zone', {
      date: '2026-10-12', tab: 'tab-overview', terrarium: 'header-enclosure'
    });
    expect(new URL(overviewUrl, 'http://localhost').searchParams.has('reportScope')).toBe(false);
  });

  it('round-trips independent source choices including no sources without polluting other views', () => {
    for (const types of ['camera,note', 'upload', '']) {
      const url = buildSyncedUrl('/', '?settings=residents-care', { date: '2026-07-10', tab: 'tab-timeline', terrarium: 'a', types });
      expect(new URL(url, 'http://localhost').searchParams.get('types')).toBe(types);
    }
    const url = buildSyncedUrl('/', '?types=upload', { date: '2026-07-10', tab: 'tab-trends', terrarium: 'a' });
    expect(new URL(url, 'http://localhost').searchParams.has('types')).toBe(false);
  });
});

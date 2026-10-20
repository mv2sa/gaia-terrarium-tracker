import { describe, expect, it } from 'vitest';
import {
  canonicalize,
  snapshotsEqual,
  createDirtyTracker,
  createDirtyTrackerRegistry,
  isAnyDirty
} from '../../public/app/domain/dirty-tracking.js';

describe('domain/dirty-tracking', () => {
  it('canonicalizes object key order but preserves array order', () => {
    expect(canonicalize({ b: 1, a: 2 })).toEqual({ a: 2, b: 1 });
    expect(canonicalize([{ b: 1, a: 2 }, { d: 3, c: 4 }])).toEqual([{ a: 2, b: 1 }, { c: 4, d: 3 }]);
    expect(canonicalize('plain')).toBe('plain');
    expect(canonicalize(null)).toBeNull();
  });

  it('treats snapshots with reordered keys as equal, but reordered array rows as different', () => {
    expect(snapshotsEqual({ x: 1, y: 2 }, { y: 2, x: 1 })).toBe(true);
    expect(snapshotsEqual([1, 2, 3], [1, 2, 3])).toBe(true);
    expect(snapshotsEqual([1, 2, 3], [3, 2, 1])).toBe(false);
    expect(snapshotsEqual({ x: 1 }, { x: 2 })).toBe(false);
  });

  it('is never dirty before a baseline has been recorded', () => {
    const tracker = createDirtyTracker();
    expect(tracker.hasBaseline()).toBe(false);
    expect(tracker.isDirty({ name: 'anything' })).toBe(false);
  });

  it('marks clean on programmatic population and detects subsequent edits', () => {
    const tracker = createDirtyTracker();
    const loaded = { name: 'Gaia', theme: 'tropical' };
    tracker.markClean(loaded);
    expect(tracker.hasBaseline()).toBe(true);
    // Same values (even a fresh object) must not be dirty.
    expect(tracker.isDirty({ name: 'Gaia', theme: 'tropical' })).toBe(false);
    // A user edit changes a field.
    expect(tracker.isDirty({ name: 'Gaia Vivarium', theme: 'tropical' })).toBe(true);
  });

  it('clears dirty state after markClean is called again on a successful save', () => {
    const tracker = createDirtyTracker();
    tracker.markClean({ name: 'Gaia' });
    expect(tracker.isDirty({ name: 'Gaia Updated' })).toBe(true);
    tracker.markClean({ name: 'Gaia Updated' });
    expect(tracker.isDirty({ name: 'Gaia Updated' })).toBe(false);
  });

  it('reset() drops the baseline so the tracker reports clean again until re-populated', () => {
    const tracker = createDirtyTracker();
    tracker.markClean({ name: 'Gaia' });
    expect(tracker.isDirty({ name: 'Changed' })).toBe(true);
    tracker.reset();
    expect(tracker.hasBaseline()).toBe(false);
    expect(tracker.isDirty({ name: 'Changed' })).toBe(false);
  });

  it('builds one independent tracker per name in a registry', () => {
    const trackers = createDirtyTrackerRegistry(['dashboardConfig', 'systemEngine']);
    expect(Object.keys(trackers)).toEqual(['dashboardConfig', 'systemEngine']);
    trackers.dashboardConfig.markClean({ a: 1 });
    trackers.systemEngine.markClean({ b: 2 });
    expect(trackers.dashboardConfig.isDirty({ a: 1 })).toBe(false);
    expect(trackers.systemEngine.isDirty({ b: 2 })).toBe(false);
    // Independent: dirtying one tracker's form doesn't affect the other's.
    expect(trackers.dashboardConfig.isDirty({ a: 99 })).toBe(true);
    expect(trackers.systemEngine.isDirty({ b: 2 })).toBe(false);
  });

  it('isAnyDirty reports true when at least one tracked form is dirty', () => {
    const trackers = createDirtyTrackerRegistry(['dashboardConfig', 'systemEngine', 'enclosureBaseline']);
    trackers.dashboardConfig.markClean({ a: 1 });
    trackers.systemEngine.markClean({ b: 2 });
    trackers.enclosureBaseline.markClean({ c: 3 });

    expect(isAnyDirty(trackers, {
      dashboardConfig: { a: 1 },
      systemEngine: { b: 2 },
      enclosureBaseline: { c: 3 }
    })).toBe(false);

    expect(isAnyDirty(trackers, {
      dashboardConfig: { a: 1 },
      systemEngine: { b: 20 },
      enclosureBaseline: { c: 3 }
    })).toBe(true);
  });

  it('cleanBaseline() returns the canonicalized clean baseline or null before/after reset', () => {
    const tracker = createDirtyTracker();
    expect(tracker.cleanBaseline()).toBeNull();
    tracker.markClean({ z: 1, a: 2 });
    expect(tracker.cleanBaseline()).toEqual({ a: 2, z: 1 });
    tracker.reset();
    expect(tracker.cleanBaseline()).toBeNull();
  });
});

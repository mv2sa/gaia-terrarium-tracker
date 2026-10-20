// Snapshot-based dirty tracking helpers shared by the Settings forms in
// public/app.js: Dashboard Configuration (#terrarium-branding-form), System
// Engine Settings (#config-form), Enclosure Baseline Settings
// (#baseline-form), and Sensor Assignment (#sensor-assignment-body rows).
//
// A "snapshot" is a plain, JSON-serializable value the caller builds from
// current DOM field values (see app.js's snapshotFormFields). This module
// only knows how to compare two snapshots and remember the most recently
// "clean" one per tracked form — it never touches the DOM, so it stays
// independently unit-testable and reusable outside the event-listener
// wiring in app.js. Programmatic population/loading should call
// `markClean(snapshot)` with the freshly-populated values so it is never
// mistaken for a user edit; a successful save should do the same with the
// just-saved values so the form reads as clean again.
//
// This module intentionally stops at "is this form dirty" — it does not
// wire up beforeunload/tab-navigation confirmation prompts. That is left
// for a follow-up once the dirty state itself is trustworthy.

// Recursively sorts object keys so two snapshots built from the same fields
// in a different (but semantically equivalent) key order still compare
// equal. Arrays keep their element order since row order for repeater
// tables (e.g. schedule tables, sensor probe rows) is meaningful — adding,
// removing, or reordering a row should count as a change.
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((acc, key) => {
      acc[key] = canonicalize(value[key]);
      return acc;
    }, {});
  }
  return value;
}

function snapshotsEqual(a, b) {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

// A tracker remembers the last snapshot marked "clean" for one form. Plain
// objects/arrays stand in for real field snapshots in tests, so nothing
// here needs a DOM or jsdom environment.
function createDirtyTracker() {
  let baseline = null;
  let hasBaseline = false;
  return {
    // Records `snapshot` as the clean baseline. Call this after
    // programmatic population/loading, or after a successful save, so
    // neither is ever mistaken for a user edit.
    markClean(snapshot) {
      baseline = canonicalize(snapshot);
      hasBaseline = true;
    },
    // True when `snapshot` differs from the last clean baseline. Before any
    // baseline has been recorded (e.g. the form hasn't finished loading
    // yet), nothing is considered dirty.
    isDirty(snapshot) {
      if (!hasBaseline) return false;
      return JSON.stringify(canonicalize(snapshot)) !== JSON.stringify(baseline);
    },
    hasBaseline() {
      return hasBaseline;
    },
    cleanBaseline() {
      return canonicalize(baseline);
    },
    // Drops the baseline (e.g. a terrarium switch invalidates the form
    // entirely before it has been repopulated for the new terrarium).
    reset() {
      baseline = null;
      hasBaseline = false;
    }
  };
}

// Builds one independent tracker per name, so callers can manage several
// forms (Dashboard Configuration, System Engine Settings, Enclosure
// Baseline Settings, Sensor Assignment) under a single registry instead of
// separate loose variables.
function createDirtyTrackerRegistry(names = []) {
  return names.reduce((trackers, name) => {
    trackers[name] = createDirtyTracker();
    return trackers;
  }, {});
}

// True when any tracker in the registry is dirty for the corresponding
// current snapshot in `snapshots` (keyed the same way as `trackers`).
function isAnyDirty(trackers, snapshots) {
  return Object.keys(trackers).some(name => trackers[name].isDirty(snapshots[name]));
}

export {
  canonicalize,
  snapshotsEqual,
  createDirtyTracker,
  createDirtyTrackerRegistry,
  isAnyDirty
};

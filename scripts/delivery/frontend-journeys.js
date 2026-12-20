'use strict';

const MAX_PROJECTED_PATHS = 100;

const LIMITATIONS = Object.freeze([
  'This is a read-only advisory, not authority to schedule or run browser tests.',
  'The bounded source registry is intentionally incomplete; selectionComplete remains false.',
  'Unmatched frontend paths remain unassessed and may have affected journeys not listed here.',
  'A suggested journey is not full coverage and does not waive the required full gate.',
  'The caller must supply paths from its already-pinned Git diff; this helper does not read Git or the worktree.'
]);

const JOURNEYS = Object.freeze([
  { id: 'overview-live-camera', familyId: 'overview-camera-monitor', title: 'Overview live camera', kind: 'smoke', spec: 'tests/smoke/overview-live-camera.spec.js' },
  { id: 'overview-live-monitor-mode', familyId: 'overview-camera-monitor', title: 'Overview live monitor mode', kind: 'smoke', spec: 'tests/smoke/overview-live-monitor-mode.spec.js' },
  { id: 'ex03-overview-timeline', familyId: 'overview-camera-monitor', title: 'Overview timeline', kind: 'smoke', spec: 'tests/smoke/ex03-overview-timeline.spec.js' },
  { id: 'ex03-composed', familyId: 'overview-camera-monitor', title: 'Composed overview', kind: 'smoke', spec: 'tests/smoke/ex03-composed.spec.js' },
  { id: 'first-paint', familyId: 'firstpaint-shell', title: 'First paint shell', kind: 'smoke', spec: 'tests/smoke/first-paint.spec.js' },
  { id: 'reports-progress', familyId: 'reports', title: 'Reports progress', kind: 'smoke', spec: 'tests/smoke/reports-progress.spec.js' },
  { id: 'timelapse-error-placement', familyId: 'timelapse', title: 'Timelapse error placement', kind: 'smoke', spec: 'tests/smoke/timelapse-error-placement.spec.js' },
  { id: 'trends-rolling-window', familyId: 'trends', title: 'Trends rolling window', kind: 'smoke', spec: 'tests/smoke/trends-rolling-window.spec.js' },
  { id: 'style-guide-visual', familyId: 'visual-dependency', title: 'Style guide visual', kind: 'visual', spec: 'tests/visual/style-guide.spec.js' },
  { id: 'ex03-evidence-visual', familyId: 'visual-dependency', title: 'Ex03 evidence visual', kind: 'visual', spec: 'tests/visual/ex03-evidence.spec.js' }
]);

const ALL_SMOKE_IDS = Object.freeze(JOURNEYS.filter(journey => journey.kind === 'smoke').map(journey => journey.id));
const SHARED_VISUAL_IDS = Object.freeze(['style-guide-visual', 'ex03-evidence-visual']);
const SPEC_SOURCE_RULES = JOURNEYS.map(journey => ({
  exact: journey.spec,
  journeyIds: [journey.id],
  familyId: journey.familyId,
  reason: `The changed ${journey.kind} specification defines the ${journey.title.toLowerCase()} browser journey.`
}));

// This is an intentionally small advisory registry, not a source dependency graph.
// Each reason is surfaced so broad/shared matches are not mistaken for proof of coverage.
const SOURCE_RULES = Object.freeze([
  {
    exact: 'public/app/features/overview',
    directory: true,
    familyId: 'overview-camera-monitor',
    journeyIds: ['overview-live-camera', 'overview-live-monitor-mode', 'ex03-overview-timeline', 'ex03-composed'],
    reason: 'Overview feature modules can affect the registered camera, monitor, and overview navigation journeys.'
  },
  {
    exact: 'public/app/features/settings/camera-live.js',
    journeyIds: ['overview-live-camera'],
    familyId: 'overview-camera-monitor',
    reason: 'The live-camera settings module is exercised by the overview live-camera journey.'
  },
  {
    exact: 'public/app/features/settings/live-monitor-mode.js',
    journeyIds: ['overview-live-monitor-mode'],
    familyId: 'overview-camera-monitor',
    reason: 'The monitor-mode settings module is exercised by the overview monitor-mode journey.'
  },
  {
    exact: 'public/html/03-ambient-header.html',
    journeyIds: ['overview-live-camera', 'overview-live-monitor-mode', 'ex03-overview-timeline', 'ex03-composed'],
    familyId: 'overview-camera-monitor',
    reason: 'The ambient header is rendered around the overview surface covered by these registered journeys.'
  },
  {
    exact: 'public/html/02-body-loading-splash.html',
    journeyIds: ['first-paint'],
    familyId: 'firstpaint-shell',
    reason: 'The body loading splash is directly exercised by the first-paint smoke journey.'
  },
  {
    exact: 'public/html/04-banners-sidebar-nav.html',
    journeyIds: ['first-paint'],
    familyId: 'firstpaint-shell',
    reason: 'The banners and sidebar navigation shell are exercised by the first-paint smoke journey.'
  },
  {
    exact: 'public/app/features/reports',
    directory: true,
    journeyIds: ['reports-progress'],
    familyId: 'reports',
    reason: 'Report feature modules are exercised by the reports-progress smoke journey.'
  },
  {
    exact: 'public/html/06-tab-report.html',
    journeyIds: ['reports-progress'],
    familyId: 'reports',
    reason: 'The report tab markup is exercised by the reports-progress smoke journey.'
  },
  {
    exact: 'public/app/features/core/timelapse',
    prefixBoundary: ['.', '-'],
    journeyIds: ['timelapse-error-placement'],
    familyId: 'timelapse',
    reason: 'Timelapse core modules are exercised by the timelapse error-placement smoke journey.'
  },
  {
    exact: 'public/app/features/settings/timelapse',
    prefixBoundary: ['.', '-', '/'],
    journeyIds: ['timelapse-error-placement'],
    familyId: 'timelapse',
    reason: 'Timelapse settings modules are exercised by the timelapse error-placement smoke journey.'
  },
  {
    exact: 'public/html/11-tab-settings-sensors-sighting-timelapse.html',
    journeyIds: ['timelapse-error-placement'],
    familyId: 'timelapse',
    reason: 'The settings timelapse tab markup is exercised by the timelapse error-placement smoke journey.'
  },
  {
    exact: 'public/app/features/trends',
    directory: true,
    journeyIds: ['trends-rolling-window'],
    familyId: 'trends',
    reason: 'Trends feature modules are exercised by the trends rolling-window smoke journey.'
  },
  {
    exact: 'public/html/08-tab-trends.html',
    journeyIds: ['trends-rolling-window'],
    familyId: 'trends',
    reason: 'The trends tab markup is exercised by the trends rolling-window smoke journey.'
  },
  ...['public/style-guide.html', 'public/style-guide.js'].map(exact => ({
    exact,
    journeyIds: SHARED_VISUAL_IDS,
    familyId: 'visual-dependency',
    reason: 'The style guide page is a shared visual reference consumed by both registered visual tests.'
  })),
  {
    exact: 'public/css',
    directory: true,
    journeyIds: [...ALL_SMOKE_IDS, ...SHARED_VISUAL_IDS],
    familyId: 'shared-dependency',
    reason: 'Individual public CSS partials are composed into the shared stylesheet and can affect multiple registered browser surfaces; this broad match is not a complete dependency graph.'
  },
  {
    exact: 'public/index.css',
    journeyIds: [...ALL_SMOKE_IDS, ...SHARED_VISUAL_IDS],
    familyId: 'shared-dependency',
    reason: 'The shared stylesheet can affect multiple registered browser surfaces; this broad match is not a complete dependency graph.'
  },
  {
    exact: 'public/index.html',
    journeyIds: [...ALL_SMOKE_IDS, ...SHARED_VISUAL_IDS],
    familyId: 'shared-dependency',
    reason: 'The shared document entry composes multiple registered browser surfaces; this broad match is not a complete dependency graph.'
  },
  ...SPEC_SOURCE_RULES
]);

const JOURNEY_BY_ID = new Map(JOURNEYS.map(journey => [journey.id, journey]));

function safeRelativePath(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 512
    && !value.startsWith('/')
    && !value.includes('\\')
    && !/[\u0000-\u001f\u007f]/.test(value)
    && value.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

function ruleMatches(rule, file) {
  if (rule.directory) return file.startsWith(`${rule.exact}/`);
  if (rule.prefixBoundary) {
    if (!file.startsWith(rule.exact)) return false;
    return rule.prefixBoundary.includes(file[rule.exact.length]);
  }
  return file === rule.exact;
}

function isFrontendPath(file) {
  return file.startsWith('public/') || file.startsWith('tests/smoke/') || file.startsWith('tests/visual/');
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function buildCommands(journeyIds) {
  const selected = JOURNEYS.filter(journey => journeyIds.includes(journey.id));
  const smoke = selected.filter(journey => journey.kind === 'smoke');
  const visual = selected.filter(journey => journey.kind === 'visual');
  const commands = [];

  if (smoke.length) {
    const specs = smoke.map(journey => journey.spec);
    commands.push({
      kind: 'smoke',
      journeyIds: smoke.map(journey => journey.id),
      command: `npx --no-install playwright test --config=playwright.smoke.config.js ${specs.join(' ')} --workers=4`
    });
  }

  if (visual.length) {
    const specs = visual.map(journey => journey.spec);
    commands.push({
      kind: 'visual',
      journeyIds: visual.map(journey => journey.id),
      command: `npx --no-install playwright test --config=playwright.config.js ${specs.join(' ')} --workers=1`
    });
  }

  return commands;
}

function frontendAdvisory(paths) {
  const inputPaths = Array.isArray(paths) ? paths : [];
  const normalizedPaths = [...new Set(inputPaths.filter(safeRelativePath))].sort(compareStrings);
  const matchedSources = [];
  const unassessedFrontendPaths = [];
  const selectedJourneyIds = new Set();
  let matchedSourceCount = 0;
  let unassessedFrontendPathCount = 0;

  for (const file of normalizedPaths) {
    const matchingRules = SOURCE_RULES.filter(rule => ruleMatches(rule, file));
    if (matchingRules.length === 0) {
      if (isFrontendPath(file)) {
        unassessedFrontendPathCount += 1;
        if (unassessedFrontendPaths.length < MAX_PROJECTED_PATHS) unassessedFrontendPaths.push(file);
      }
      continue;
    }

    for (const rule of matchingRules) {
      for (const id of rule.journeyIds) selectedJourneyIds.add(id);
      matchedSourceCount += 1;
      if (matchedSources.length < MAX_PROJECTED_PATHS) {
        matchedSources.push({
          path: file,
          familyId: rule.familyId,
          reason: rule.reason,
          journeyIds: [...rule.journeyIds]
        });
      }
    }
  }

  const journeys = JOURNEYS.filter(journey => selectedJourneyIds.has(journey.id)).map(journey => {
    const sourceMatches = matchedSources.filter(source => source.journeyIds.includes(journey.id));
    return {
      id: journey.id,
      familyId: journey.familyId,
      title: journey.title,
      sourcePaths: [...new Set(sourceMatches.map(source => source.path))].sort(compareStrings),
      reasons: [...new Set(sourceMatches.map(source => source.reason))]
    };
  });
  const journeyIds = journeys.map(journey => journey.id);

  return {
    authority: false,
    selectionComplete: false,
    fullGateRequired: true,
    limitations: [...LIMITATIONS],
    matchedSources,
    matchedSourceCount,
    unassessedFrontendPaths,
    unassessedFrontendPathCount,
    matchedSourcesTruncated: matchedSourceCount > matchedSources.length
      || unassessedFrontendPathCount > unassessedFrontendPaths.length,
    journeys,
    commands: buildCommands(journeyIds)
  };
}

function hasExactKeys(value, keys) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.keys(value).sort().join('\0') === [...keys].sort().join('\0');
}

function projectFrontendAdvisory(value) {
  const rootKeys = [
    'authority', 'selectionComplete', 'fullGateRequired', 'limitations', 'matchedSources',
    'matchedSourceCount', 'unassessedFrontendPaths', 'unassessedFrontendPathCount',
    'matchedSourcesTruncated', 'journeys', 'commands'
  ];
  if (!hasExactKeys(value, rootKeys)
    || value.authority !== false
    || value.selectionComplete !== false
    || value.fullGateRequired !== true
    || typeof value.matchedSourcesTruncated !== 'boolean'
    || !Array.isArray(value.limitations)
    || !Array.isArray(value.matchedSources)
    || !Array.isArray(value.unassessedFrontendPaths)
    || !Array.isArray(value.journeys)
    || !Array.isArray(value.commands)
    || !Number.isSafeInteger(value.matchedSourceCount)
    || value.matchedSourceCount < value.matchedSources.length
    || !Number.isSafeInteger(value.unassessedFrontendPathCount)
    || value.unassessedFrontendPathCount < value.unassessedFrontendPaths.length
    || value.matchedSources.length > MAX_PROJECTED_PATHS
    || value.unassessedFrontendPaths.length > MAX_PROJECTED_PATHS) {
    return { valid: false, error: 'malformed-frontend-advisory' };
  }

  if (value.matchedSources.some(source => !hasExactKeys(source, ['path', 'familyId', 'reason', 'journeyIds'])
    || !safeRelativePath(source.path)
    || typeof source.familyId !== 'string'
    || typeof source.reason !== 'string'
    || !Array.isArray(source.journeyIds)
    || source.journeyIds.some(id => !JOURNEY_BY_ID.has(id)))) {
    return { valid: false, error: 'malformed-frontend-advisory' };
  }

  if (value.unassessedFrontendPaths.some(file => !safeRelativePath(file))) {
    return { valid: false, error: 'malformed-frontend-advisory' };
  }

  const providedJourneyIds = value.journeys.map(journey => journey && journey.id);
  const canonicalJourneyIds = JOURNEYS.filter(journey => providedJourneyIds.includes(journey.id)).map(journey => journey.id);
  if (JSON.stringify(providedJourneyIds) !== JSON.stringify(canonicalJourneyIds)
    || value.journeys.some(journey => !hasExactKeys(journey, ['id', 'familyId', 'title', 'sourcePaths', 'reasons'])
      || !JOURNEY_BY_ID.has(journey.id)
      || journey.familyId !== JOURNEY_BY_ID.get(journey.id).familyId
      || journey.title !== JOURNEY_BY_ID.get(journey.id).title
      || !Array.isArray(journey.sourcePaths)
      || journey.sourcePaths.length > MAX_PROJECTED_PATHS
      || journey.sourcePaths.some(file => !safeRelativePath(file))
      || !Array.isArray(journey.reasons)
      || journey.reasons.some(reason => typeof reason !== 'string'))
    || JSON.stringify(buildCommands(providedJourneyIds)) !== JSON.stringify(value.commands)
    || JSON.stringify(value.limitations) !== JSON.stringify(LIMITATIONS)) {
    return { valid: false, error: 'malformed-frontend-advisory' };
  }

  const inputPaths = [
    ...value.matchedSources.map(source => source.path),
    ...value.unassessedFrontendPaths
  ];
  const canonical = frontendAdvisory(inputPaths);
  if (value.matchedSourcesTruncated) {
    const visiblePathsAreCanonical = JSON.stringify(canonical.matchedSources) === JSON.stringify(value.matchedSources)
      && JSON.stringify(canonical.unassessedFrontendPaths) === JSON.stringify(value.unassessedFrontendPaths);
    const exceededPathBudget = value.matchedSourceCount > MAX_PROJECTED_PATHS
      || value.unassessedFrontendPathCount > MAX_PROJECTED_PATHS;
    if (!visiblePathsAreCanonical || !exceededPathBudget) {
      return { valid: false, error: 'malformed-frontend-advisory' };
    }
    return { valid: false, error: 'frontend-advisory-budget', selectionComplete: false };
  }

  if (canonical.matchedSourcesTruncated || JSON.stringify(canonical) !== JSON.stringify(value)) {
    return { valid: false, error: 'malformed-frontend-advisory' };
  }

  return {
    valid: true,
    value: {
      authority: false,
      selectionComplete: false,
      fullGateRequired: true,
      limitations: [...LIMITATIONS],
      matchedSources: canonical.matchedSources.map(source => ({
        path: source.path,
        familyId: source.familyId,
        reason: source.reason
      })),
      unassessedFrontendPaths: [...canonical.unassessedFrontendPaths],
      journeys: canonical.journeys.map(journey => ({
        id: journey.id,
        familyId: journey.familyId,
        title: journey.title,
        sourcePaths: [...journey.sourcePaths],
        reasons: [...journey.reasons]
      })),
      commands: canonical.commands.map(command => ({
        kind: command.kind,
        journeyIds: [...command.journeyIds],
        command: command.command
      }))
    }
  };
}

module.exports = {
  frontendAdvisory,
  projectFrontendAdvisory
};

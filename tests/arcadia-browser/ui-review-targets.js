'use strict';

const TARGET_DEFINITIONS = Object.freeze([
  Object.freeze({ id: 'overview', kind: 'page', protected: true, tab: 'tab-overview', ready: '#overview-grid .overview-card' }),
  Object.freeze({ id: 'timeline', kind: 'page', protected: true, tab: 'tab-timeline', ready: '#timeline-list .timeline-entry' }),
  Object.freeze({ id: 'trends', kind: 'page', protected: true, tab: 'tab-trends', ready: '#sensor-trends-card[aria-busy="false"]' }),
  Object.freeze({ id: 'reports', kind: 'page', protected: true, tab: 'tab-reports', ready: '#reports-form' }),
  Object.freeze({ id: 'settings/setup-hardware', kind: 'page', protected: true, tab: 'tab-settings', settings: 'setup-hardware', panel: '#settings-subpage-setup-hardware', ready: '#setup-validation-section' }),
  Object.freeze({ id: 'settings/timelapse-capture', kind: 'page', protected: true, tab: 'tab-settings', settings: 'timelapse-capture', panel: '#settings-subpage-timelapse-capture', ready: '#timelapse-settings-section' }),
  Object.freeze({ id: 'settings/residents-care', kind: 'page', protected: true, tab: 'tab-settings', settings: 'residents-care', panel: '#settings-subpage-residents-care-baseline', ready: '#settings-residents-section' }),
  Object.freeze({ id: 'settings/environmental-setup', kind: 'page', protected: true, tab: 'tab-settings', settings: 'environmental-setup', panel: '#settings-subpage-environmental-setup-baseline', ready: '#settings-environment-targets' }),
  Object.freeze({ id: 'settings/bioactive-inventory', kind: 'page', protected: true, tab: 'tab-settings', settings: 'bioactive-inventory', panel: '#settings-subpage-bioactive-inventory-baseline', ready: '#settings-bioactive-section' }),
  Object.freeze({ id: 'settings/data-support', kind: 'page', protected: true, tab: 'tab-settings', settings: 'data-support', panel: '#settings-subpage-data-support', ready: '#support-diagnostics-section' }),
  Object.freeze({ id: 'login', kind: 'page', protected: false, ready: '#auth-form' })
]);

const TARGET_IDS = Object.freeze(TARGET_DEFINITIONS.map(target => target.id));
const TARGET_BY_ID = new Map(TARGET_DEFINITIONS.map(target => [target.id, target]));
const SETTINGS_TARGET_IDS = Object.freeze(TARGET_IDS.filter(id => id.startsWith('settings/')));
const PROTECTED_TARGET_IDS = Object.freeze(TARGET_IDS.filter(id => TARGET_BY_ID.get(id).protected));
const VIEWPORTS = Object.freeze(['desktop', 'mobile']);

function unique(values) {
  return [...new Set(values)];
}

function splitList(value) {
  return String(value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function readOptionValue(argv, index, inlineValue, errors, option) {
  if (inlineValue !== undefined) return { value: inlineValue, nextIndex: index };
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    errors.push(`${option} requires a value.`);
    return { value: '', nextIndex: index };
  }
  return { value, nextIndex: index + 1 };
}

function parseUiReviewArgs(argv = []) {
  const pages = [];
  const viewports = [];
  const errors = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--changed') {
      continue;
    }

    const [option, inlineValue] = argument.startsWith('--') && argument.includes('=')
      ? [argument.slice(0, argument.indexOf('=')), argument.slice(argument.indexOf('=') + 1)]
      : [argument, undefined];
    if (option === '--page') {
      const parsed = readOptionValue(argv, index, inlineValue, errors, option);
      index = parsed.nextIndex;
      pages.push(...splitList(parsed.value));
    } else if (option === '--viewport') {
      const parsed = readOptionValue(argv, index, inlineValue, errors, option);
      index = parsed.nextIndex;
      viewports.push(...splitList(parsed.value));
    } else {
      errors.push(`Unknown option: ${argument}`);
    }
  }

  const uniquePages = unique(pages);
  const uniqueViewports = unique(viewports.length ? viewports : ['desktop']);
  for (const page of uniquePages) {
    if (!TARGET_BY_ID.has(page)) {
      errors.push(`Unknown target: ${page}. Use one of: ${TARGET_IDS.join(', ')}.`);
    }
  }
  for (const viewport of uniqueViewports) {
    if (!VIEWPORTS.includes(viewport)) {
      errors.push(`Unknown viewport: ${viewport}. Use desktop, mobile, or both.`);
    }
  }
  if (!uniquePages.length && !argv.includes('--changed')) {
    errors.push('Choose at least one --page target or pass --changed for impact-based selection.');
  }

  return {
    pages: uniquePages,
    viewports: uniqueViewports,
    changed: argv.includes('--changed'),
    errors: unique(errors)
  };
}

function allSettings() {
  return [...SETTINGS_TARGET_IDS];
}

function allProtected() {
  return [...PROTECTED_TARGET_IDS];
}

function classifyChangedFile(file) {
  const normalized = String(file || '').replaceAll('\\', '/').replace(/^\.\//, '');

  if (
    normalized === '.gitignore' ||
    normalized === 'package.json' ||
    normalized === 'package-lock.json' ||
    normalized === 'playwright.arcadia.config.js' ||
    normalized === 'playwright.ui-review.config.js' ||
    normalized.startsWith('docs/') ||
    normalized.startsWith('tests/')
  ) {
    return { classification: 'review-infrastructure', targetIds: [], reason: 'review tooling or documentation' };
  }

  if (
    normalized === 'public/index.html' ||
    normalized === 'public/index.css' ||
    normalized === 'public/app.js' ||
    normalized === 'public/components.js' ||
    normalized.startsWith('public/html/') ||
    normalized.startsWith('public/css/') ||
    normalized.startsWith('public/app/core/') ||
    normalized.startsWith('public/app/features/core/')
  ) {
    return { classification: 'shared-protected-ui', targetIds: allProtected(), reason: 'shared app shell or frontend runtime' };
  }

  if (
    normalized === 'lib/services/auth.js' ||
    normalized === 'routes/auth.js' ||
    normalized.startsWith('lib/middleware/local-auth-gate') ||
    normalized.startsWith('lib/local-auth') ||
    normalized.startsWith('lib/auth-v2/')
  ) {
    return {
      classification: 'authentication-ui',
      targetIds: ['login', 'settings/data-support'],
      reason: 'Local Auth or account-management UI'
    };
  }

  if (
    normalized.startsWith('public/app/features/report/') ||
    normalized.startsWith('public/app/features/overview/') ||
    normalized.startsWith('public/app/features/evidence-review/')
  ) {
    return { classification: 'overview', targetIds: ['overview'], reason: 'Overview feature' };
  }

  if (
    normalized.startsWith('public/app/features/observations/') ||
    normalized.startsWith('public/app/features/uploads/') ||
    normalized.startsWith('public/app/features/timeline/')
  ) {
    return { classification: 'timeline', targetIds: ['timeline'], reason: 'Timeline feature' };
  }

  if (normalized.startsWith('public/app/features/reports/')) {
    return { classification: 'reports', targetIds: ['reports'], reason: 'Reports feature' };
  }

  if (normalized.startsWith('public/app/features/fleet-review/')) {
    return {
      classification: 'fleet-review',
      targetIds: ['overview', 'reports'],
      reason: 'Fleet review queue shared by Overview and Reports'
    };
  }

  if (normalized.startsWith('public/app/features/troubleshooter/')) {
    return {
      classification: 'troubleshooter',
      targetIds: ['reports', 'settings/data-support'],
      reason: 'System troubleshooter hosted in Reports and launched from Data & Support'
    };
  }

  if (normalized.startsWith('public/app/features/keeper-ai/')) {
    return {
      classification: 'keeper-ai',
      targetIds: ['overview', 'reports', 'settings/data-support'],
      reason: 'Keeper AI surfaces across Overview, Reports, and Data & Support'
    };
  }

  if (
    normalized.startsWith('public/app/features/backup-restore/') ||
    normalized === 'public/app/features/data-protection.js'
  ) {
    return {
      classification: 'data-support',
      targetIds: ['settings/data-support'],
      reason: 'Backup, restore, and Data & Support feature'
    };
  }

  if (normalized === 'public/app/features/experimental-features.js') {
    return {
      classification: 'experimental-features',
      targetIds: ['reports', ...allSettings()],
      reason: 'Experimental feature switches and gated surfaces'
    };
  }

  if (normalized.startsWith('public/app/features/trends/')) {
    return { classification: 'trends', targetIds: ['trends'], reason: 'Trends feature' };
  }

  if (normalized.startsWith('public/app/features/settings/')) {
    return { classification: 'settings', targetIds: allSettings(), reason: 'Settings feature' };
  }

  if (normalized.startsWith('public/app/features/residents/')) {
    return {
      classification: 'resident-care',
      targetIds: ['overview', 'settings/residents-care'],
      reason: 'resident and care data shared by Overview and Settings'
    };
  }

  return { classification: 'unresolved', targetIds: [], reason: 'no conservative target rule' };
}

function guidance(unresolvedFiles) {
  return [
    `No screenshots were captured because these changed files have no conservative UI target mapping: ${unresolvedFiles.join(', ')}.`,
    'Add a narrow impact rule in ui-review-targets.js or rerun with an explicit --page target.'
  ].join(' ');
}

function resolveUiReviewTargets(options = {}, { allowHarnessFixture = true } = {}) {
  const pages = unique(options.pages || []);
  const viewports = unique(options.viewports || ['desktop']);
  const errors = [...(options.errors || [])];

  if (errors.length) return { targets: [], viewports, errors, changedFiles: [], mappings: [] };

  if (pages.length) {
    return {
      mode: 'explicit',
      targets: pages.map(id => TARGET_BY_ID.get(id)).filter(Boolean),
      viewports,
      errors: [],
      changedFiles: options.changed ? [...(options.changedFiles || [])] : [],
      mappings: [],
      note: options.changed
        ? 'Explicit targets take precedence; changed-file expansion was not applied.'
        : null
    };
  }

  if (!options.changed) {
    return {
      mode: 'none',
      targets: [],
      viewports,
      errors: ['No target selection resolved. Pass --page or --changed.'],
      changedFiles: [],
      mappings: []
    };
  }

  const changedFiles = unique((options.changedFiles || []).map(file => String(file).replaceAll('\\', '/')));
  const mappings = changedFiles.map(file => ({ file, ...classifyChangedFile(file) }));
  const unresolvedFiles = mappings.filter(mapping => mapping.classification === 'unresolved').map(mapping => mapping.file);
  if (unresolvedFiles.length) {
    return { mode: 'changed', targets: [], viewports, errors: [guidance(unresolvedFiles)], changedFiles, mappings };
  }

  const resolvedIds = TARGET_IDS.filter(id => mappings.some(mapping => mapping.targetIds.includes(id)));
  let note = null;
  if (!resolvedIds.length && allowHarnessFixture && changedFiles.length && mappings.every(mapping => mapping.classification === 'review-infrastructure')) {
    resolvedIds.push('trends');
    note = 'Only review-harness files changed; using the deterministic Trends fixture target.';
  }

  if (!resolvedIds.length) {
    return {
      mode: 'changed',
      targets: [],
      viewports,
      errors: [guidance(changedFiles.length ? changedFiles : ['(no changed files)'])],
      changedFiles,
      mappings
    };
  }

  return {
    mode: 'changed',
    targets: resolvedIds.map(id => TARGET_BY_ID.get(id)),
    viewports,
    errors: [],
    changedFiles,
    mappings,
    note
  };
}

module.exports = {
  TARGET_DEFINITIONS,
  TARGET_IDS,
  classifyChangedFile,
  parseUiReviewArgs,
  resolveUiReviewTargets
};

'use strict';

// Structural guardrail for the "no silent analytics; explicit opt-in observability and diagnostics
// only" program decision (originally Amora 2.0 A2-11 Part D, updated to permit strictly opt-in,
// default-off Sentry backend and browser observability behind explicit configuration):
//   1. No silent analytics or tracking SDK package is a dependency.
//   2. `@sentry/node` remains inert (never initializes) unless `SENTRY_DSN` is explicitly set and
//      locks down PII/body/cookie/query/local-variable collection by default.
//   3. No passive-tracking call pattern (a beacon-style network call, a generic analytics event
//      call, or an inline third-party analytics tag/script reference) appears in shipped source.

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..');

// Known analytics/telemetry/error-tracking SDK package names. Not exhaustive by design — this is
// a denylist of common offenders, reviewed and extended deliberately (never silently) if a real
// dependency need ever arises.
const DENYLISTED_PACKAGES = [
  'analytics', 'analytics-node', '@segment/analytics-node', '@segment/analytics-next',
  'react-ga', 'react-ga4', 'universal-analytics', 'ga-lite',
  'mixpanel', 'mixpanel-browser',
  'amplitude-js', '@amplitude/analytics-browser', '@amplitude/analytics-node',
  'posthog-js', 'posthog-node',
  '@sentry/react', '@sentry/nextjs',
  '@sentry/replay', '@sentry/replay-canvas', '@sentry/feedback', '@sentry/profiling-node',
  'fullstory', '@fullstory/browser',
  'hotjar',
  'heap',
  'bugsnag', '@bugsnag/js',
  'rollbar',
  'logrocket',
  '@datadog/browser-rum', 'dd-trace',
  'newrelic',
  'clarity-js',
  'matomo-tracker'
];

// Passive-tracking call patterns. Each has a short label used in failure messages.
const TRACKING_CALL_PATTERNS = [
  { label: 'beacon-style network call', pattern: /\bnavigator\s*\.\s*sendBeacon\s*\(/ },
  {
    label: 'generic analytics event call',
    pattern: /\b(?:window\s*\.\s*)?(?:analytics|mixpanel|amplitude|posthog|heap|gtag|_gaq)\s*(?:\.\s*(?:track|page|identify|capture|send|event)\s*\(|\()/
  },
  { label: 'GTM/analytics dataLayer push', pattern: /\bdataLayer\s*\.\s*push\s*\(/ },
  {
    label: 'inline third-party analytics tag/script reference',
    pattern: /(googletagmanager\.com|google-analytics\.com|connect\.facebook\.net|cdn\.segment\.com|cdn\.mxpnl\.com|static\.hotjar\.com|cdn\.amplitude\.com|app\.posthog\.com|browser\.sentry-cdn\.com)/
  }
];

const SOURCE_PATHS = ['public', 'lib', 'routes', 'server.js'];
const SOURCE_EXTENSIONS = new Set(['.js', '.html', '.mjs', '.cjs']);

function trackedSourceFiles({ cwd = REPO_ROOT, execImpl = execFileSync } = {}) {
  const deleted = new Set(execImpl('git', ['ls-files', '--deleted', '--', ...SOURCE_PATHS], { cwd, encoding: 'utf8' }).split('\n'));
  return execImpl(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_PATHS],
    { cwd, encoding: 'utf8' }
  )
    .split('\n')
    .map(file => file.trim())
    .filter(Boolean)
    .filter(file => !deleted.has(file))
    .filter(file => SOURCE_EXTENSIONS.has(path.posix.extname(file).toLowerCase()));
}

function readPackageJson() {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
}

describe('no silent analytics contract', () => {
  test('package.json declares no analytics/telemetry/error-tracking dependency', () => {
    const pkg = readPackageJson();
    const declared = new Set([
      ...Object.keys(pkg.dependencies || {}),
      ...Object.keys(pkg.devDependencies || {})
    ]);
    const found = DENYLISTED_PACKAGES.filter(name => declared.has(name));
    expect(found).toEqual([]);
  });

  test('optional @sentry/node integration stays inert without SENTRY_DSN and disables PII collection', () => {
    const { initializeSentry, buildSentryOptions, resolveBrowserSentryConfig } = require('../lib/sentry-bootstrap');
    const init = jest.fn();
    expect(initializeSentry({ env: {}, sentryImpl: { init }, allowInTest: true })).toBeNull();
    expect(initializeSentry({ env: { SENTRY_DSN: '   ' }, sentryImpl: { init }, allowInTest: true })).toBeNull();
    expect(init).not.toHaveBeenCalled();
    expect(resolveBrowserSentryConfig({})).toEqual({ enabled: false });
    expect(resolveBrowserSentryConfig({ SENTRY_DSN: 'x', SENTRY_BROWSER_ENABLED: '0' }, { allowInTest: true }))
      .toEqual({ enabled: false });

    const options = buildSentryOptions({ env: { SENTRY_DSN: 'https://key@o1.ingest.us.sentry.io/1' } });
    expect(options.includeServerName).toBe(false);
    expect(options.dataCollection).toMatchObject({
      userInfo: false,
      cookies: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      stackFrameVariables: false
    });
  });

  test('the denylist itself is non-empty and lowercase (guards against a silently emptied list)', () => {
    expect(DENYLISTED_PACKAGES.length).toBeGreaterThan(0);
    expect(DENYLISTED_PACKAGES.every(name => name === name.toLowerCase())).toBe(true);
  });

  test('no shipped app source or root runtime entrypoint contains a passive-tracking call pattern', () => {
    const files = trackedSourceFiles();
    expect(files.length).toBeGreaterThan(0);

    const violations = [];
    for (const file of files) {
      const content = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
      for (const { label, pattern } of TRACKING_CALL_PATTERNS) {
        if (pattern.test(content)) violations.push(`${file}: ${label}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('the tracking-call scan itself detects each denylisted pattern (guards against a silently broken regex)', () => {
    const samples = {
      'beacon-style network call': 'navigator.sendBeacon("/collect", data);',
      'generic analytics event call': "analytics.track('event_name', {});",
      'GTM/analytics dataLayer push': "dataLayer.push({event: 'pageview'});",
      'inline third-party analytics tag/script reference': '<script src="https://www.googletagmanager.com/gtag/js"></script>'
    };
    for (const { label, pattern } of TRACKING_CALL_PATTERNS) {
      expect(pattern.test(samples[label])).toBe(true);
    }
    expect(TRACKING_CALL_PATTERNS.every(({ pattern }) => !pattern.test('const total = subtotal + tax;'))).toBe(true);
  });

  test('trackedSourceFiles returns supported app/runtime source extensions only', () => {
    const files = trackedSourceFiles({
      execImpl: (_cmd, args) => args.includes('--deleted') ? 'lib/deleted.js\n' : [
        'public/app.js',
        'public/index.html',
        'lib/example.mjs',
        'routes/example.cjs',
        'server.js',
        'lib/deleted.js',
        'public/timelapse.mp4',
        ''
      ].join('\n')
    });
    expect(files).toEqual([
      'public/app.js',
      'public/index.html',
      'lib/example.mjs',
      'routes/example.cjs',
      'server.js'
    ]);
  });
});

'use strict';

const fs = require('fs');
const path = require('path');
const {
  registerUiReviewRun,
  releaseUiReviewRun
} = require('./arcadia-browser/ui-review-cli');
const {
  TARGET_IDS,
  classifyChangedFile,
  parseUiReviewArgs,
  resolveUiReviewTargets
} = require('./arcadia-browser/ui-review-targets');

test('parses repeated and comma-separated canonical pages and viewports', () => {
  const parsed = parseUiReviewArgs([
    '--page', 'trends,settings/residents-care',
    '--page=login',
    '--viewport', 'desktop,mobile'
  ]);

  expect(parsed).toEqual({
    pages: ['trends', 'settings/residents-care', 'login'],
    viewports: ['desktop', 'mobile'],
    changed: false,
    errors: []
  });
  expect(resolveUiReviewTargets(parsed).targets.map(target => target.id)).toEqual(parsed.pages);
});

test('rejects unknown targets, viewports, missing values, and empty selection', () => {
  const parsed = parseUiReviewArgs(['--page', 'mystery', '--viewport', 'phone', '--wat']);
  expect(parsed.errors).toEqual(expect.arrayContaining([
    expect.stringContaining('Unknown target: mystery'),
    expect.stringContaining('Unknown viewport: phone'),
    expect.stringContaining('Unknown option: --wat')
  ]));
  expect(parseUiReviewArgs(['--page']).errors).toEqual(expect.arrayContaining([
    expect.stringContaining('--page requires a value')
  ]));
  expect(parseUiReviewArgs([]).errors).toEqual(expect.arrayContaining([
    expect.stringContaining('Choose at least one')
  ]));
});

test('explicit targets take precedence over changed-file expansion', () => {
  const parsed = parseUiReviewArgs(['--page', 'timeline', '--changed']);
  const resolved = resolveUiReviewTargets({
    ...parsed,
    changedFiles: ['public/index.css', 'public/app/features/trends/trends.js']
  });

  expect(resolved.mode).toBe('explicit');
  expect(resolved.targets.map(target => target.id)).toEqual(['timeline']);
  expect(resolved.note).toMatch(/Explicit targets take precedence/);
});

test('changed mode resolves narrow feature impacts and shared protected UI', () => {
  const narrow = resolveUiReviewTargets({
    ...parseUiReviewArgs(['--changed']),
    changedFiles: ['public/app/features/trends/trends.js']
  });
  expect(narrow.targets.map(target => target.id)).toEqual(['trends']);

  const shared = resolveUiReviewTargets({
    ...parseUiReviewArgs(['--changed']),
    changedFiles: ['public/index.css']
  });
  expect(shared.targets.map(target => target.id)).toEqual(TARGET_IDS.filter(id => id !== 'login'));
});

test('a Reports edit and an explicit Reports capture exercise the current authenticated tab', () => {
  const changed = resolveUiReviewTargets({
    ...parseUiReviewArgs(['--changed']),
    changedFiles: ['public/app/features/reports/weekly.js', 'public/app/features/reports/state.js']
  });
  expect(changed.errors).toEqual([]);
  expect(changed.targets).toEqual([expect.objectContaining({ id: 'reports', tab: 'tab-reports', protected: true })]);
  const request = parseUiReviewArgs(['--page', 'overview,reports,settings/data-support', '--viewport', 'desktop,mobile']);
  expect(request.errors).toEqual([]);
  const targets = resolveUiReviewTargets(request).targets;
  expect(targets.map(target => target.id)).toEqual(request.pages);
  expect(targets[1]).toEqual(changed.targets[0]);
  expect(targets[2].ready).not.toBe('#data-protection-section');
});

test('changed mode fails closed for an unmapped source file', () => {
  const resolved = resolveUiReviewTargets({
    ...parseUiReviewArgs(['--changed']),
    changedFiles: ['lib/service-with-unknown-ui-impact.js']
  });

  expect(resolved.targets).toHaveLength(0);
  expect(resolved.errors[0]).toMatch(/no conservative UI target mapping/);
  expect(resolved.errors[0]).toMatch(/rerun with an explicit --page target/);
});

test('review-infrastructure-only changes use the deterministic fixture target', () => {
  const resolved = resolveUiReviewTargets({
    ...parseUiReviewArgs(['--changed']),
    changedFiles: [
      '.gitignore',
      'package.json',
      'playwright.arcadia.config.js',
      'playwright.ui-review.config.js',
      'docs/features/targeted-ui-review.md',
      'tests/arcadia-browser/ui-review.spec.js'
    ]
  });

  expect(resolved.targets.map(target => target.id)).toEqual(['trends']);
  expect(resolved.note).toMatch(/deterministic Trends fixture/);
});

test('changed-file classifier keeps auth and settings mappings explicit', () => {
  expect(classifyChangedFile('lib/services/auth.js').targetIds).toEqual(['login', 'settings/data-support']);
  expect(classifyChangedFile('public/app/features/settings/constants.js').targetIds).toEqual([
    'settings/setup-hardware',
    'settings/timelapse-capture',
    'settings/residents-care',
    'settings/environmental-setup',
    'settings/bioactive-inventory',
    'settings/data-support'
  ]);
});

test('three active contenders select one deterministic winner and release its marker', () => {
  const registryDir = path.join(__dirname, '.tmp', `ui-review-active-test-${process.pid}`);
  fs.rmSync(registryDir, { recursive: true, force: true });
  const liveOwners = new Set([303, 202, 101]);
  const isProcessAlive = owner => liveOwners.has(owner.pid);
  let winner;
  try {
    const registrations = [
      registerUiReviewRun({ registryDir, runId: 'z-first', pid: 303, startedAtMs: 1, settleMs: 0, isProcessAlive }),
      registerUiReviewRun({ registryDir, runId: 'm-second', pid: 202, startedAtMs: 2, settleMs: 0, isProcessAlive }),
      registerUiReviewRun({ registryDir, runId: 'a-third', pid: 101, startedAtMs: 3, settleMs: 0, isProcessAlive })
    ];

    expect(registrations.map(registration => registration.acquired)).toEqual([true, false, false]);
    expect(registrations[1].message).toMatch(/already running \(PID 303, run z-first\)/);
    expect(registrations[2].message).toMatch(/already running \(PID 303, run z-first\)/);
    expect(registrations.slice(1).map(registration => fs.existsSync(registration.markerPath))).toEqual([false, false]);
    expect(fs.existsSync(registrations[0].markerPath)).toBe(true);
    winner = registrations[0];
  } finally {
    releaseUiReviewRun(winner);
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
  expect(winner).toBeDefined();
  expect(fs.existsSync(winner.markerPath)).toBe(false);
});

test('active-run registration prunes a stale owner before selecting the new run', () => {
  const registryDir = path.join(__dirname, '.tmp', `ui-review-stale-test-${process.pid}`);
  fs.rmSync(registryDir, { recursive: true, force: true });
  fs.mkdirSync(registryDir, { recursive: true });
  const stalePath = path.join(registryDir, 'stale.json');
  fs.writeFileSync(stalePath, JSON.stringify({ runId: 'stale', pid: 999, startedAtMs: 1, processStartToken: 'old' }));
  let current;
  try {
    current = registerUiReviewRun({
      registryDir,
      runId: 'current',
      pid: process.pid,
      startedAtMs: 2,
      settleMs: 0,
      isProcessAlive: owner => owner.runId === 'current'
    });
    expect(current.acquired).toBe(true);
    expect(fs.existsSync(stalePath)).toBe(false);
    expect(fs.existsSync(current.markerPath)).toBe(true);
  } finally {
    releaseUiReviewRun(current);
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

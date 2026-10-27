const {
  fs,
  os,
  path,
  childProcess,
  TEST_TMP_ROOT,
  tempDir,
  quietLogger,
  fakeSpawn
} = require('./scripts-helpers');

describe('script helpers', () => {
  afterAll(() => {
    fs.rmSync(TEST_TMP_ROOT, { recursive: true, force: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('migrates environment schedule files only when apply is set', () => {
    const dir = tempDir();
    const file = path.join(dir, 'enclosure_baseline.json');
    fs.writeFileSync(file, JSON.stringify({
      schedules: {
        main_lights: [{ time: '7:00am', action: 'ON' }, { time: '7:00pm', action: 'OFF' }]
      }
    }), 'utf8');

    const migrate = require('../scripts/migrate-environment-events');
    expect(migrate.argValue('--file', null, ['node', 'script', `--file=${file}`])).toBe(file);
    expect(migrate.baselinePath({ argv: ['node', 'script', `--file=${file}`] })).toBe(file);
    expect(migrate.baselinePath({ argv: ['node', 'script', '--terrarium=primary'], env: { NOTES_DIR: dir } }))
      .toBe(path.join(dir, 'primary', 'enclosure_baseline.json'));

    const logger = quietLogger();
    const dryRun = migrate.main({ argv: ['node', 'script', `--file=${file}`], logger });
    expect(dryRun).toMatchObject({ file, apply: false, changed: true });
    expect(fs.readFileSync(file, 'utf8')).toContain('7:00am');

    const applied = migrate.main({ argv: ['node', 'script', `--file=${file}`, '--apply'], logger });
    expect(applied).toMatchObject({ file, apply: true, changed: true });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.schedules.main_lights).toMatchObject([{
      start_time: '07:00', end_time: '19:00', timing_mode: 'wall_clock_end'
    }]);

    fs.writeFileSync(file, JSON.stringify({
      schedules: { mist_king: [{ start_time: '01:30', duration_minutes: 120, label: 'Elapsed mist' }] }
    }), 'utf8');
    expect(migrate.main({ argv: ['node', 'script', `--file=${file}`, '--apply'], logger }))
      .toMatchObject({ changed: true });
    const durationSaved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(durationSaved.schedules.mist_king[0]).toMatchObject({
      start_time: '01:30', end_time: '03:30', duration_minutes: 120, timing_mode: 'duration'
    });
    expect(migrate.main({ argv: ['node', 'script', `--file=${file}`, '--apply'], logger }))
      .toMatchObject({ changed: false });

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('classifies design drift files and review bypasses without exiting', () => {
    const design = require('../scripts/check-design-drift');
    const logger = quietLogger();

    expect(design.designFilesFor(['README.md'])).toEqual([]);
    expect(design.checkDesignDrift(['README.md'], { logger })).toMatchObject({ ok: true, designFiles: [] });

    const designFiles = ['public/app.js'];
    expect(design.checkDesignDrift(designFiles, { env: {}, logger })).toMatchObject({ ok: false, designFiles });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Design guide not staged'));

    expect(design.inlineFormStyleViolations(['public/index.html'], {
      readFileSyncImpl: () => '<label style="font-size:0.8rem">Name</label>\n<input style="padding:8px">'
    })).toEqual([
      { file: 'public/index.html', line: 1, content: '<label style="font-size:0.8rem">' },
      { file: 'public/index.html', line: 2, content: '<input style="padding:8px">' }
    ]);
    expect(design.inlineFormStyleViolations(['public/index.html'], {
      readFileSyncImpl: () => '<input style=padding:8px>\n<button style=font-size:1rem>Bad</button>'
    })).toEqual([
      { file: 'public/index.html', line: 1, content: '<input style=padding:8px>' },
      { file: 'public/index.html', line: 2, content: '<button style=font-size:1rem>' }
    ]);
    expect(design.inlineFormStyleViolations(['public/app.js'], {
      readFileSyncImpl: () => `<label
  style="font-size:0.8rem">Name</label>
<button
  style="padding:8px">Bad</button>
<button style="color:red">OK</button>`
    })).toEqual([
      { file: 'public/app.js', line: 1, content: '<label style="font-size:0.8rem">' },
      { file: 'public/app.js', line: 3, content: '<button style="padding:8px">' }
    ]);
    expect(design.checkDesignDrift(['public/index.html', 'DESIGN.md'], {
      logger,
      readFileSyncImpl: () => '<textarea style="background:red"></textarea>'
    })).toMatchObject({
      ok: false,
      formStyleViolations: [{ file: 'public/index.html', line: 1, content: '<textarea style="background:red">' }]
    });
    expect(design.checkDesignDrift(['server.js'], {
      logger,
      readFileSyncImpl: () => '<input style="padding:8px">'
    })).toMatchObject({
      ok: false,
      designFiles: [],
      formStyleViolations: [{ file: 'server.js', line: 1, content: '<input style="padding:8px">' }]
    });
    const execCalls = [];
    const readStaged = design.stagedFileReader((command, args, options) => {
      execCalls.push({ command, args, options });
      return '<label class="form-label">Name</label>';
    });
    expect(readStaged('public/index.html')).toBe('<label class="form-label">Name</label>');
    expect(execCalls).toEqual([{ command: 'git', args: ['show', ':public/index.html'], options: { encoding: 'utf8' } }]);

    expect(design.checkDesignDrift(['public/app.js', 'DESIGN.md'], { logger })).toMatchObject({ ok: true });
    expect(design.checkDesignDrift(['public/index.css'], { env: { DESIGN_REVIEWED: '1' }, logger })).toMatchObject({ ok: true });
  });

  it('does not require retired Oracle controls while generic style-guide contracts remain enforced', () => {
    const design = require('../scripts/check-design-drift');
    const guide = '<!doctype html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
      '<meta name="color-scheme" content="dark"><meta name="theme-color" content="#050d05">' +
      '<style>html,body{background:#050d05;color:#f1f8f1}</style></head><body><label>Retained<input></label></body>';
    const options = { env: {}, logger: quietLogger(), readFileSyncImpl: () => guide };
    expect(design.checkDesignDrift(['public/style-guide.html', 'DESIGN.md'], options).ok).toBe(true);
    expect(design.checkDesignDrift(['public/style-guide.html', 'DESIGN.md'], {
      ...options, readFileSyncImpl: () => guide.replace('<input>', '<input style="padding:8px">')
    })).toMatchObject({ ok: false, formStyleViolations: [expect.any(Object)] });
    expect(design.checkDesignDrift(['public/style-guide.html', 'DESIGN.md'], {
      ...options, readFileSyncImpl: () => '<!doctype html><head></head>'
    })).toMatchObject({ ok: false, firstPaintViolations: expect.arrayContaining([expect.stringContaining('first-paint')]) });
  });

  it('skips staged deletion content reads but still requires design review for removals', () => {
    const design = require('../scripts/check-design-drift');
    for (const reviewed of [false, true]) {
      const files = ['public/removed.html', 'public/app/features/settings/oracle.js', ...(reviewed ? ['DESIGN.md'] : [])];
      const execImpl = jest.fn((_cmd, args) => {
        if (args[0] === 'show') throw new Error('Deleted content must never be read');
        return (args.includes('--diff-filter=D') ? files.filter(file => file !== 'DESIGN.md') : files).join('\n');
      });
      const exit = jest.fn();
      design.main({ execImpl, env: {}, logger: quietLogger(), exit });
      expect(execImpl.mock.calls.some(([, args]) => args[0] === 'show')).toBe(false);
      expect(exit).toHaveBeenCalledWith(reviewed ? 0 : 1);
    }
    expect(design.checkDesignDrift(['public/removed.html', 'DESIGN.md'], {
      deletedFiles: ['public/removed.html', 'DESIGN.md'], env: {}, logger: quietLogger()
    }).ok).toBe(false);
  });

  it('still reads retained index content and rejects control violations alongside staged deletions', () => {
    const design = require('../scripts/check-design-drift');
    const execImpl = jest.fn((_cmd, args) => {
      if (args[0] === 'show') {
        return '<button style="background:red">Bad</button>';
      }
      return args.includes('--diff-filter=D') ? 'public/removed.html' : 'public/removed.html\npublic/retained.js\nDESIGN.md';
    });
    const exit = jest.fn();
    design.main({ execImpl, env: {}, logger: quietLogger(), exit });
    expect(exit).toHaveBeenCalledWith(1);
    const showCalls = execImpl.mock.calls.filter(([, args]) => args[0] === 'show');
    expect(showCalls).toHaveLength(1);
    expect(showCalls[0][1][1]).toBe(':public/retained.js');
  });

  it('requires the canonical critical canvas before resources in every changed document shell', () => {
    const design = require('../scripts/check-design-drift');
    const canonical = `<!doctype html><html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#050d05">
<style>html,body{background:#050d05;color:#f1f8f1}</style>
<link rel="stylesheet" href="index.css"></head><body></body></html>`;
    const files = ['public/index.html', 'public/style-guide.html', 'lib/services/auth.js'];
    const content = Object.fromEntries(files.map(file => [file, canonical]));

    expect(design.firstPaintShellFiles([...files, 'public/index.css'])).toEqual(files);
    expect(design.firstPaintContractViolations(files, { readFileSyncImpl: file => content[file] })).toEqual([]);

    content['lib/services/auth.js'] = `const criticalFirstPaintContract = '<meta name="color-scheme" content="dark"><meta name="theme-color" content="#050d05"><style>html,body{background:#050d05;color:#f1f8f1}</style>';
function criticalFirstPaint(nonce) { return criticalFirstPaintContract.replace('<style>', '<style nonce="' + nonce + '">'); }
const page = \`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">\${criticalFirstPaint(nonce)}</head></html>\`;`;
    expect(design.firstPaintContractViolations(['lib/services/auth.js'], { readFileSyncImpl: file => content[file] })).toEqual([]);

    content['public/index.html'] = canonical.replace('<meta name="theme-color" content="#050d05">\n', '');
    content['public/style-guide.html'] = canonical
      .replace('<style>html,body{background:#050d05;color:#f1f8f1}</style>\n', '')
      .replace(
        '<link rel="stylesheet" href="index.css">',
        '<link rel="stylesheet" href="index.css"><style>html,body{background:#050d05;color:#f1f8f1}</style>'
      );
    expect(design.firstPaintContractViolations(files, { readFileSyncImpl: file => content[file] })).toEqual([
      'public/index.html: missing critical themeColor first-paint contract.',
      'public/style-guide.html: critical first-paint contract must follow charset/viewport and precede external resources.'
    ]);
  });

  it('excludes public/html source partials from the full-document first-paint contract check', () => {
    const design = require('../scripts/check-design-drift');
    // Partials are fragments assembled by build-html.js; only the generated public/index.html
    // (and other real document shells) must carry the complete first-paint contract.
    const partialFiles = [
      'public/html/01-doctype-head.html',
      'public/html/16-onboarding-wizard-scripts-close.html'
    ];
    const files = ['public/index.html', ...partialFiles];

    expect(design.firstPaintShellFiles(files)).toEqual(['public/index.html']);
    expect(design.firstPaintContractViolations(partialFiles, {
      readFileSyncImpl: () => '<div class="tab-pane" id="tab-report"></div>'
    })).toEqual([]);
    // Still design-affecting, so the DESIGN.md review reminder keeps applying to partial edits.
    expect(design.designFilesFor(partialFiles)).toEqual(partialFiles);
  });

  it('requires the main app splash critical style, markup, and early fail-safe in order', () => {
    const design = require('../scripts/check-design-drift');
    const canonical = `<!doctype html><html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#050d05">
<style>html,body{background:#050d05;color:#f1f8f1}</style>
<style id="app-loading-splash-critical">splash</style>
<link rel="stylesheet" href="index.css"></head><body>
<section id="app-loading-splash" role="status"></section>
<script id="app-loading-splash-failsafe">fail</script>
<div class="glass-bg"></div></body></html>`;
    const files = ['public/index.html'];
    const content = { 'public/index.html': canonical };

    expect(design.appSplashContractViolations(files, { readFileSyncImpl: file => content[file] })).toEqual([]);

    content['public/index.html'] = canonical
      .replace('<script id="app-loading-splash-failsafe">fail</script>', '')
      .replace('<div class="glass-bg"></div>', '<div class="glass-bg"></div><script id="app-loading-splash-failsafe">fail</script>');
    expect(design.appSplashContractViolations(files, { readFileSyncImpl: file => content[file] })).toEqual([
      'public/index.html: app-shell splash critical style, markup, and fail-safe must precede external resources and dashboard content.'
    ]);
  });

  it('classifies the Vite frontend module surface as design-affecting and excludes non-visual configs', () => {
    const design = require('../scripts/check-design-drift');
    const logger = quietLogger();

    const frontendModuleFiles = [
      'public/app/module-entry.js',
      'public/app/core/events.js',
      'public/app/core/module-smoke.js',
      'vite.config.mjs',
      'tests/visual/style-guide.spec.js',
      'playwright.config.js'
    ];
    expect(design.designFilesFor(frontendModuleFiles)).toEqual(frontendModuleFiles);
    expect(design.checkDesignDrift(frontendModuleFiles, { env: {}, logger })).toMatchObject({
      ok: false,
      designFiles: frontendModuleFiles
    });

    expect(
      design.checkDesignDrift(['public/app/core/events.js'], { env: { DESIGN_REVIEWED: '1' }, logger })
    ).toMatchObject({ ok: true });

    // Non-visual test configs and documentation governance do not trigger design drift.
    expect(design.designFilesFor(['vitest.config.mjs', 'vitest.config.js', 'AGENTS.md', '.github/copilot-instructions.md'])).toEqual([]);

    // Only recognized extensions/config variants should match the Vite config pattern.
    expect(design.designFilesFor(['vite.config.ts', 'vite.config.mjs'])).toEqual(['vite.config.mjs']);
  });

  it('requires a terrarium id or explicit file when resolving the migrate baseline path', () => {
    const migrate = require('../scripts/migrate-environment-events');
    expect(() => migrate.baselinePath({ argv: ['node', 'script'], env: {} }))
      .toThrow(/Pass --terrarium/);
  });

  it('reports no change and skips writing when the baseline is already canonical', () => {
    const { canonicalizeBaselineSchedules } = require('../lib/environment-events');
    const dir = tempDir();
    const file = path.join(dir, 'enclosure_baseline.json');
    const canonical = canonicalizeBaselineSchedules({ schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } });
    fs.writeFileSync(file, JSON.stringify(canonical), 'utf8');
    const before = fs.readFileSync(file, 'utf8');

    const migrate = require('../scripts/migrate-environment-events');
    const logger = quietLogger();
    const result = migrate.main({ argv: ['node', 'script', `--file=${file}`, '--apply'], logger });

    expect(result).toMatchObject({ file, apply: true, changed: false });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('inspects staged files via an injectable git command and surfaces failures', () => {
    const design = require('../scripts/check-design-drift');
    const logger = quietLogger();

    const execOk = jest.fn(() => 'public/app.js\nDESIGN.md\n\n');
    expect(design.stagedFiles({ execImpl: execOk, logger })).toEqual(['public/app.js', 'DESIGN.md']);

    const execFail = jest.fn(() => { throw new Error('not a git repo'); });
    const exit = jest.fn();
    design.stagedFiles({ execImpl: execFail, logger, exit });
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Unable to inspect staged files'), 'not a git repo');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('runs the design drift CLI entrypoint and exits with the right code', () => {
    const design = require('../scripts/check-design-drift');
    const logger = quietLogger();

    const okExit = jest.fn();
    design.main({ execImpl: () => 'README.md\n', logger, exit: okExit });
    expect(okExit).toHaveBeenCalledWith(0);

    const failExit = jest.fn();
    design.main({ execImpl: () => 'public/app.js\n', env: {}, logger, exit: failExit });
    expect(failExit).toHaveBeenCalledWith(1);
  });

  it('does not ship the retired report compiler executable', () => {
    expect(fs.existsSync(path.join(__dirname, '..', 'scripts', 'daily_report.py'))).toBe(false);
  });

});

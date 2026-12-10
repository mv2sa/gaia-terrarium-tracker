'use strict';

const fs = require('fs');
const path = require('path');
const { verifyVendoredChart } = require('../../scripts/verify-vendor-chart');

const root = path.join(__dirname, '..', '..');

describe('Project Arcadia local chart runtime', () => {
  test('pins and serves the same local Chart.js bundle in development and browser tests', () => {
    const pkg = require('../../package.json');
    const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
    const bundle = fs.readFileSync(path.join(root, 'public', 'vendor', 'chart.umd.min.js'), 'utf8');

    expect(pkg.dependencies['chart.js']).toBe('4.6.3');
    expect(indexHtml).toContain('<script src="/vendor/chart.umd.min.js"></script>');
    expect(indexHtml).not.toMatch(/cdn\.jsdelivr\.net\/npm\/chart\.js/);
    expect(bundle).toContain('Chart.js v4.6.3');
    expect(bundle).toContain('Released under the MIT License');
  });

  test('the vendored browser bundle is byte-identical to the exact-pinned installed chart.js package', () => {
    // Real reproducibility check (not a hand-checked string match): this is the same
    // implementation `npm run check:vendor-chart` runs, so a manually-edited vendor copy or an
    // unpinned/upgraded chart.js dependency fails here instead of silently drifting.
    const result = verifyVendoredChart();
    expect(result).toMatchObject({ ok: true, version: '4.6.3' });

    const pkg = require('../../package.json');
    expect(pkg.scripts['check:vendor-chart']).toBe('node scripts/verify-vendor-chart.js');
    expect(pkg.scripts['sync:vendor-chart']).toBe('node scripts/verify-vendor-chart.js --sync');
  });

  test('the verifier rejects a range-pinned dependency, a version mismatch, and a drifted vendor copy', () => {
    const { verifyVendoredChart, syncVendoredChart } = require('../../scripts/verify-vendor-chart');
    const files = {
      'pkg.json': JSON.stringify({ dependencies: { 'chart.js': '^4.5.1' } }),
      'vendor.js': 'INSTALLED_BUNDLE'
    };
    const chartPackageJsonPath = path.join('node_modules', 'chart.js', 'package.json');
    const installedBundlePath = path.join('node_modules', 'chart.js', 'dist', 'chart.umd.min.js');
    files[chartPackageJsonPath] = JSON.stringify({ version: '4.5.1' });
    files[installedBundlePath] = 'INSTALLED_BUNDLE';
    const readFile = key => files[key];

    expect(verifyVendoredChart({
      readFile,
      existsImpl: () => true,
      packageFile: 'pkg.json',
      vendorFile: 'vendor.js',
      resolveChartEntry: () => path.join('node_modules', 'chart.js', 'dist', 'chart.cjs')
    })).toMatchObject({ ok: false, reason: expect.stringContaining('exact-pinned') });

    files['pkg.json'] = JSON.stringify({ dependencies: { 'chart.js': '4.5.1' } });
    files[chartPackageJsonPath] = JSON.stringify({ version: '4.6.0' });
    expect(verifyVendoredChart({
      readFile,
      existsImpl: () => true,
      packageFile: 'pkg.json',
      vendorFile: 'vendor.js',
      resolveChartEntry: () => path.join('node_modules', 'chart.js', 'dist', 'chart.cjs')
    })).toMatchObject({ ok: false, reason: expect.stringContaining('does not match the pinned dependency') });

    files[chartPackageJsonPath] = JSON.stringify({ version: '4.5.1' });
    files['vendor.js'] = 'DRIFTED_BUNDLE';
    const drifted = verifyVendoredChart({
      readFile,
      existsImpl: () => true,
      packageFile: 'pkg.json',
      vendorFile: 'vendor.js',
      resolveChartEntry: () => path.join('node_modules', 'chart.js', 'dist', 'chart.cjs')
    });
    expect(drifted).toMatchObject({ ok: false, reason: expect.stringContaining('does not byte-match') });

    expect(verifyVendoredChart({
      readFile,
      existsImpl: p => path.basename(p) !== 'chart.umd.min.js',
      packageFile: 'pkg.json',
      vendorFile: 'vendor.js',
      resolveChartEntry: () => path.join('node_modules', 'chart.js', 'dist', 'chart.cjs')
    })).toMatchObject({ ok: false, reason: expect.stringContaining('missing dist/chart.umd.min.js') });

    expect(verifyVendoredChart({
      readFile,
      existsImpl: p => path.basename(p) !== 'vendor.js',
      packageFile: 'pkg.json',
      vendorFile: 'vendor.js',
      resolveChartEntry: () => path.join('node_modules', 'chart.js', 'dist', 'chart.cjs')
    })).toMatchObject({ ok: false, reason: expect.stringContaining('Vendored bundle is missing') });

    expect(verifyVendoredChart({
      readFile,
      packageFile: 'pkg.json',
      resolveChartEntry: () => { throw new Error('not installed'); }
    })).toMatchObject({ ok: false, reason: expect.stringContaining('is not installed') });

    const copyFile = jest.fn();
    syncVendoredChart({ installedBundle: 'installed.js', vendorFile: 'vendor.js', copyFile });
    expect(copyFile).toHaveBeenCalledWith('installed.js', 'vendor.js');
  });

  test('the CLI entry point logs success, syncs on --sync, and fails loudly otherwise', () => {
    const { main } = require('../../scripts/verify-vendor-chart');
    const okLogger = { log: jest.fn(), error: jest.fn() };
    const okExit = jest.fn();
    main({ argv: [], logger: okLogger, exit: okExit, verify: () => ({ ok: true, version: '4.5.1' }) });
    expect(okLogger.log).toHaveBeenCalledWith(expect.stringContaining('matches the pinned chart.js@4.5.1'));
    expect(okExit).toHaveBeenCalledWith(0);

    const syncLogger = { log: jest.fn(), error: jest.fn() };
    const syncExit = jest.fn();
    const sync = jest.fn();
    main({
      argv: ['--sync'],
      logger: syncLogger,
      exit: syncExit,
      sync,
      verify: () => ({ ok: false, reason: 'drift', installedBundle: 'installed.js', vendorFile: 'vendor.js', version: '4.5.1' })
    });
    expect(sync).toHaveBeenCalledWith(expect.objectContaining({ installedBundle: 'installed.js', vendorFile: 'vendor.js' }));
    expect(syncLogger.log).toHaveBeenCalledWith(expect.stringContaining('Synced public/vendor/chart.umd.min.js'));
    expect(syncExit).toHaveBeenCalledWith(0);

    const failLogger = { log: jest.fn(), error: jest.fn() };
    const failExit = jest.fn();
    main({ argv: [], logger: failLogger, exit: failExit, verify: () => ({ ok: false, reason: 'chart.js is not installed' }) });
    expect(failLogger.error).toHaveBeenCalledWith(expect.stringContaining('chart.js is not installed'));
    expect(failExit).toHaveBeenCalledWith(1);
  });
});

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

test('frontend commands load mjs natively without changing build steps or coverage selection', () => {
  const { scripts } = require('../package.json');
  expect(scripts['build:frontend']).toBe('node scripts/build-brand-assets.js && node scripts/build-html.js && node scripts/build-css.js && vite build --config vite.config.mjs --configLoader native');
  expect(scripts['test:coverage:frontend']).toBe('vitest run --config vitest.config.mjs --configLoader native --coverage');
});

test('native config imports bind separate ignored caches to their own checkout, not cwd or dependencies', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frontend-cache-config-'));
  try {
    const originalRoot = path.resolve(__dirname, '..');
    const originals = {};
    for (const name of ['vite.config.mjs', 'vitest.config.mjs']) {
      originals[name] = fs.readFileSync(path.join(originalRoot, name), 'utf8');
      fs.writeFileSync(path.join(root, name), originals[name]);
    }
    // Minimal public config helpers let native import evaluate the actual copied
    // configs without installing dependencies or linking an ancestor node_modules.
    for (const name of ['vite', 'vitest']) {
      const dir = path.join(root, 'node_modules', name); fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', exports: { '.': './index.mjs', './config': './index.mjs' } }));
      fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const defineConfig = config => config;');
    }
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      'import {pathToFileURL} from "node:url"; const values = await Promise.all(process.argv.slice(1).map(file => import(pathToFileURL(file)))); console.log(JSON.stringify(values.map(value => value.default)));',
      path.join(root, 'vite.config.mjs'), path.join(root, 'vitest.config.mjs')], { cwd: os.tmpdir(), encoding: 'utf8' });
    expect(result.status).toBe(0);
    const [build, test] = JSON.parse(result.stdout);
    expect(build.cacheDir).toBe(path.join(root, '.local-ci-tmp/vite-cache'));
    expect(test.cacheDir).toBe(path.join(root, '.local-ci-tmp/vitest-cache'));
    expect(build.build).toEqual({ outDir: 'dist/frontend', emptyOutDir: true, rollupOptions: { input: { app: 'public/app.js' } } });
    expect(test.test).toEqual({ fsModuleCachePath: path.join(root, '.local-ci-tmp/vitest-module-cache'),
      environment: 'jsdom', include: ['tests/frontend/**/*.vitest.js'], maxWorkers: 1, coverage: {
      provider: 'v8', reportsDirectory: path.join(root, '.local-ci-tmp/frontend-coverage'),
      include: ['public/components.js', 'public/app/**/*.js'], exclude: ['public/app/module-entry.js'],
      thresholds: { lines: 94, statements: 94, branches: 85, functions: 94 }
    } });
    expect(fs.readdirSync(path.join(root, 'node_modules')).sort()).toEqual(['vite', 'vitest']);
    for (const [name, contents] of Object.entries(originals)) {
      expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe(contents);
      expect(fs.readFileSync(path.join(originalRoot, name), 'utf8')).toBe(contents);
    }
    expect(fs.readFileSync(path.join(originalRoot, '.gitignore'), 'utf8').split('\n')).toContain('.local-ci-tmp/');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

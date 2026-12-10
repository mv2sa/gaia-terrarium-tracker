import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  cacheDir: fileURLToPath(new URL('./.local-ci-tmp/vitest-cache', import.meta.url)),
  test: {
    // Vitest's module cache is separate from Vite's cacheDir; keep dependencies immutable.
    fsModuleCachePath: fileURLToPath(new URL('./.local-ci-tmp/vitest-module-cache', import.meta.url)),
    environment: 'jsdom',
    include: ['tests/frontend/**/*.vitest.js'],
    maxWorkers: 1,
    coverage: {
      provider: 'v8',
      reportsDirectory: fileURLToPath(new URL('./.local-ci-tmp/frontend-coverage', import.meta.url)),
      include: ['public/components.js', 'public/app/**/*.js'],
      exclude: ['public/app/module-entry.js'],
      thresholds: {
        lines: 94,
        statements: 94,
        branches: 85,
        functions: 94
      }
    }
  }
});

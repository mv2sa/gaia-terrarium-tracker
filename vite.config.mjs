import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  cacheDir: fileURLToPath(new URL('./.local-ci-tmp/vite-cache', import.meta.url)),
  build: {
    outDir: 'dist/frontend',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        app: 'public/app.js'
      }
    }
  }
});

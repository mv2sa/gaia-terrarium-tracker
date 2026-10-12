import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGED_INLINE_GLOBAL_NAMES } from '../../public/app/core/browser-compatibility.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');

function frontendRuntimeFiles() {
  const appDir = path.join(REPO_ROOT, 'public', 'app');
  const files = [path.join(REPO_ROOT, 'public', 'index.html'), path.join(REPO_ROOT, 'public', 'app.js')];
  const walk = dir => {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(entry => {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.isFile() && entry.name.endsWith('.js')) files.push(fullPath);
    });
  };
  walk(appDir);
  return files;
}

function bareHandlerCalls(handlerSource) {
  const names = new Set();
  const callPattern = /(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g;
  let match;
  while ((match = callPattern.exec(handlerSource))) {
    names.add(match[2]);
  }
  return [...names];
}

function inlineHandlerNames(source) {
  const handlers = [];
  const inlineAttributePattern = /\son[a-z]+\s*=\s*(["'])([\s\S]*?)\1/gi;
  const ctaOnClickPattern = /\bonClick\s*:\s*(["'`])([\s\S]*?)\1/g;
  for (const match of source.matchAll(inlineAttributePattern)) handlers.push(match[2]);
  for (const match of source.matchAll(ctaOnClickPattern)) handlers.push(match[2]);
  return handlers.flatMap(bareHandlerCalls);
}

function componentGlobalFunctionNames(source) {
  return [...source.matchAll(/\bwindow\.([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)/g)]
    .map(match => match[1])
    .filter(name => name !== 'TerrariumUI');
}

async function loadApp(search = '') {
  vi.resetModules();
  document.body.innerHTML = `
    <input id="date-select">
    <form id="config-form"></form>
    <input id="file-input">
    <div id="timeline-upload-dropzone"></div>
    <button id="btn-analyze-latest"></button>
    <button id="btn-catch-up"></button>
    <input id="restore-archive-file" type="file">
    <select id="restore-mode"><option value="additive" selected>Additive</option></select>
    <button id="btn-restore-dry-run">Dry Run</button>
    <button id="btn-restore-apply">Apply Restore</button>
    <pre id="restore-preview-output"></pre>
    <div id="restore-audit-actions" hidden></div>
    <div id="lightbox"></div>
    <img id="lightbox-img">
    <div id="lightbox-caption"></div>
    <button id="close-lightbox"></button>
    <div id="report-content"></div>
    <div id="observations-list"></div>
    <div id="onboarding-checklist-card">
      <div class="onboarding-checklist-header"><div></div><span id="onboarding-checklist-summary"></span></div>
      <div id="onboarding-checklist-items"></div>
    </div>
    <div id="toast-container"></div>
    <button id="btn-generate-timelapse"></button>
    <div id="timelapse-player-card" hidden>
      <div class="timelapse-player-shell"><video id="timelapse-player"></video></div>
      <span id="timelapse-player-meta"></span>
    </div>
    <a id="link-watch-timelapse"></a>
    <a id="link-download-timelapse"></a>
  `;
  window.history.pushState({}, '', `/${search}`);
  window.fetch = vi.fn(input => Promise.resolve({ ok: true, json: () => Promise.resolve({ input }) }));
  window.scrollTo = vi.fn();
  Object.defineProperty(window.HTMLMediaElement.prototype, 'load', { configurable: true, value: vi.fn() });
  global.Chart = function MockChart() {};
  global.Chart.register = vi.fn();
  await import('../../public/app.js');
}

describe('browser compatibility global bridge', () => {
  afterEach(() => {
    vi.resetModules();
    document.body.innerHTML = '';
    delete global.Chart;
  });

  it('bridges every generated or static inline handler function to window', async () => {
    await loadApp('?terrarium=gaia');

    const inlineNames = new Set(frontendRuntimeFiles()
      .flatMap(file => inlineHandlerNames(fs.readFileSync(file, 'utf8'))));
    const componentNames = new Set(componentGlobalFunctionNames(
      fs.readFileSync(path.join(REPO_ROOT, 'public', 'components.js'), 'utf8')
    ));
    const trackedNames = new Set([...BRIDGED_INLINE_GLOBAL_NAMES, ...componentNames]);

    expect([...inlineNames].filter(name => !trackedNames.has(name)).sort()).toEqual([]);
    expect([...trackedNames].filter(name => typeof window[name] !== 'function').sort()).toEqual([]);
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Repo-wide guard for the recurring "silent seam no-op" bug class: a feature module
// resolves a shared helper through the appContext seam via call('NAME') / dep('NAME') /
// action('NAME'), which returns ctx.deps[NAME] || ctx.actions[NAME]. If NAME is never
// registered on appContext in public/app.js, call() returns undefined and the control
// silently does nothing at runtime — no error, and unit tests can still pass. This has
// bitten the project repeatedly (Phase-2 retry buttons; the onboarding "Generate care
// sheet" button; extraction PRs). This test statically asserts every seam name used by
// any module under public/app/ is either registered on appContext or resolved through the
// window/component fallback (callWindowUi).

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');
const APP_DIR = path.join(REPO_ROOT, 'public', 'app');
const APP_ENTRY = path.join(REPO_ROOT, 'public', 'app.js');

function jsFilesUnder(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsFilesUnder(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// Names a module resolves through the appContext seam.
function seamCallNames(source) {
  const names = new Set();
  for (const match of source.matchAll(/(?<![.\w$])(?:call|dep|action)\(\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?(["'`])([^"'`]+)\1/g)) {
    names.add(match[2]);
  }
  return names;
}

// Names that legitimately fall back to a window/component implementation when the seam
// dep is absent, e.g. call('showAlertDialog', ...) ?? callWindowUi('showAlertDialog', ...).
function windowFallbackNames(source) {
  const names = new Set();
  for (const match of source.matchAll(/callWindowUi\((["'`])([^"'`]+)\1/g)) {
    names.add(match[2]);
  }
  return names;
}

// Context-aware dep(ctx, name, fallback) has an explicit implementation to use when
// the optional injection is absent. Required dep(ctx, name) must still be registered.
function contextFallbackNames(source) {
  const names = new Set();
  for (const match of source.matchAll(/(?<![.\w$])dep\(\s*[A-Za-z_$][\w$]*\s*,\s*(["'`])([^"'`]+)\1\s*,\s*(?!undefined\b|null\b)[^\s)]+/g)) {
    names.add(match[2]);
  }
  return names;
}

// Names registered on appContext.deps / appContext.actions in public/app.js.
function registeredAppContextNames() {
  const source = fs.readFileSync(APP_ENTRY, 'utf8');
  const names = new Set();
  const assignPattern = /Object\.assign\(appContext\.(?:deps|actions),\s*\{([\s\S]*?)\n\}\);/g;
  for (const match of source.matchAll(assignPattern)) {
    for (const line of match[1].split('\n')) {
      const name = line.match(/^\s*([A-Za-z_$][\w$]*)\s*[,:]?.*$/)?.[1];
      if (name) names.add(name);
    }
  }
  for (const match of source.matchAll(/appContext\.(?:deps|actions)\.([A-Za-z_$][\w$]*)\s*=/g)) {
    names.add(match[1]);
  }
  return names;
}

describe('appContext seam registration contract', () => {
  const files = jsFilesUnder(APP_DIR);
  const registered = registeredAppContextNames();

  const seam = new Set();
  const fallback = new Set();
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const name of seamCallNames(source)) seam.add(name);
    for (const name of windowFallbackNames(source)) fallback.add(name);
    for (const name of contextFallbackNames(source)) fallback.add(name);
  }

  it('finds seam usages and registered names to compare (guards against a broken scan)', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(seam.size).toBeGreaterThan(0);
    expect(registered.size).toBeGreaterThan(0);
  });

  it('recognizes required context lookups without counting method call arguments as ports', () => {
    const source = "dep(ctx, 'readThemeColor')('token'); dep(ctx, 'Chart', globalThis.Chart); Object.hasOwn.call(obj, 'notAPort');";
    expect([...seamCallNames(source)]).toEqual(['readThemeColor', 'Chart']);
    expect([...contextFallbackNames(source)]).toEqual(['Chart']);
    expect([...contextFallbackNames("dep(ctx, 'required', undefined)")]).toEqual([]);
  });

  it('registers every appContext seam name used by any public/app module', () => {
    const missing = [...seam]
      .filter(name => !registered.has(name) && !fallback.has(name))
      .sort();

    // Any name here is called through the seam but never registered on appContext, so it
    // resolves to undefined and the control silently no-ops. Register it on
    // appContext.deps/actions in public/app.js (or route it through callWindowUi).
    expect(missing).toEqual([]);
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { canUseKeeperProvider, keeperIdentityKey } from '../../public/app/features/keeper-ai/identity.js';
import { renderIcon } from '../../public/components.js';
import { preserveKeeperHeading } from '../../public/app/features/keeper-ai/setup-feedback.js';
import { setupSettingsCollapsibles } from '../../public/app/features/settings/state.js';

describe('Keeper verified-human identity, independent of display-role fallbacks', () => {
  it.each([undefined, null, {}, { role: 'owner' }, { enabled: false, authenticated: false, role: 'owner', userId: null },
    { enabled: true, authenticated: true, role: 'owner', userId: '' }, { enabled: true, authenticated: true, role: 'owner', userId: '  ' },
    { enabled: true, authenticated: true, role: 'owner', userId: 123 }, { enabled: true, authenticated: true, role: 'demo', userId: 'user' },
    { enabled: true, authenticated: false, role: 'keeper', userId: 'user' }])('fails closed for %j', auth => {
    expect(canUseKeeperProvider(auth)).toBe(false);
  });
  it.each(['owner', 'keeper'])('accepts only an explicitly authenticated %s with a user ID', role => {
    expect(canUseKeeperProvider({ enabled: true, authenticated: true, role, userId: 'synthetic-user' })).toBe(true);
  });
  it('changes identity keys when authentication, account or role changes', () => {
    const auth = { enabled: true, authenticated: true, role: 'owner', userId: 'synthetic-user' };
    const key = keeperIdentityKey(auth);
    for (const update of [{ enabled: false }, { authenticated: false }, { role: 'keeper' }, { userId: 'another-user' }]) expect(keeperIdentityKey({ ...auth, ...update })).not.toBe(key);
    expect(keeperIdentityKey(undefined)).toBe(keeperIdentityKey(null));
  });
});

describe('Keeper AI sprout identity across static and recovered headings', () => {
  const canonical = () => {
    const template = document.createElement('template');
    template.innerHTML = renderIcon('keeper-ai');
    return template.content.firstElementChild.outerHTML;
  };
  afterEach(() => { document.body.replaceChildren(); });

  it.each([
    ['public/html/06-tab-report.html', 1],
    ['public/html/10-tab-settings-system-engine-oracle.html', 1],
    ['public/style-guide.html', 2]
  ])('keeps %s request-free glyphs identical to the canonical render', (path, count) => {
    const source = readFileSync(path, 'utf8');
    const html = new DOMParser().parseFromString(source, 'text/html');
    const icons = [...html.querySelectorAll('[data-icon="keeper-ai"]')];
    expect(icons).toHaveLength(count);
    expect(source.match(/<!-- keeper-ai-icon:start -->[\s\S]*?<!-- keeper-ai-icon:end -->/g)).toEqual(
      Array(count).fill(`<!-- keeper-ai-icon:start -->${renderIcon('keeper-ai')}<!-- keeper-ai-icon:end -->`)
    );
    for (const icon of icons) {
      expect(icon.outerHTML).toBe(canonical());
      const heading = icon.closest('h2, h3').textContent.trim();
      const expected = path.endsWith('06-tab-report.html')
        ? 'Keeper AI Experimental'
        : path.endsWith('10-tab-settings-system-engine-oracle.html')
          ? 'Keeper AI Settings Experimental'
          : 'Keeper AI';
      expect(heading).toBe(expected);
      expect(icon.getAttribute('aria-hidden')).toBe('true');
      expect(icon.querySelector('svg').getAttribute('focusable')).toBe('false');
    }
    expect(html.querySelector('.ph-robot')).toBeNull();
  });

  it.each([
    'public/html/06-tab-report.html',
    'public/html/10-tab-settings-system-engine-oracle.html',
    'public/style-guide.html'
  ])('refuses an ordinary HTML build with a stale Keeper copy in %s without rewriting it', stalePath => {
    const base = join(process.cwd(), 'tests/.tmp');
    mkdirSync(base, { recursive: true });
    const fixture = mkdtempSync(join(base, 'keeper-icon-build-'));
    try {
      for (const relative of ['scripts/build-html.js', 'scripts/build-keeper-icon.mjs', 'public/components.js',
        'public/html/06-tab-report.html', 'public/html/10-tab-settings-system-engine-oracle.html', 'public/style-guide.html']) {
        const destination = join(fixture, relative);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, readFileSync(relative));
      }
      const stale = readFileSync(stalePath, 'utf8').replace('data-icon="keeper-ai"', 'data-icon="stale"');
      writeFileSync(join(fixture, stalePath), stale);
      writeFileSync(join(fixture, 'public/index.html'), 'previously generated HTML');
      const result = spawnSync(process.execPath, [join(fixture, 'scripts/build-html.js')], { cwd: fixture, encoding: 'utf8' });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`${stalePath}: run node scripts/build-keeper-icon.mjs to refresh Keeper icons.`);
      expect(readFileSync(join(fixture, stalePath), 'utf8')).toBe(stale);
      expect(readFileSync(join(fixture, 'public/index.html'), 'utf8')).toBe('previously generated HTML');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('preserves static nodes and idempotently recovers the same decorative icon after title reconstruction', () => {
    document.body.innerHTML = readFileSync('public/html/10-tab-settings-system-engine-oracle.html', 'utf8');
    const ctx = { deps: { document } }, section = document.getElementById('keeper-ai-settings-section');
    const original = section.querySelector('[data-icon="keeper-ai"]');
    preserveKeeperHeading(ctx);
    expect(section.querySelector('[data-icon="keeper-ai"]')).toBe(original);
    setupSettingsCollapsibles();
    preserveKeeperHeading(ctx);
    expect(section.querySelector('[data-icon="keeper-ai"]')).toBe(original);
    const title = section.querySelector('.settings-section-title'), toggle = section.querySelector('button');
    const expanded = toggle.getAttribute('aria-expanded'), caret = toggle.lastElementChild;
    title.textContent = 'Keeper AI';
    preserveKeeperHeading(ctx);
    const recovered = title.firstElementChild;
    expect(recovered.outerHTML).toBe(canonical());
    preserveKeeperHeading(ctx);
    preserveKeeperHeading(ctx);
    expect(title.firstElementChild).toBe(recovered);
    expect(title.querySelectorAll('[data-icon="keeper-ai"], svg')).toHaveLength(2);
    expect(title.textContent).toBe(' Keeper AI');
    expect(toggle.lastElementChild).toBe(caret);
    expect(toggle.getAttribute('aria-expanded')).toBe(expanded);
  });
});

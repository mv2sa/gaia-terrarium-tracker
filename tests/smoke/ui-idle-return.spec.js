const { expect, test, fixture } = require('./feedback-fixture');

const DOCUMENT_RELOAD_IDLE_MS = 12 * 60 * 60 * 1000;

async function openTimeline(page) {
  await fixture(page);
  await page.clock.install();
  await page.goto('/?tab=tab-timeline&date=2026-11-01&keep=yes#photo');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
}

async function documentReloads(page) {
  let count = 0;
  page.on('load', () => { count++; });
  return () => count;
}

test('a trusted first interaction after twelve hours resets document idle before reload eligibility', async ({ page }) => {
  await openTimeline(page);
  const loadCount = await documentReloads(page);
  await page.evaluate(() => {
    window.__idleTrustedTabKey = false;
    window.__idleTrustedKeyAt = null;
    document.addEventListener('keydown', event => {
      if (event.key === 'Tab') {
        window.__idleTrustedTabKey = event.isTrusted;
        window.__idleTrustedKeyAt = Date.now();
      }
    }, true);
  });

  await page.clock.fastForward(DOCUMENT_RELOAD_IDLE_MS + 1);
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => window.__idleTrustedTabKey)).toBe(true);
  expect(loadCount()).toBe(0);
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');

  const activityAt = await page.evaluate(() => window.__idleTrustedKeyAt);
  await page.clock.pauseAt(activityAt + DOCUMENT_RELOAD_IDLE_MS);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1000);
  expect(loadCount()).toBe(0);
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');

  const navigation = page.waitForEvent('load');
  await page.clock.fastForward(1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1000);
  await navigation;

  expect(loadCount()).toBe(1);
  expect(page.url()).toContain('?tab=tab-timeline&keep=yes#photo');
  await page.clock.runFor(2000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1000);
  expect(loadCount()).toBe(1);
});

test('trusted activity cancels a deferred blocker retry until a fresh twelve-hour idle window', async ({ page }) => {
  await openTimeline(page);
  const loadCount = await documentReloads(page);
  await page.evaluate(async () => {
    const { appContext } = await import(new URL('/app/runtime-context.js', location.href).href);
    window.__idleTestBlocked = true;
    window.__idleTrustedKeyAt = null;
    document.addEventListener('keydown', event => {
      if (event.key === 'Tab') window.__idleTrustedKeyAt = Date.now();
    }, true);
    appContext.state.reloadBlockers ||= new Set();
    appContext.state.reloadBlockers.add(() => window.__idleTestBlocked);
  });

  await page.clock.fastForward(DOCUMENT_RELOAD_IDLE_MS + 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1000);
  expect(loadCount()).toBe(0);

  await page.keyboard.press('Tab');
  const activityAt = await page.evaluate(() => window.__idleTrustedKeyAt);
  await page.evaluate(() => { window.__idleTestBlocked = false; });
  await page.clock.runFor(1500);
  expect(loadCount()).toBe(0);
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');

  await page.clock.pauseAt(activityAt + DOCUMENT_RELOAD_IDLE_MS);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1000);
  expect(loadCount()).toBe(0);

  const navigation = page.waitForEvent('load');
  await page.clock.fastForward(1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1000);
  await navigation;

  expect(loadCount()).toBe(1);
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
});

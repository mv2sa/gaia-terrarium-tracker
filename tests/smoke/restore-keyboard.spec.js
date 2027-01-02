'use strict';
const { test, expect } = require('./smoke-server-fixture');
const {seedTrendsWorkspace} = require('./trends-loading-helpers');
test.beforeEach(async () => { seedTrendsWorkspace(); });
const key = 'terrarium_selective_restore_job_v2';
const job = { id: '40000000-0000-4000-8000-000000000001', sha256: 'd'.repeat(64), mode: 'overwrite' };
const next = { ...job, id: 'peer-job', sha256: 'b'.repeat(64) };
const path = `/api/backup/restore/jobs/${job.id}`;
const section = '#data-protection-section';
const refresh = '#btn-staged-restore-refresh';
const url = '/?tab=tab-settings&settings=data-support&section=data-protection-section';
const keyId = '20000000-0000-4000-8000-000000000001';
const modelId = '10000000-0000-4000-8000-000000000001';
const fingerprint = 'a'.repeat(64);
const sourceHash = require('node:crypto').createHash('sha256').update(JSON.stringify({
  mode: 'managed-key', modelId, keyId, fingerprint, expectedRevision: 8
})).digest('hex');
const status = {
  enabled: true, state: 'ready', modelId, revision: 8, operations: [], recoveryRequired: false,
  keys: [{ keyId, fingerprint, generation: 1, role: 'active', reason: null }],
  exports: [{ modelId, purpose: 'portable-backup', keyId, fingerprint, keyGeneration: 1,
    exportGeneration: 1, exportId: '30000000-0000-4000-8000-000000000001',
    descriptorVersion: 1, descriptorSha256: 'c'.repeat(64), status: 'acknowledged' }]
};
test.use({ reducedMotion: 'reduce', viewport: { width: 390, height: 844 }, hasTouch: true });

async function tabTo(page, selector) {
  for (let i = 0; i < 100; i++) {
    await page.keyboard.press('Tab');
    if (await page.evaluate(s => document.activeElement.matches(s + ':focus-visible'), selector)) return;
  }
  throw Error('Keyboard route did not reach target');
}

// No locator action, centering or diagnostic scroll. Check ring, sticky bounds and hit points.
async function geometry(page, selector) {
  return page.evaluate(async s => {
    const el = document.querySelector(s);
    let previous, stable = 0;
    for (let n = 0; n < 180; n++) {
      await new Promise(requestAnimationFrame);
      const b = el.getBoundingClientRect(), css = getComputedStyle(el);
      const ring = parseFloat(css.outlineWidth) + parseFloat(css.outlineOffset);
      const top = Math.max(0, ...[...document.querySelectorAll('.app-header,.control-panel')]
        .filter(x => ['fixed','sticky'].includes(getComputedStyle(x).position))
        .map(x => x.getBoundingClientRect()).filter(r => r.right > b.left && r.left < b.right && r.top < innerHeight)
        .map(r => r.bottom));
      const now = [top,b.x,b.y,b.width,b.height,ring,scrollY].join(',');
      const moving = document.getAnimations().some(a => a instanceof CSSTransition &&
        a.effect.target.closest('.app-header,.control-panel,.settings-subpage-shell,#data-protection-section'));
      stable = !moving && now === previous ? stable + 1 : 0;
      previous = now;
      if (stable < 7) continue;
      const hit = (x,y) => el.contains(document.elementFromPoint(x,y));
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = [...range.getClientRects()].filter(r => r.width && r.height);
      return {
        at:performance.now(),vw:innerWidth,vh:innerHeight,sticky:top,root:parseFloat(getComputedStyle(document.documentElement).fontSize),
        active:el===document.activeElement,keyboard:el.matches(':focus-visible'),disabled:!!el.disabled,
        hits:[b.left+5,b.left+b.width/2,b.right-5].map(x=>[b.top+2,b.top+b.height/2,b.bottom-2].map(y=>hit(x,y))),
        text:lines.map(r=>hit(r.left+r.width/2,r.top+r.height/2)),frames:n+1,
        focused: el === document.activeElement && el.matches(':focus-visible') && css.outlineStyle !== 'none' && ring > 0,
        clear: b.top - ring >= top && b.bottom + ring <= innerHeight && b.left >= ring && b.right + ring <= innerWidth,
        hit: [b.left+5,b.left+b.width/2,b.right-5].every(x => [b.top+2,b.top+b.height/2,b.bottom-2].every(y => hit(x,y))) &&
          lines.length > 0 && lines.every(r => hit(r.left+r.width/2,r.top+r.height/2)),
        y: b.y, h: b.height, ring, scroll: scrollY
      };
    }
    throw Error('Unsettled geometry');
  }, selector);
}
const readable = { focused: true, clear: true, hit: true };

function visibleInput(result) {
  // Native inputs have no child text rectangles. Require every grid point instead.
  expect(result).toMatchObject({ focused: true, clear: true, disabled: false });
  expect(result.ring).toBeGreaterThan(0);
  expect(result.hits.flat()).toEqual(Array(9).fill(true));
}

for (const kind of ['owner', 'picker', 'enter', 'leave', 'clean']) {
  test(`Restore keyboard continuity: ${kind}`, async ({page,baseURL}) => {
    const origin = new URL(baseURL).origin;
    const owner = kind === 'owner', picker = kind === 'picker', enter = !owner && !picker;
    const pointer = enter ? { ...job, completion_pending: true } : job;
    const flag = Promise.withResolvers(), reply = Promise.withResolvers();
    const calls = [];
    let peer, bound = false, errors = 0;
    page.on('pageerror', () => errors++);
    try {
      if (picker) {
        peer = await page.context().newPage();
        await peer.route('**/private-peer', r => r.fulfill({ contentType: 'text/html', body: '<title>Peer</title>' }));
        await peer.goto('/private-peer');
        await page.bringToFront();
      }
      await page.addInitScript(({key,pointer,owner}) => {
        if (top !== window) return;
        localStorage.setItem(key, JSON.stringify(pointer));
        window.proof = { changes: 0, writes: 0, armed: false, enter: 0, grants: 0 };
        const parse = Response.prototype.json;
        if (owner) Response.prototype.json = function () {
          const reading = parse.call(this);
          if (!this.url.endsWith('/api/backup/keys/confirm')) return reading;
          return reading.then(data => {
            if (proof.armed && data.grant === 'synthetic-proof') proof.grants++;
            return data;
          });
        };
        addEventListener('storage', e => { if (e.key === key) proof.changes++; });
        for (const method of ['removeItem','setItem','clear']) {
          const original = Storage.prototype[method];
          Storage.prototype[method] = function (...args) {
            if (proof.armed && this === localStorage && (method === 'clear' || args[0] === key)) proof.writes++;
            return original.apply(this, args);
          };
        }
        addEventListener('keydown', e => {
          if (e.isTrusted && e.key === 'Enter') {
            proof.enter++;
            proof.foreground = document.visibilityState === 'visible' && document.hasFocus() &&
              document.activeElement === e.target && !e.target.disabled && e.target.matches(':focus-visible') &&
              document.querySelector('#baseline-form').inert;
            proof.retry = e.target.id === 'btn-staged-restore-refresh' && e.target.matches(':focus-visible') &&
              e.target.getBoundingClientRect().top >= innerHeight;
            proof.owner = e.target.id === 'backup-key-password';
          }
        }, true);
      }, {key,pointer,owner});
      await page.route('**/*', async r => {
        const req = r.request(), dest = new URL(req.url()), p = dest.pathname, method = req.method();
        if (dest.origin !== origin) return r.abort();
        const send = json => r.fulfill({ json });
        if (method !== 'GET' || p.startsWith('/api/backup/restore/')) calls.push([method,p]);
        if (owner && method === 'POST' && p === '/api/backup/keys/confirm') {
          const { request: a } = req.postDataJSON();
          bound = a.type === 'RESTORE_MATERIAL' && a.jobId === job.id && a.sha256 === job.sha256 &&
            a.phase === 'preview' && a.expectedRevision === 8 && a.sourceSha256 === sourceHash;
          await reply.promise;
          return send({ grant: 'synthetic-proof', expiresAt: new Date(Date.now()+60000).toISOString() });
        }
        if (method !== 'GET') return r.abort();
        if (p === '/api/auth/status') return send({ enabled: true, authenticated: true, user: {role:'owner',id:'synthetic-owner'} });
        if (p === '/api/demo/status') return send({provisioned:false});
        if (p === '/api/sensors/map') return send({probes:[]});
        if (p === '/api/sensors/scan') return send({channels:[]});
        if (p === '/api/experimental-features') {
          if (!enter) await flag.promise;
          return send({features:{keeper_ai:false,blue_whale:!enter}});
        }
        if (p === path) {
          if (picker || (enter && calls.length === 2)) await reply.promise;
          if (enter) return r.fulfill({status:404,json:{code:'RESTORE_JOB_NOT_FOUND',error:'Restore job not found.'}});
          return send({...job,status:owner?'interrupted':'applied',completion_pending:false});
        }
        if (p === '/api/backup/keys/status') return send(status);
        if (p.startsWith('/api/backup/') || p.startsWith('/api/keeper-ai/')) return send({});
        return r.continue();
      });
      await page.goto(url,{waitUntil:'domcontentloaded'});
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      await page.evaluate(() => document.fonts.ready);
      await expect.poll(() => calls.length).toBe(1);
      await expect(page.locator(section)).toHaveAttribute('data-experimental-state','recovery-only');
      await expect(page.locator('#baseline-form')).toHaveJSProperty('inert',true);
      await page.evaluate(async () => {
        const { appContext } = await import('/app/runtime-context.js');
        proof.model = appContext.state.stagedBackupRestore;
        proof.same = () => proof.model === appContext.state.stagedBackupRestore;
      });
      if (enter) {
        const button = page.locator(refresh);
        await expect(page.locator('#restore-preview-output')).toContainText('Do not reapply');
        await expect(button).toBeEnabled();
        await tabTo(page,refresh);
        const start = await geometry(page, refresh);
        expect(start).toMatchObject(readable);
        if (kind !== 'clean') {
          await page.setViewportSize({width:320,height:760});
          await page.evaluate(() => { document.documentElement.style.fontSize='200%'; });
        }
        await page.keyboard.press('Enter');
        expect(await page.evaluate(() => proof.foreground && proof.same())).toBe(true);
        expect(await page.evaluate(() => proof.retry), 'INCOMPLETE if the key missed the offscreen interval').toBe(kind !== 'clean');
        await expect(button).toBeDisabled();
        await expect(page.locator('#restore-preview-output')).toHaveText('Checking restore status…');
        const checking = await geometry(page, refresh);
        expect(checking.disabled).toBe(true);
        expect(checking).toMatchObject(kind === 'clean' ? {vw:390,vh:844,root:16} : {vw:320,vh:760,root:32});
        expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k)), key)).toEqual(pointer);
        if (kind === 'leave') {
          await page.keyboard.press('Tab');
          await page.evaluate(() => { proof.destination = document.activeElement; });
        }
        reply.resolve();
        await expect(button).toBeEnabled();
        await expect(page.locator('#restore-preview-output')).toContainText('Do not reapply');
        const result = await geometry(page, refresh);
        if (kind === 'leave') {
          expect(result.active).toBe(false);
          expect(await page.evaluate(() => proof.destination === document.activeElement)).toBe(true);
        } else {
          expect(result).toMatchObject(readable);
          expect(result.vw).toBe(kind === 'clean' ? 390 : 320);
        }
        if (kind === 'clean') {
          expect(Math.abs(result.y - start.y)).toBeLessThan(1);
        } else {
          expect(checking.y).toBeGreaterThanOrEqual(checking.vh);
        }
        expect(await page.evaluate(() => proof.same() && !proof.model.busy && proof.model.job.missing &&
          document.querySelectorAll('[data-restore-editor-hold]').length === 1)).toBe(true);
        expect(result.h).toBeGreaterThanOrEqual(44);
        expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k)), key)).toEqual(pointer);
        expect(await page.evaluate(() => proof.enter)).toBe(1);
      } else {
        const password = page.locator('#backup-key-password');
        if (owner) {
          await expect(page.locator('#btn-restore-dry-run')).toBeEnabled();
          await page.locator('[name="restore-material-source"][value="managed-key"]').check();
          await page.locator('#restore-managed-key').selectOption(keyId);
          await page.locator('#btn-restore-dry-run').click();
          await expect(password).toBeFocused();
          await page.keyboard.type('synthetic-only');
        } else {
          expect(peer).toBeDefined();
        }
        expect(await page.evaluate(() => proof.model.busy)).toBe(true);
        if (owner) {
          visibleInput(await geometry(page, '#backup-key-password'));
          await page.evaluate(() => {
            proof.input = document.activeElement;
            proof.input.addEventListener('blur', () => { proof.departed = true; }, { once: true });
          });
        }
        flag.resolve();
        await expect(page.locator(section)).toHaveAttribute('data-experimental-state','on');
        expect(await page.evaluate(() => proof.same() && proof.model.busy && document.querySelector('#baseline-form').inert)).toBe(true);
        if (owner) {
          await expect(password).toBeFocused();
          visibleInput(await geometry(page, '#backup-key-password'));
          expect(await page.evaluate(() => !proof.departed && proof.input === document.activeElement &&
            proof.input.value.length > 0 && document.hasFocus() && document.visibilityState === 'visible')).toBe(true);
          await page.keyboard.press('Enter');
          await expect.poll(() => bound).toBe(true);
          expect(await page.evaluate(() => proof.foreground && proof.owner && proof.enter === 1)).toBe(true);
          // Model the storage-visible, pre-notification interval. No storage event in this document.
          await page.evaluate(({key,next}) => {
            if (!proof.model.busy || document.querySelector('#backup-key-confirmation').hidden) throw Error('No live grant');
            localStorage.setItem(key,JSON.stringify(next));
            proof.armed = true;
          },{key,next});
          reply.resolve();
          await expect.poll(() => page.evaluate(() => proof.grants)).toBe(1);
        } else {
          reply.resolve();
          await expect(page.locator('#restore-archive-file')).toBeEnabled();
          await tabTo(page,'#restore-archive-file');
          expect(await page.evaluate(k => proof.same() && proof.model.job?.status === 'applied' &&
            !proof.model.busy && !proof.model.job.workspacePending && localStorage.getItem(k) === null &&
            !document.querySelector('#baseline-form').inert, key)).toBe(true);
          visibleInput(await geometry(page, '#restore-archive-file'));
          await page.evaluate(() => { proof.armed = true; });
          await peer.evaluate(({key,next}) => localStorage.setItem(key,JSON.stringify(next)),{key,next});
        }
        const guide = '#staged-restore-recovery';
        await expect(page.locator(guide)).toContainText('Reload the page');
        expect(await geometry(page, guide)).toMatchObject(readable);
        expect(await page.evaluate(({key,next,owner}) => {
          const q = s => document.querySelector(s);
          return proof.same() && !proof.model.busy && !proof.model.preview && proof.writes === 0 &&
            proof.changes === (owner ? 0 : 1) && localStorage.getItem(key) === JSON.stringify(next) &&
            q('#backup-key-confirmation').hidden && !q('#backup-key-password').value &&
            q('#restore-archive-file').disabled && q('#restore-preview-output').hidden &&
            ['#btn-restore-apply','#btn-restore-dry-run','#btn-staged-restore-refresh','#btn-staged-restore-cancel']
              .every(s => q(s).hidden || q(s).disabled);
        },{key,next,owner})).toBe(true);
      }
      await expect(page.locator('#baseline-form')).toHaveJSProperty('inert',!picker);
      const expected = [['GET',path]];
      if (enter) expected.push(['GET',path]);
      if (owner) expected.push(['POST','/api/backup/keys/confirm']);
      expect(calls).toEqual(expected);
      expect(errors).toBe(0);
    } finally {
      flag.resolve();
      reply.resolve();
      await peer?.close();
    }
  });
}

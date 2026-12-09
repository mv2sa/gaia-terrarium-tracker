'use strict';

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');
const utils = require('../tools/gaia-shape-review/path-utils');
const ui = require('../tools/gaia-shape-review/analysis-ui');
const toolDir = path.join(__dirname, '../tools/gaia-shape-review');
const fixturePaths = Array.from({ length: 153 }, (_, index) =>
  `<path fill="#${index.toString(16).padStart(6, '0')}" d="${index === 0 ? 'M0 0 L0 0' : `M${index} 0 L${index} 1`}"/>`);
const fixtureSvg = paths => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">${paths.join('')}</svg>`;
const v8 = fixtureSvg(fixturePaths);
const v9 = fixtureSvg(fixturePaths.filter((_, index) => index !== 124));
const version = (id, file, text, basedOn) => ({
  id, label: id, file, basedOn,
  sha256: crypto.createHash('sha256').update(text).digest('hex'),
  bytes: Buffer.byteLength(text), paths: utils.extractSvgPaths(text).length,
});
const fixtureFiles = {
  'versions/v8-round-8.svg': v8,
  'versions/v9-human-cleanup.svg': v9,
  'versions/manifest.json': JSON.stringify({
    current: 'v9-human',
    versions: [version('v8', 'v8-round-8.svg', v8, null), version('v9-human', 'v9-human-cleanup.svg', v9, 'v8')],
  }),
};
const source = name => Object.hasOwn(fixtureFiles, name) ? fixtureFiles[name] : fs.readFileSync(path.join(toolDir, name), 'utf8');

function analyzed(d, transform = '') {
  return ui.analyzeShapes([{ index: 0, id: '', fill: '#336535', d, transform }])[0];
}

describe('Gaia shape analysis presentation', () => {
  test('relative anchors and cubic handles use the frozen parser and transformed coordinates', () => {
    const dom = new JSDOM('<svg xmlns="http://www.w3.org/2000/svg"><path/><g/></svg>');
    const shape = analyzed('m10 20 c5 5 10 10 15 15 v10 z', 'translate(100,200)');
    shape.el = dom.window.document.querySelector('path');
    const layer = dom.window.document.querySelector('g');
    ui.drawGeometry(layer, shape, 1, true);
    const anchors = [...layer.querySelectorAll('circle[fill="#45d0ff"]')];
    expect(anchors.map(n => [n.getAttribute('cx'), n.getAttribute('cy')])).toEqual([
      ['110', '220'], ['125', '235'], ['125', '245'],
    ]);
    const handles = [...layer.querySelectorAll('circle[fill="#ffb300"]')];
    expect(handles.map(n => [n.getAttribute('cx'), n.getAttribute('cy')])).toEqual([['115', '225'], ['120', '230']]);
    dom.window.close();
  });

  test('crossing warning diamonds remain transformed and distinct with anchors off', () => {
    const dom = new JSDOM('<svg xmlns="http://www.w3.org/2000/svg"><path/><g/></svg>');
    const shape = analyzed('M0 0 L100 100 L0 100 L100 0', 'translate(518,412)');
    shape.el = dom.window.document.querySelector('path');
    const layer = dom.window.document.querySelector('g');
    ui.drawGeometry(layer, shape, 1, false);
    const marker = layer.querySelector('[data-finding="self_crossing"]');
    expect(marker.getAttribute('d')).toBe('M568 455 l7 7 l-7 7 l-7 -7 Z');
    expect(marker.getAttribute('stroke')).toBe('#ff8f85');
    expect(layer.querySelectorAll('circle')).toHaveLength(0);
    expect(marker.textContent).toContain('Source segments 1, 3 · local (50, 50)');
    dom.window.close();
  });

  test('renders source indices and coordinates as advisories, with unsupported geometry disclosed', () => {
    expect(ui.detailMarkup(analyzed('M0 0 L100 100 L0 100 L100 0'))).toContain('Source segments 1, 3 · local (50, 50)');
    const unsupported = analyzed('M0 0 Q5 5 10 0');
    expect(ui.detailMarkup(unsupported)).toContain('Metrics unavailable');
    expect(ui.detailMarkup(unsupported)).toContain('Unsupported command');
    expect(ui.comparison({ a: unsupported, b: analyzed('M0 0 L10 0') }).category).toBe('unsupported');
    expect(ui.comparison({ a: unsupported, b: analyzed('M0 0 L10 0') }).deltas.nodes).toBeNull();
  });

  test.each(['added', 'deleted'])('unsupported unmatched %s membership has no partial metric deltas', category => {
    const shape = analyzed('M0 0 Q5 5 10 0');
    const pair = category === 'added' ? { a: null, b: shape, aIndex: null, bIndex: 0 } : { a: shape, b: null, aIndex: 0, bIndex: null };
    const result = ui.comparison(pair);
    expect(result.category).toBe(category);
    expect(result.deltas).toEqual({ nodes: null, cubics: null, lines: null });
    expect(result.reason).toContain('Unsupported command Q');
    expect(ui.compareMarkup(pair, 'A', 'B')).toContain('nodes unavailable · cubics unavailable · lines unavailable');
  });

  test('swatch previews reject markup, declarations and external URLs but preserve plain colors', () => {
    for (const color of ['"><img src=x data-probe="injected">', 'url(https://example.invalid/pixel)', '#fff;background:url(x)', 'rgb(0 0 0)']) {
      expect(ui.swatchMarkup(color)).not.toContain('style=');
    }
    expect(ui.swatchMarkup('#336535')).toContain('background-color:#336535');
    expect(ui.swatchMarkup('black')).toContain('background-color:black');
  });

  test.each(['source', 'sourceSha256', 'totalPaths'])('import identity requires exact %s match', field => {
    const identity = { source: 'versions/v9-human-cleanup.svg', sourceSha256: 'v9-sha', totalPaths: 152 };
    const imported = { ...identity, shapes: { 0: { action: 'intentional', note: '' } }, [field]: field === 'totalPaths' ? 153 : 'v8' };
    expect(() => ui.validateAnnotationImport(imported, identity)).toThrow(field + ' does not match');
  });

  test.each([
    ['152', { action: 'fix' }], ['-1', { action: 'fix' }], ['1.5', { action: 'fix' }],
    ['01', { action: 'fix' }], ['NaN', { action: 'fix' }], ['2', { action: 'repair' }],
    ['2', { action: 'fix', note: 5 }], ['2', null],
  ])('import rejects invalid entry %s atomically before returning a batch', (index, annotation) => {
    const identity = { source: 'current.svg', sourceSha256: 'current-sha', totalPaths: 152 };
    expect(() => ui.validateAnnotationImport({ ...identity, shapes: { 0: { action: 'intentional' }, [index]: annotation } }, identity)).toThrow();
  });

  test('analysis is cached on shapes, deterministic and timestamp-free, including metric handoff', () => {
    const detector = jest.spyOn(utils, 'detectSuspectGeometry');
    const shape = analyzed('M0 0 L0 0');
    const first = ui.analysisPayload([shape]);
    ui.detailMarkup(shape);
    const markdown = ui.analysisMarkdown([shape]);
    expect(ui.analysisPayload([shape])).toEqual(first);
    expect(detector).toHaveBeenCalledTimes(1);
    expect(first.summary).toEqual({ totalPaths: 1, suspectPaths: 1, totalFindings: 2, byType: { duplicate_anchor: 1, zero_length_chord: 1 } });
    expect(first.paths[0].metrics).toMatchObject({ nodes: 2, cubics: 0, lines: 1 });
    expect(JSON.stringify(first)).not.toMatch(/reviewedAt|timestamp|"el"|"parsed"/);
    expect(markdown).toContain('### Path metrics');
    detector.mockRestore();
  });

  test('true-index mapping in both directions and categories use the v8/v9 fixtures', () => {
    const a = ui.analyzeShapes(utils.extractSvgPaths(source('versions/v8-round-8.svg')));
    const b = ui.analyzeShapes(utils.extractSvgPaths(source('versions/v9-human-cleanup.svg')));
    const alignment = ui.buildAlignment(a, b);
    expect(ui.comparison(alignment.byA.get(124)).category).toBe('deleted');
    expect(alignment.byA.get(125)).toBe(alignment.byB.get(124));
    expect(ui.compareMarkup(alignment.byB.get(124), 'v8', 'v9-human')).toContain('A: v8 #125 ↔ B: v9-human #124');
    expect(ui.comparison({ a: null, b: b[0] }).category).toBe('added');
    const manifest = JSON.parse(source('versions/manifest.json'));
    expect(ui.defaultCompareIds(manifest.versions, manifest.current)).toEqual({ a: 'v8', b: 'v9-human' });
  });
});

describe('Gaia review browser integration (DOM)', () => {
  const GAIA_REVIEW_DOM_TIMEOUT_MS = 30000;
  let dom, window, context, dimensions;

  async function load(withUtils = true, files = {}) {
    dom = new JSDOM(source('index.html'), { url: 'http://localhost/tools/gaia-shape-review/', runScripts: 'outside-only', pretendToBeVisual: true });
    window = dom.window;
    window.fetch = jest.fn(async url => {
      const text = files[url] || source(url);
      return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
    });
    dimensions = { a: { width: 580, height: 500 }, b: { width: 580, height: 500 }, shared: { width: 1180, height: 520 } };
    for (const key of ['a', 'b']) {
      window.document.querySelector('#cmp-' + key + '-viewport').getBoundingClientRect = () => ({
        left: 0, top: 0, ...(window.document.body.classList.contains('mode-compare')
          ? window.document.querySelector('#cmp-grid').classList.contains('manual-blink') ? dimensions.shared : dimensions[key]
          : { width: 0, height: 0 }),
      });
    }
    context = dom.getInternalVMContext();
    if (withUtils) vm.runInContext(source('path-utils.js'), context);
    vm.runInContext(source('analysis-ui.js'), context);
    await vm.runInContext(source('app.js'), context);
  }

  afterEach(() => { if (dom) dom.window.close(); });

  const pane = key => vm.runInContext('CMP_' + key.toUpperCase(), context);
  const view = key => ({ scale: pane(key).scale, tx: pane(key).tx, ty: pane(key).ty });
  const focal = (key, size) => ({ x: (size.width / 2 - pane(key).tx) / pane(key).scale, y: (size.height / 2 - pane(key).ty) / pane(key).scale });
  function expectFocal(key, size, expected) {
    const point = focal(key, size);
    expect(point.x).toBeCloseTo(expected.x, 9);
    expect(point.y).toBeCloseTo(expected.y, 9);
  }
  async function importFile(payload) {
    const input = window.document.querySelector('#file-import');
    Object.defineProperty(input, 'files', { configurable: true, value: [{ text: async () => JSON.stringify(payload) }] });
    input.dispatchEvent(new window.Event('change'));
    await new Promise(resolve => setImmediate(resolve));
  }

  const settle = () => new Promise(resolve => setImmediate(resolve));
  function delayedComparison() {
    const frames = [], pending = new Map(), fetch = window.fetch;
    window.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
    window.fetch = jest.fn(url => new Promise(resolve => {
      pending.set(url, async () => resolve(await fetch(url)));
    }));
    return {
      flushFrame: () => { for (const callback of frames.splice(0)) callback(0); },
      finish: key => pending.get(key === 'a' ? 'versions/v8-round-8.svg' : 'versions/v9-human-cleanup.svg')(),
      pending,
    };
  }
  function expectFit(key, size) {
    expect(pane(key).viewInitialized).toBe(true);
    expect(view(key).scale).toBeCloseTo(Math.min(size.width, size.height) / 1024 * 0.92, 9);
    expectFocal(key, size, { x: 512, y: 512 });
  }

  test('synchronous helper order and visible fail-closed state', async () => {
    const html = source('index.html');
    expect(html.indexOf('src="path-utils.js"')).toBeLessThan(html.indexOf('src="analysis-ui.js"'));
    expect(html.indexOf('src="analysis-ui.js"')).toBeLessThan(html.indexOf('src="app.js"'));
    await load(false);
    expect(window.document.querySelector('#status').getAttribute('role')).toBe('alert');
    expect(window.document.querySelector('#detail').textContent).toContain('Geometry helpers did not load');
    expect(window.fetch).not.toHaveBeenCalled();
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('suspect filter, intentional autosave and export/import remain independent of advisories', async () => {
    await load();
    const document = window.document;
    expect(document.querySelector('#version-select').value).toBe('v9-human');
    expect(document.querySelector('#suspect-count').textContent).toMatch(/^suspects \d+$/);
    document.querySelector('#btn-suspects').click();
    expect(document.querySelector('#btn-suspects').getAttribute('aria-pressed')).toBe('true');
    for (const row of document.querySelectorAll('.row:not(.hidden-by-filter)')) {
      expect(row.querySelector('.advisory-badge')).not.toBeNull();
    }
    const index = Number(document.querySelector('.row:not(.hidden-by-filter)').dataset.index);
    window.select(index, { zoom: false });
    const action = document.querySelector('#det-action');
    action.value = 'intentional';
    action.dispatchEvent(new window.Event('change'));
    const handoff = window.exportObject();
    expect(handoff.shapes[index]).toEqual({ action: 'intentional', note: '' });
    expect(handoff.analysis.advisory).toBe(true);
    expect(handoff.analysis.paths[index].findings.length).toBeGreaterThan(0);
    expect(document.querySelector('.row[data-index="' + index + '"] .mark').textContent).toBe('keep');
    expect(JSON.parse(window.localStorage.getItem(window.storageKey())).shapes[index].action).toBe('intentional');
    expect(window.toMarkdown()).toContain('## Human annotations');
    expect(window.toMarkdown()).toContain('## Advisory analysis');
    // Imported detector payload is deliberately ignored; annotations retain the existing shape contract.
    const fileInput = document.querySelector('#file-import');
    Object.defineProperty(fileInput, 'files', { value: [{ text: async () => JSON.stringify(handoff) }] });
    action.value = 'ok'; action.dispatchEvent(new window.Event('change'));
    fileInput.dispatchEvent(new window.Event('change'));
    await new Promise(resolve => setImmediate(resolve));
    expect(window.exportObject().shapes[index].action).toBe('intentional');
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('compare click mapping, true index labels and manual blink context', async () => {
    await load();
    await window.enterCompare();
    const document = window.document;
    expect(document.querySelector('#cmp-a-select').value).toBe('v8');
    expect(document.querySelector('#cmp-b-select').value).toBe('v9-human');
    const click = (pane, index) => document.querySelector('#cmp-' + pane + '-stage path[data-cmp-index="' + index + '"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    click('a', 124);
    expect(document.querySelector('#cmp-note').textContent).toContain('deleted');
    expect(document.querySelector('#cmp-b-selection').textContent).toContain('Not present');
    click('b', 124);
    expect(document.querySelector('#cmp-a-selection').textContent).toMatch(/^#125/);
    expect(document.querySelector('#cmp-note').textContent).toContain('A: v8 #125 ↔ B: v9-human #124');
    expect(document.querySelector('#cmp-note').textContent).toContain('Δ B − A: nodes');
    click('a', 125);
    expect(document.querySelector('#cmp-b-selection').textContent).toMatch(/^#124/);
    document.querySelector('#cmp-blink').click();
    expect(document.querySelector('#cmp-blink').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('#cmp-link').disabled).toBe(true);
    document.querySelector('#cmp-blink-switch').click();
    expect(document.querySelector('#cmp-blink-status').textContent).toBe('Viewing B · v9-human');
    expect(document.querySelector('#cmp-grid').classList.contains('blink-b')).toBe(true);
    expect(document.querySelector('#cmp-a-id').textContent).toContain('v8');
    expect(document.querySelector('#cmp-b-selection').textContent).toMatch(/^#124/);
    document.querySelector('#cmp-blink').click();
    expect(document.querySelector('#cmp-link').disabled).toBe(false);
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('delayed initial responses completed in Review leave cameras pending until the first visible Compare frame', async () => {
    await load();
    const delayed = delayedComparison(), document = window.document;
    document.querySelector('#mode-compare').click();
    delayed.flushFrame(); await settle();
    expect(delayed.pending.size).toBe(2);
    document.querySelector('#mode-review').click();
    await delayed.finish('a'); await delayed.finish('b'); await settle();
    expect(vm.runInContext('cmp.ready', context)).toBe(true);
    for (const key of ['a', 'b']) {
      expect(pane(key).viewport.getBoundingClientRect().width).toBe(0);
      expect(pane(key).viewInitialized).toBe(false);
      expect(view(key)).toEqual({ scale: 1, tx: 0, ty: 0 });
      expect(window.cmpFit(pane(key))).toBe(false);
    }
    document.querySelector('#mode-compare').click();
    expect(pane('a').viewInitialized).toBe(false);
    delayed.flushFrame(); await settle();
    for (const key of ['a', 'b']) expectFit(key, dimensions[key]);
    Object.assign(pane('a'), { scale: 4, tx: -900, ty: -740 }); window.cmpApply(pane('a'));
    const inspected = view('a');
    document.querySelector('#mode-review').click();
    document.querySelector('#mode-compare').click();
    delayed.flushFrame(); await settle();
    expect(view('a')).toEqual(inspected); expect(view('b')).toEqual(inspected);
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test.each([
    ['a', true], ['b', true], ['a', false], ['b', false],
  ])('a visible %s camera is never refitted when the other response completes hidden (linked=%s)', async (first, linked) => {
    await load();
    const delayed = delayedComparison(), document = window.document;
    document.querySelector('#mode-compare').click();
    delayed.flushFrame(); await settle();
    const link = document.querySelector('#cmp-link');
    link.checked = linked; link.dispatchEvent(new window.Event('change'));
    const other = first === 'a' ? 'b' : 'a';
    await delayed.finish(first); await settle();
    expectFit(first, dimensions[first]);
    expect(pane(other).viewInitialized).toBe(false);
    Object.assign(pane(first), { scale: 4, tx: -900, ty: -740 }); window.cmpApply(pane(first));
    const inspected = view(first), point = focal(first, dimensions[first]);
    document.querySelector('#mode-review').click();
    await delayed.finish(other); await settle();
    expect(pane(first).viewInitialized).toBe(true);
    expect(pane(other).viewInitialized).toBe(false);
    expect(view(first)).toEqual(inspected);
    document.querySelector('#mode-compare').click();
    delayed.flushFrame(); await settle();
    expect(view(first)).toEqual(inspected);
    expect(pane(other).viewInitialized).toBe(true);
    if (linked) { expect(view(other).scale).toBe(4); expectFocal(other, dimensions[other], point); }
    else expectFit(other, dimensions[other]);
    const otherView = view(other);
    document.querySelector('#mode-review').click();
    document.querySelector('#mode-compare').click();
    delayed.flushFrame(); await settle();
    expect(view(first)).toEqual(inspected); expect(view(other)).toEqual(otherView);
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('blink establishes a pending camera only at valid shared dimensions and restores its independent pending state safely', async () => {
    await load();
    dimensions.b = { width: 0, height: 0 };
    await window.enterCompare();
    expect(pane('a').viewInitialized).toBe(true); expect(pane('b').viewInitialized).toBe(false);
    const document = window.document, link = document.querySelector('#cmp-link');
    link.checked = false; link.dispatchEvent(new window.Event('change'));
    Object.assign(pane('a'), { scale: 4, tx: -900, ty: -740 }); window.cmpApply(pane('a'));
    const inspected = view('a'), point = focal('a', dimensions.a);
    document.querySelector('#cmp-blink').click();
    expect(pane('b').viewInitialized).toBe(true);
    expectFocal('b', dimensions.shared, point);
    const shared = view('a');
    window.enterReview();
    vm.runInContext('cmpViews.resize()', context);
    expect(view('a')).toEqual(shared); expect(view('b')).toEqual(shared);
    await window.enterCompare();
    expect(view('a').scale).toBe(4); expectFocal('a', dimensions.shared, point);
    document.querySelector('#cmp-blink').click();
    expect(view('a')).toEqual(inspected);
    expect(pane('b').viewInitialized).toBe(false);
    dimensions.b = { width: 580, height: 500 };
    window.dispatchEvent(new window.Event('resize'));
    expectFit('b', dimensions.b); expect(view('a')).toEqual(inspected);
    expect(link.checked).toBe(false);
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test.each(['a', 'b'])('linked %s selector reload preserves non-fit inspection and re-synchronizes both panes', async key => {
    await load();
    await window.enterCompare();
    Object.assign(pane(key), { scale: 4.5, tx: -1203, ty: -837 });
    window.cmpApply(pane(key));
    const before = view(key);
    const select = window.document.querySelector('#cmp-' + key + '-select');
    select.value = key === 'a' ? 'v9-human' : 'v8';
    select.dispatchEvent(new window.Event('change'));
    await new Promise(resolve => setImmediate(resolve));
    expect(vm.runInContext('cmp.ready', context)).toBe(true);
    expect(window.document.querySelector('#cmp-link').checked).toBe(true);
    expect(view('a')).toEqual(before);
    expect(view('b')).toEqual(before);
    expect(window.document.querySelector('#cmp-a-stage').style.transform).toBe(window.document.querySelector('#cmp-b-stage').style.transform);
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test.each(['a', 'b'])('linked %s reload also preserves the centered artwork point when header geometry changes', async key => {
    await load(); await window.enterCompare();
    Object.assign(pane(key), { scale: 4, tx: -1080, ty: -720 }); window.cmpApply(pane(key));
    const point = focal(key, dimensions[key]);
    dimensions[key] = { width: 560, height: 470 };
    const select = window.document.querySelector('#cmp-' + key + '-select');
    select.value = key === 'a' ? 'v9-human' : 'v8'; select.dispatchEvent(new window.Event('change'));
    await new Promise(resolve => setImmediate(resolve));
    for (const side of ['a', 'b']) { expect(view(side).scale).toBe(4); expectFocal(side, dimensions[side], point); }
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('independent blink preserves active B focal point, resize context and exact pre-blink views on exit', async () => {
    await load();
    dimensions.b = { width: 540, height: 480 };
    await window.enterCompare();
    const document = window.document;
    const link = document.querySelector('#cmp-link');
    link.checked = false; link.dispatchEvent(new window.Event('change'));
    Object.assign(pane('a'), { scale: 3, tx: -850, ty: -350 }); window.cmpApply(pane('a'));
    Object.assign(pane('b'), { scale: 6, tx: -1650, ty: -2250 }); window.cmpApply(pane('b'));
    const beforeA = view('a'), beforeB = view('b');
    const point = focal('b', dimensions.b);
    document.querySelector('#cmp-blink').click();
    expect(document.querySelector('#cmp-blink-status').textContent).toBe('Viewing B · v9-human');
    expect(link.checked).toBe(true); expect(link.disabled).toBe(true);
    for (const key of ['a', 'b']) { expect(view(key).scale).toBe(6); expectFocal(key, dimensions.shared, point); }
    const sharedBefore = view('b');
    document.querySelector('#cmp-blink-switch').click();
    expect(view('a')).toEqual(sharedBefore); expect(view('b')).toEqual(sharedBefore);
    dimensions.shared = { width: 374, height: 370 };
    dimensions.a = dimensions.b = { width: 374, height: 350 };
    window.dispatchEvent(new window.Event('resize'));
    for (const key of ['a', 'b']) { expect(view(key).scale).toBe(6); expectFocal(key, dimensions.shared, point); }
    document.querySelector('#cmp-blink').click();
    expect(link.checked).toBe(false); expect(link.disabled).toBe(false);
    expect(view('a')).toEqual(beforeA); expect(view('b')).toEqual(beforeB);
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('linked blink entry and exit keep the latest focal point at the same scale, including resize', async () => {
    await load(); await window.enterCompare();
    Object.assign(pane('a'), { scale: 5, tx: -1750, ty: -1450 }); window.cmpApply(pane('a'));
    const start = focal('a', dimensions.a);
    window.document.querySelector('#cmp-blink').click();
    expect(view('a').scale).toBe(5); expectFocal('a', dimensions.shared, start);
    window.document.querySelector('#cmp-blink-switch').click();
    window.cmpZoomAt(pane('b'), 700, 200, 1.5);
    const current = focal('b', dimensions.shared);
    dimensions.shared = { width: 374, height: 380 };
    dimensions.a = dimensions.b = { width: 374, height: 350 };
    window.dispatchEvent(new window.Event('resize'));
    expectFocal('b', dimensions.shared, current);
    window.document.querySelector('#cmp-blink').click();
    expect(window.document.querySelector('#cmp-link').checked).toBe(true);
    for (const key of ['a', 'b']) { expect(view(key).scale).toBe(7.5); expectFocal(key, dimensions[key], current); }
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('390x844 layout contract gives display:contents children zero-minimum tracks and wrap-safe headers', async () => {
    await load();
    Object.defineProperty(window, 'innerWidth', { value: 390 });
    Object.defineProperty(window, 'innerHeight', { value: 844 });
    const style = window.document.createElement('style');
    style.textContent = source('styles.css'); window.document.head.appendChild(style);
    const rules = [...style.sheet.cssRules];
    const rule = selector => rules.find(r => r.selectorText === selector).style;
    expect(rule('.cmp-grid').getPropertyValue('grid-template-columns')).toBe('minmax(0, 1fr) minmax(0, 1fr)');
    expect(rule('.cmp-grid').getPropertyValue('min-width')).toBe('0');
    for (const selector of ['.cmp-head', '.cmp-canvas', '.cmp-selection']) expect(rule(selector).getPropertyValue('min-width')).toBe('0');
    expect(rule('.cmp-selection').getPropertyValue('overflow-wrap')).toBe('anywhere');
    expect(rule('.cmp-id').getPropertyValue('text-overflow')).toBe('ellipsis');
    const mobile = rules.find(r => r.conditionText === '(max-width: 819px)');
    const mobileGrid = [...mobile.cssRules].find(r => r.selectorText === '.cmp-grid');
    expect(mobileGrid.style.getPropertyValue('grid-template-columns')).toBe('minmax(0, 1fr)');
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('v8 handoff cannot attach index 124 to v9; rejection leaves decisions and autosave unchanged', async () => {
    await load();
    window.setAnnotation(0, { action: 'intentional', note: 'keep' });
    const before = window.exportObject().shapes;
    const saved = window.localStorage.getItem(window.storageKey());
    const manifest = JSON.parse(source('versions/manifest.json'));
    await importFile({ source: 'versions/v8-round-8.svg', sourceSha256: manifest.versions.find(v => v.id === 'v8').sha256, totalPaths: 153, shapes: { 124: { action: 'delete', note: 'v8 only' } } });
    expect(window.exportObject().shapes).toEqual(before);
    expect(window.localStorage.getItem(window.storageKey())).toBe(saved);
    expect(window.document.querySelector('#status').textContent).toContain('Import rejected: source does not match');
    expect(window.document.querySelector('#status').getAttribute('role')).toBe('alert');
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('invalid import rejects the whole batch; a valid current export still round-trips', async () => {
    await load();
    window.setAnnotation(0, { action: 'intentional', note: 'keep' });
    const valid = window.exportObject(), saved = window.localStorage.getItem(window.storageKey());
    await importFile({ ...valid, shapes: { 1: { action: 'delete' }, 152: { action: 'fix' } } });
    expect(window.exportObject().shapes).toEqual(valid.shapes);
    expect(window.localStorage.getItem(window.storageKey())).toBe(saved);
    expect(window.document.querySelector('#status').textContent).toContain('Import rejected');
    window.setAnnotation(0, { action: 'ok', note: '' });
    await importFile(valid);
    expect(window.exportObject().shapes).toEqual(valid.shapes);
    expect(window.document.querySelector('#status').textContent).toBe('Imported 1 annotations.');
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);

  test('malicious fill and name stay text in row, legend and detail without HTML or CSS injection', async () => {
    const malicious = '"><img src=x data-probe="injected">';
    const encoded = '&quot;&gt;&lt;img src=x data-probe=&quot;injected&quot;&gt;';
    await load(true, { 'versions/v9-human-cleanup.svg': '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0 L10 10" fill="' + encoded + '" id="' + encoded + '"/></svg>' });
    window.select(0, { zoom: false });
    for (const selector of ['.row', '#legend', '#detail']) {
      const host = window.document.querySelector(selector);
      expect(host.querySelector('img, [data-probe]')).toBeNull();
      expect(host.querySelector('.sw').hasAttribute('style')).toBe(false);
    }
    expect(window.document.querySelector('.row .txt').textContent).toBe(malicious);
    expect(window.document.querySelector('#detail .kv').textContent).toContain(malicious.toUpperCase());
    expect(window.document.querySelector('#legend').textContent).toContain(malicious.toUpperCase());
  }, GAIA_REVIEW_DOM_TIMEOUT_MS);
});

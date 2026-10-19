'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  CANONICAL_FILES, EXPECTED_CANONICAL, EXPECTED_RENDERED, EXPECTED_COMPACT_INLINE_BYTES, GENERATED_FILES,
  sha256, svgMetrics, normalizedGeometry, compactInlineMarkup, injectCompactInlineMarkup,
  renderSvgPng, encodeIco, expectedOutputs, checkBrandAssets, syncBrandAssets, parseArgs, main
} = require('../scripts/build-brand-assets');

const repoRoot = path.resolve(__dirname, '..');
const source = kind => fs.readFileSync(path.join(repoRoot, CANONICAL_FILES[kind]));
const HUMAN_V9_SNAPSHOT = Object.freeze({
  full: Object.freeze({ bytes: 58028, sha256: '741651d79c99038d63a24fff8edb05a543d0b044b74c0c7be9619c8d147a70e7', colors: 8, viewBox: '0 0 1024 1024', paths: 152 }),
  compact: Object.freeze({ bytes: 58036, sha256: '4903be85ec985149e013ee789819c1b50b3b5e2ed6220d94d03314945a800ac1', colors: 8, viewBox: '0 0 1024 1024', paths: 152 }),
  micro: Object.freeze({ bytes: 58034, sha256: 'c2bcd6341d673a391dcd13d5f6afafe932a11840e1efeaaf1a808b804847387e', colors: 8, viewBox: '0 0 1024 1024', paths: 152 })
});
const NEW_V1_SNAPSHOT = Object.freeze({
  full: Object.freeze({ bytes: 51964, sha256: 'ff8ebb9123b2c60851a6b6bfe16a43a86d4bc3bd17fbf950cb07f537fbf4c666', colors: 8, viewBox: '0 0 1024 1024', paths: 152 }),
  compact: Object.freeze({ bytes: 51972, sha256: '95ffebcc23be5f928396fdea69d6da1d3e3ebc5e29f3c8a81e1f80655606031b', colors: 8, viewBox: '0 0 1024 1024', paths: 152 }),
  micro: Object.freeze({ bytes: 51970, sha256: 'f0e1c8e66c03e2d6721795752d3faeacddd979665b30a4e66a2380d35e9ddf48', colors: 8, viewBox: '0 0 1024 1024', paths: 152 })
});
function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-brand-assets-'));
  for (const file of Object.values(CANONICAL_FILES)) { const target = path.join(root, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(path.join(repoRoot, file), target); }
  const splash = path.join(root, 'public/html/02-body-loading-splash.html'); fs.mkdirSync(path.dirname(splash), { recursive: true }); fs.writeFileSync(splash, '<div><!-- gaia-compact-inline:start --><!-- gaia-compact-inline:end --></div>'); return root;
}
function dimensions(bytes) { return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]; }

describe('Gaia brand asset generator', () => {
  test('freezes all three canonical hashes, geometry, viewBox, colors, and path count', () => {
    const geometries = Object.keys(CANONICAL_FILES).map(kind => { const bytes = source(kind); expect(svgMetrics(bytes)).toEqual(EXPECTED_CANONICAL[kind]); return normalizedGeometry(bytes); });
    expect(new Set(geometries).size).toBe(1);
  });

  test('preserves the superseded human v9 and new v1 source families as byte-frozen restoration inputs', () => {
    for (const [kind, expected] of Object.entries(HUMAN_V9_SNAPSHOT)) {
      const bytes = fs.readFileSync(path.join(repoRoot, 'brand/snapshots/human-v9', `${kind}.svg`));
      expect(svgMetrics(bytes)).toEqual(expected);
    }
    for (const [kind, expected] of Object.entries(NEW_V1_SNAPSHOT)) {
      const bytes = fs.readFileSync(path.join(repoRoot, 'brand/snapshots/new-v1', `${kind}.svg`));
      expect(svgMetrics(bytes)).toEqual(expected);
    }
  });

  test('keeps editor and RDF metadata out of canonical sources and inline splash markup', () => {
    const editorMetadata = /(?:\b(?:inkscape|sodipodi):|xmlns:(?:inkscape|sodipodi|rdf|cc|dc)\s*=|<metadata\b|<rdf:RDF\b)/i;
    for (const kind of Object.keys(CANONICAL_FILES)) expect(source(kind).toString()).not.toMatch(editorMetadata);
    expect(compactInlineMarkup(source('compact'))).not.toMatch(editorMetadata);
  });

  test('creates the approved compact inline body exactly once and preserves the canonical viewBox', () => {
    const markup = compactInlineMarkup(source('compact'));
    expect(markup).toMatch(/^<svg class="gaia-compact-mark" viewBox="0 0 1024 1024"/);
    expect(Buffer.byteLength(markup)).toBe(EXPECTED_COMPACT_INLINE_BYTES);
    expect(markup).not.toMatch(/<(?:script|image|foreignObject)\b|\b(?:href|xlink:href)\s*=/i);
    const output = injectCompactInlineMarkup(Buffer.from('<!-- gaia-compact-inline:start --><!-- gaia-compact-inline:end -->'), source('compact')).toString();
    expect((output.match(/gaia-compact-mark/g) || []).length).toBe(1);
    expect(() => injectCompactInlineMarkup(Buffer.from(`<span class="gaia-compact-mark"></span>${'<!-- gaia-compact-inline:start --><!-- gaia-compact-inline:end -->'}`), source('compact'))).toThrow(/existing compact mark/);
  });

  test('keeps nested attributes byte-significant during geometry comparison', () => {
    const mutated = source('compact').toString().replace('id="gaia-badge-base"', 'width="999" id="gaia-badge-base"');
    expect(normalizedGeometry(Buffer.from(mutated))).not.toBe(normalizedGeometry(source('full')));
  });

  test('uses deterministic resvg PNGs and embeds their exact bytes in ICO', () => {
    const png16 = renderSvgPng(source('micro'), 16); const png32 = renderSvgPng(source('compact'), 32);
    expect(dimensions(png16)).toEqual([16, 16]); expect(dimensions(png32)).toEqual([32, 32]);
    expect(renderSvgPng(source('micro'), 16)).toEqual(png16);
    expect(sha256(png16)).toBe(EXPECTED_RENDERED['public/favicon-16x16.png']); expect(sha256(png32)).toBe(EXPECTED_RENDERED['public/favicon-32x32.png']);
    const ico = encodeIco(png16, png32); expect(sha256(ico)).toBe(EXPECTED_RENDERED['public/favicon.ico']);
    expect(ico.subarray(38, 38 + png16.length)).toEqual(png16); expect(ico.subarray(38 + png16.length)).toEqual(png32);
  });

  test('checks by default, writes explicitly, and remains byte-idempotent', () => {
    const root = fixtureRoot(); try {
      expect(checkBrandAssets({ rootDir: root })).toMatchObject({ ok: false, stale: GENERATED_FILES }); syncBrandAssets({ rootDir: root });
      const first = new Map(GENERATED_FILES.map(file => [file, fs.readFileSync(path.join(root, file))])); expect(checkBrandAssets({ rootDir: root })).toMatchObject({ ok: true, stale: [] }); syncBrandAssets({ rootDir: root });
      for (const [file, bytes] of first) expect(fs.readFileSync(path.join(root, file))).toEqual(bytes);
      fs.appendFileSync(path.join(root, 'public/favicon.svg'), 'stale'); expect(checkBrandAssets({ rootDir: root }).stale).toEqual(['public/favicon.svg']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test('supports only explicit sync CLI flags and never writes during check', () => {
    expect(parseArgs([])).toEqual({ write: false }); expect(parseArgs(['--write'])).toEqual({ write: true }); expect(parseArgs(['--sync'])).toEqual({ write: true }); expect(() => parseArgs(['--force'])).toThrow('Unknown argument');
    const root = fixtureRoot(); const logger = { log: jest.fn(), error: jest.fn() }; const exit = jest.fn(); try { main({ rootDir: root, logger, exit }); expect(exit).toHaveBeenLastCalledWith(1); expect(fs.existsSync(path.join(root, 'public/favicon.svg'))).toBe(false); main({ argv: ['--write'], rootDir: root, logger, exit }); expect(exit).toHaveBeenLastCalledWith(0); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

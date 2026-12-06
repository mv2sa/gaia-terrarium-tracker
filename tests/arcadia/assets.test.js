'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const contract = require('../../lib/arcadia-contract.json');
const {
  ARCADIA_ASSET_MANIFEST,
  listAssetIds,
  getManifestEntry
} = require('../../lib/arcadia/asset-manifest');
const {
  DEMO_ASSET_SCHEME,
  MEDIA_ROOT,
  buildDemoAssetUrl,
  parseDemoAssetId,
  resolveAssetAbsolutePath,
  resolveDemoAsset,
  listRequiredAssetIds
} = require('../../lib/arcadia/asset-resolver');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Minimal JPEG SOF0/SOF2 marker parser used to prove the committed stills are genuinely
// decodable JPEGs with the exact dimensions recorded in the manifest, without shelling out to
// an external image tool that may not be present in every CI environment.
function readJpegDimensions(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9) return null; // EOI reached without finding a SOF marker
    const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    const segmentLength = buffer.readUInt16BE(offset + 2);
    if (isStartOfFrame) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += 2 + segmentLength;
  }
  return null;
}

// Walks top-level ISO BMFF boxes and returns their (type, size) pairs, or null if the buffer
// does not look like a well-formed box stream. Used to prove the committed clip is a genuine,
// structurally sound MP4 container (ftyp/moov/mdat present) without requiring ffprobe.
function readMp4TopLevelBoxes(buffer) {
  if (buffer.length < 8 || buffer.slice(4, 8).toString('ascii') !== 'ftyp') return null;
  const boxes = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.slice(offset + 4, offset + 8).toString('ascii');
    if (!/^[a-zA-Z0-9]{4}$/.test(type) || size < 8) return null;
    boxes.push({ type, size });
    offset += size;
  }
  return offset === buffer.length ? boxes : null;
}

function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

describe('Project Arcadia synthetic asset pack', () => {
  test('manifest declares exactly the contract-required asset ids, in order', () => {
    expect(listAssetIds()).toEqual(contract.content.required_asset_ids);
    expect(ARCADIA_ASSET_MANIFEST.length).toBe(contract.content.minimum_assets);
  });

  test('every manifest entry carries all contract-required provenance fields', () => {
    for (const requiredField of contract.provenance.required_asset_fields) {
      for (const entry of ARCADIA_ASSET_MANIFEST) {
        expect(entry).toHaveProperty(requiredField);
        expect(entry[requiredField]).not.toBeUndefined();
      }
    }
  });

  test('every manifest entry carries the contract-required artifact fields', () => {
    for (const requiredField of contract.provenance.required_artifact_fields) {
      for (const entry of ARCADIA_ASSET_MANIFEST) {
        expect(entry).toHaveProperty(requiredField);
      }
    }
    for (const entry of ARCADIA_ASSET_MANIFEST) {
      expect(entry.generation_source).toBe(contract.provenance.generation_source);
    }
  });

  test('every manifest entry is marked synthetic and carries usage/alt copy with no forbidden-source markers', () => {
    const forbidden = contract.provenance.forbidden_sources;
    for (const entry of ARCADIA_ASSET_MANIFEST) {
      expect(entry.synthetic).toBe(true);
      expect(typeof entry.usage).toBe('string');
      expect(entry.usage.length).toBeGreaterThan(10);
      expect(entry.usage).toContain('Not a real photograph or video of any animal or enclosure.');
      expect(entry.usage).toContain('GPL-3.0-or-later');
      expect(entry.usage.toLowerCase()).not.toContain('not licensed for use outside');
      expect(typeof entry.alt).toBe('string');
      expect(entry.alt.length).toBeGreaterThan(10);
      expect(typeof entry.purpose).toBe('string');
      expect(typeof entry.generation_note).toBe('string');
      for (const marker of forbidden) {
        expect(entry.generator.toLowerCase()).not.toContain(marker.replace(/_/g, ' '));
        expect(entry.generation_note.toLowerCase()).not.toContain(marker.replace(/_/g, ' '));
      }
      // Explicit no-real-photo / no-network-generation assertions per asset.
      expect(entry.generation_note).not.toMatch(/https?:\/\//i);
      expect(entry.generation_note.toLowerCase()).toMatch(/no camera, .*(photograph|video capture).*, or generative model was used/);
    }
  });

  test('sha256 in the manifest matches the actual bytes on disk for every asset', () => {
    for (const entry of ARCADIA_ASSET_MANIFEST) {
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
      const absolutePath = path.resolve(REPO_ROOT, entry.servedPath);
      const buffer = fs.readFileSync(absolutePath);
      expect(sha256Of(buffer)).toBe(entry.sha256);
    }
  });

  test('source SVG artwork referenced by each manifest entry exists on disk', () => {
    for (const entry of ARCADIA_ASSET_MANIFEST) {
      const absoluteSource = path.resolve(REPO_ROOT, entry.sourcePath);
      expect(fs.existsSync(absoluteSource)).toBe(true);
      expect(entry.sourcePath.endsWith('.svg')).toBe(true);
    }
  });

  test('served paths live under public/demo/arcadia/media and resolve to files that exist', () => {
    for (const entry of ARCADIA_ASSET_MANIFEST) {
      expect(entry.servedPath.startsWith('public/demo/arcadia/media/')).toBe(true);
      const absolutePath = path.resolve(REPO_ROOT, entry.servedPath);
      expect(fs.existsSync(absolutePath)).toBe(true);
      expect(fs.statSync(absolutePath).isFile()).toBe(true);
    }
  });

  test('no unmanifested files exist under public/demo/arcadia/media', () => {
    const actualFiles = fs.readdirSync(MEDIA_ROOT).sort();
    const manifestFiles = ARCADIA_ASSET_MANIFEST
      .map(entry => path.basename(entry.servedPath))
      .sort();
    expect(actualFiles).toEqual(manifestFiles);
  });

  test('every JPEG still is a decodable JPEG whose SOF dimensions match the manifest', () => {
    const stills = ARCADIA_ASSET_MANIFEST.filter(entry => entry.mimeType === 'image/jpeg');
    expect(stills.length).toBe(12);
    for (const entry of stills) {
      const buffer = fs.readFileSync(path.resolve(REPO_ROOT, entry.servedPath));
      expect(buffer.slice(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      const dims = readJpegDimensions(buffer);
      expect(dims).not.toBeNull();
      expect(dims).toEqual({ width: entry.width, height: entry.height });
    }
  });

  test('the timelapse clip is a structurally valid MP4 with the manifest-declared dimensions', () => {
    const entry = getManifestEntry('arcadia-timelapse-clip');
    expect(entry.mimeType).toBe('video/mp4');
    const buffer = fs.readFileSync(path.resolve(REPO_ROOT, entry.servedPath));
    const boxes = readMp4TopLevelBoxes(buffer);
    expect(boxes).not.toBeNull();
    const boxTypes = boxes.map(box => box.type);
    expect(boxTypes[0]).toBe('ftyp');
    expect(boxTypes).toEqual(expect.arrayContaining(['moov', 'mdat']));
    expect(entry.width).toBe(640);
    expect(entry.height).toBe(480);
    expect(entry.durationSeconds).toBeGreaterThan(0);
  });

  test('crop rectangles stay within their declared source canvas and focal points fall inside the crop', () => {
    for (const entry of ARCADIA_ASSET_MANIFEST) {
      const { crop, focal_point: focalPoint } = entry;
      expect(crop.x).toBeGreaterThanOrEqual(0);
      expect(crop.y).toBeGreaterThanOrEqual(0);
      expect(crop.x + crop.width).toBeLessThanOrEqual(crop.source_width);
      expect(crop.y + crop.height).toBeLessThanOrEqual(crop.source_height);
      expect(focalPoint.x).toBeGreaterThanOrEqual(0);
      expect(focalPoint.x).toBeLessThanOrEqual(1);
      expect(focalPoint.y).toBeGreaterThanOrEqual(0);
      expect(focalPoint.y).toBeLessThanOrEqual(1);
    }
  });

  test('crop source dimensions match each source SVG canvas', () => {
    for (const entry of ARCADIA_ASSET_MANIFEST) {
      const source = fs.readFileSync(path.join(REPO_ROOT, entry.sourcePath), 'utf8');
      const viewBox = source.match(/\bviewBox="0 0 (\d+) (\d+)"/);
      expect(viewBox).not.toBeNull();
      expect(entry.crop.source_width).toBe(Number(viewBox[1]));
      expect(entry.crop.source_height).toBe(Number(viewBox[2]));
    }
  });

  test('the misting-recovery gecko is grounded on the cork branch', () => {
    const source = fs.readFileSync(
      path.join(REPO_ROOT, 'public/demo/arcadia/source/arcadia-misting-recovery.svg'),
      'utf8'
    );
    const transform = source.match(/id="godofredo"[^>]+transform="translate\((\d+),(\d+)\)/);
    expect(transform).not.toBeNull();
    const x = Number(transform[1]);
    const y = Number(transform[2]);
    const branchY = 1020 + ((x - 180) * (540 - 1020)) / (1360 - 180);
    expect(Math.abs(branchY - y)).toBeLessThan(180);
  });

  test('getManifestEntry returns null for an unknown id', () => {
    expect(getManifestEntry('not-a-real-asset')).toBeNull();
  });
});

// These assertions defend the *content* of the redraw (Godofredo must read as a crested gecko,
// not a beetle/blob) against silent regressions, using durable semantic hooks in the SVG source
// and the manifest alt copy rather than brittle pixel snapshots.
describe('Project Arcadia crested-gecko anatomy and scene semantics (source hooks)', () => {
  const SOURCE_DIR = path.resolve(REPO_ROOT, 'public/demo/arcadia/source');
  const readSource = name => fs.readFileSync(path.join(SOURCE_DIR, name), 'utf8');
  const allSourceNames = fs.readdirSync(SOURCE_DIR).filter(f => f.endsWith('.svg'));
  const geckoScenes = allSourceNames.filter(f => readSource(f).includes('id="godofredo"'));

  test('the shared gecko appears in the expected scenes and is absent from ambient-only scenes', () => {
    expect(geckoScenes.sort()).toEqual([
      'arcadia-misting-recovery.svg',
      'arcadia-overview-night.svg',
      'arcadia-upload-candidate.svg',
      'godofredo-evening-sighting.svg',
      'godofredo-feeding.svg',
      'godofredo-pending-review.svg',
      'godofredo-profile-left.svg',
      'godofredo-profile-right.svg'
    ]);
    for (const ambient of ['arcadia-overview-day.svg', 'arcadia-condensation.svg', 'arcadia-foliage.svg', 'arcadia-cleanup-crew.svg']) {
      expect(readSource(ambient)).not.toContain('id="godofredo"');
    }
  });

  test('every gecko group is an accessible, fully-formed crested-gecko silhouette', () => {
    for (const name of geckoScenes) {
      const svg = readSource(name);
      // Accessibility: the group is exposed as an image with a descriptive label.
      expect(svg).toMatch(/<g id="godofredo"[^>]*role="img"[^>]*aria-label="Godofredo the crested gecko"/);
      // Core anatomy hooks (body silhouette, wedge head via eye, four-limb + splayed pads, crest).
      for (const cls of [
        'gecko-body', 'gecko-tail', 'gecko-limb', 'gecko-foot', 'gecko-toepad',
        'gecko-crest', 'gecko-eyelash', 'gecko-eye-iris', 'gecko-eye-pupil', 'gecko-eye-catchlight'
      ]) {
        expect(svg).toContain(`class="${cls}"`);
      }
      // The tail is an attached tapering path, never a detached sphere.
      expect(svg).toMatch(/<path class="gecko-tail" d="M[^"]*C[^"]*"/);
      // Multiple splayed climbing feet (near + far limbs imply four legs).
      expect((svg.match(/class="gecko-foot"/g) || []).length).toBeGreaterThanOrEqual(2);
      expect((svg.match(/class="gecko-toe"/g) || []).length).toBeGreaterThanOrEqual(8);
    }
  });

  test('the eye has a vertical slit pupil (taller than wide) with an iris and catchlight', () => {
    for (const name of geckoScenes) {
      const svg = readSource(name);
      const pupil = svg.match(/class="gecko-eye-pupil" cx="[-0-9.]+" cy="[-0-9.]+" rx="([0-9.]+)" ry="([0-9.]+)"/);
      expect(pupil).not.toBeNull();
      const rx = Number(pupil[1]);
      const ry = Number(pupil[2]);
      expect(ry).toBeGreaterThan(rx * 2); // clearly a vertical slit, not a round pupil
    }
  });

  test('the crest/eyelash fringe is a continuous body-tone ridge, not orange spikes', () => {
    for (const name of geckoScenes) {
      const svg = readSource(name);
      // Crest and eyelash are filled paths in a warm body-adjacent brown, not saturated orange.
      expect(svg).toMatch(/<path class="gecko-crest" d="[^"]*" fill="#a9784a"/);
      expect(svg).toMatch(/<path class="gecko-eyelash" d="[^"]*" fill="#a9784a"/);
      // The old orange spike colour must not come back.
      expect(svg).not.toContain('#e08b3f');
    }
  });

  test('profile-right is a distinct pose, not an obvious clipped mirror of profile-left', () => {
    const left = readSource('godofredo-profile-left.svg');
    const right = readSource('godofredo-profile-right.svg');
    const xf = svg => svg.match(/<g id="godofredo"[^>]*transform="([^"]+)"/)[1];
    const leftXf = xf(left);
    const rightXf = xf(right);
    expect(leftXf).not.toBe(rightXf);
    // The left profile is mirrored to face left; the right profile is not a mirror.
    expect(leftXf).toContain('scale(-1,1)');
    expect(rightXf).not.toContain('scale(-1,1)');
    // Different rotation proves it is a genuinely different composition.
    const rot = s => (s.match(/rotate\((-?[0-9.]+)\)/) || [])[1];
    expect(rot(leftXf)).not.toBe(rot(rightXf));
  });

  test('the feeding scene shows a feeding ledge/cup with crested gecko diet and an active mouth', () => {
    const svg = readSource('godofredo-feeding.svg');
    expect(svg).toContain('class="feeding-ledge"');
    expect(svg).toContain('class="cgd-diet"');
    expect(svg).toContain('class="gecko-mouth"');
    expect(svg).toContain('class="gecko-tongue"');
  });

  test('foliage uses at least three distinct leaf silhouettes anchored to stems/nodes', () => {
    const svg = readSource('arcadia-overview-day.svg');
    for (const leaf of ['leaf-lanceolate', 'leaf-ovate', 'leaf-cordate']) {
      expect(svg).toContain(`class="leaf ${leaf}"`);
    }
    // Leaves carry midrib veins and every plant roots a stem to the branch (anchored, not floating).
    expect(svg).toContain('class="leaf-vein"');
    expect((svg.match(/class="stem"/g) || []).length).toBeGreaterThanOrEqual(3);
  });

  test('condensation is an irregular droplet/runnel field, not a repeating grid', () => {
    const svg = readSource('arcadia-condensation.svg');
    expect(svg).toContain('class="condensation-drop"');
    expect(svg).toContain('class="condensation-runnel"');
    // Droplet radii vary (an irregular scatter), unlike the old fixed r="70" lattice.
    const radii = [...svg.matchAll(/class="condensation-drop"[^>]*r="([0-9.]+)"/g)].map(m => m[1]);
    expect(radii.length).toBeGreaterThan(40);
    expect(new Set(radii).size).toBeGreaterThan(6);
    expect(svg).not.toMatch(/<circle cx="80" cy="80" r="70"/); // old grid origin cell
  });
});

describe('Project Arcadia manifest alt copy matches the redrawn content', () => {
  const byId = id => getManifestEntry(id);

  test('alt text names the crested gecko wherever the animal is visible', () => {
    for (const id of [
      'arcadia-overview-night', 'godofredo-profile-left', 'godofredo-profile-right',
      'godofredo-evening-sighting', 'godofredo-feeding', 'godofredo-pending-review',
      'arcadia-misting-recovery', 'arcadia-upload-candidate', 'arcadia-timelapse-clip'
    ]) {
      expect(byId(id).alt.toLowerCase()).toContain('crested gecko');
    }
  });

  test('profile alts state the correct facing direction', () => {
    expect(byId('godofredo-profile-left').alt.toLowerCase()).toContain('facing left');
    expect(byId('godofredo-profile-right').alt.toLowerCase()).toContain('facing right');
  });

  test('the daytime overview alt states the gecko is not visible', () => {
    expect(byId('arcadia-overview-day').alt.toLowerCase()).toContain('not visible');
  });

  test('feeding alt references the feeding diet/cup and condensation alt references droplets/runnels', () => {
    expect(byId('godofredo-feeding').alt.toLowerCase()).toMatch(/diet|cgd|cup/);
    expect(byId('arcadia-condensation').alt.toLowerCase()).toMatch(/droplet|runnel/);
  });

  test('the timelapse alt describes the dawn -> midday -> dusk -> night cycle in order', () => {
    const alt = byId('arcadia-timelapse-clip').alt.toLowerCase();
    expect(alt).toMatch(/dawn,\s*midday,\s*dusk,\s*and\s*night/);
  });
});

describe('Arcadia demo:// asset resolver', () => {
  test('buildDemoAssetUrl and parseDemoAssetId round-trip every required asset id', () => {
    for (const id of contract.content.required_asset_ids) {
      const url = buildDemoAssetUrl(id);
      expect(url).toBe(`${DEMO_ASSET_SCHEME}${id}`);
      expect(parseDemoAssetId(url)).toBe(id);
    }
  });

  test('buildDemoAssetUrl rejects ids that are not lowercase-hyphenated', () => {
    for (const invalid of ['Bad-Id', 'has space', 'trailing-', '-leading', 'has.dot', '../etc', '', 42, null, undefined]) {
      expect(() => buildDemoAssetUrl(invalid)).toThrow();
    }
  });

  test('parseDemoAssetId returns null for malformed or hostile input without throwing', () => {
    const hostileInputs = [
      null,
      undefined,
      42,
      {},
      [],
      '',
      'not-a-demo-url',
      'demo://images/canopy-morning-01', // legacy scheme, deliberately not accepted here
      `${DEMO_ASSET_SCHEME}../../../etc/passwd`,
      `${DEMO_ASSET_SCHEME}..%2f..%2fetc%2fpasswd`,
      `${DEMO_ASSET_SCHEME}sub/dir`,
      `${DEMO_ASSET_SCHEME}`,
      `${DEMO_ASSET_SCHEME}Has-Upper-Case`,
      `${DEMO_ASSET_SCHEME}trailing-hyphen-`,
      `${DEMO_ASSET_SCHEME}double--hyphen`
    ];
    for (const input of hostileInputs) {
      expect(parseDemoAssetId(input)).toBeNull();
    }
  });

  test('resolveAssetAbsolutePath rejects any path that would escape MEDIA_ROOT', () => {
    const validEntry = getManifestEntry('arcadia-overview-day');
    expect(resolveAssetAbsolutePath(validEntry.servedPath)).toBe(
      path.resolve(REPO_ROOT, validEntry.servedPath)
    );

    const traversalAttempts = [
      'public/demo/arcadia/media/../../../etc/passwd',
      '../../../../etc/passwd',
      '/etc/passwd',
      'public/demo/arcadia/source/arcadia-overview-day.svg', // real file, wrong directory
      '',
      null,
      42
    ];
    for (const attempt of traversalAttempts) {
      expect(resolveAssetAbsolutePath(attempt)).toBeNull();
    }
  });

  test('resolveDemoAsset succeeds for every required asset id and returns the right bytes', () => {
    for (const id of listRequiredAssetIds()) {
      const result = resolveDemoAsset(buildDemoAssetUrl(id));
      expect(result.ok).toBe(true);
      expect(result.id).toBe(id);
      const manifestEntry = getManifestEntry(id);
      expect(result.mimeType).toBe(manifestEntry.mimeType);
      expect(result.absolutePath).toBe(path.resolve(REPO_ROOT, manifestEntry.servedPath));
      expect(sha256Of(result.buffer)).toBe(manifestEntry.sha256);
      expect(result.manifestEntry).toBe(manifestEntry);
    }
  });

  test('resolveDemoAsset rejects an invalid/hostile demo:// reference', () => {
    const invalidRef = resolveDemoAsset(`${DEMO_ASSET_SCHEME}../../../etc/passwd`);
    expect(invalidRef).toEqual({ ok: false, reason: 'invalid_demo_asset_reference', id: null });

    const wrongScheme = resolveDemoAsset('demo://images/canopy-morning-01');
    expect(wrongScheme.ok).toBe(false);

    const notAString = resolveDemoAsset(42);
    expect(notAString.ok).toBe(false);
  });

  test('resolveDemoAsset rejects a syntactically valid but unknown asset id', () => {
    const result = resolveDemoAsset(buildDemoAssetUrl('not-a-real-asset'));
    expect(result).toEqual({ ok: false, reason: 'unknown_asset_id', id: 'not-a-real-asset' });
  });

  test('resolveDemoAsset rejects a manifest entry whose servedPath would escape MEDIA_ROOT', () => {
    const realEntry = getManifestEntry('arcadia-overview-day');
    const result = resolveDemoAsset(buildDemoAssetUrl('arcadia-overview-day'), {
      getManifestEntryImpl: () => ({ ...realEntry, servedPath: '../../../../etc/passwd' })
    });
    expect(result).toEqual({
      ok: false,
      reason: 'served_path_outside_media_root',
      id: 'arcadia-overview-day'
    });
  });

  test('resolveDemoAsset reports a missing served file without throwing', () => {
    const result = resolveDemoAsset(buildDemoAssetUrl('arcadia-overview-day'), {
      readFileImpl: () => {
        throw new Error('ENOENT: simulated missing file');
      }
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('served_file_missing');
    expect(result.id).toBe('arcadia-overview-day');
    expect(result.error).toMatch(/simulated missing file/);
  });

  test('resolveDemoAsset reports a sha256 mismatch if the served bytes were tampered with', () => {
    const result = resolveDemoAsset(buildDemoAssetUrl('arcadia-overview-day'), {
      readFileImpl: () => Buffer.from('tampered bytes, not the real asset')
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('sha256_mismatch');
    expect(result.id).toBe('arcadia-overview-day');
    expect(result.sha256).toBe(sha256Of(Buffer.from('tampered bytes, not the real asset')));
  });

  test('listRequiredAssetIds matches the contract and the manifest', () => {
    expect(listRequiredAssetIds()).toEqual(contract.content.required_asset_ids);
    expect(listRequiredAssetIds()).toEqual(listAssetIds());
  });

  test('MEDIA_ROOT points at the committed media directory', () => {
    expect(MEDIA_ROOT).toBe(path.resolve(REPO_ROOT, 'public', 'demo', 'arcadia', 'media'));
    expect(fs.statSync(MEDIA_ROOT).isDirectory()).toBe(true);
  });
});

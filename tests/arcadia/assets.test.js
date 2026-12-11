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
  while (offset + 2 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) return null;
    const marker = buffer[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 2 > buffer.length) return null;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) return null;
    const isStartOfFrame = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame && segmentLength >= 7) {
      return { height: buffer.readUInt16BE(offset + 3), width: buffer.readUInt16BE(offset + 5) };
    }
    offset += segmentLength;
  }
  return null;
}

// Walks ISO BMFF boxes within [start, end) and returns their (type, start, size, payloadStart, end)
// records, or null if malformed. Used to verify MP4 structure, dimensions, and metadata cleanliness.
function readIsoBmffBoxes(buffer, start = 0, end = buffer.length) {
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size = buffer.readUInt32BE(offset);
    const type = buffer.slice(offset + 4, offset + 8).toString('ascii');
    if (!/^[\x20-\x7e]{4}$/.test(type) || size < 8 || offset + size > end) return null;
    boxes.push({ type, start: offset, size, payloadStart: offset + 8, end: offset + size });
    offset += size;
  }
  return offset === end ? boxes : null;
}

function readMp4TopLevelBoxes(buffer) {
  if (buffer.length < 8 || buffer.slice(4, 8).toString('ascii') !== 'ftyp') return null;
  return readIsoBmffBoxes(buffer, 0, buffer.length);
}

// Parses MP4 moov -> mvhd, tkhd, and mdhd headers to read actual container dimensions, duration, and
// creation/modification timestamps without requiring external ffprobe.
function inspectMp4Moov(buffer, moovBox) {
  const children = readIsoBmffBoxes(buffer, moovBox.payloadStart, moovBox.end);
  if (!children) return null;
  let durationSeconds = 0;
  const timestamps = [];
  let width = null;
  let height = null;
  let udtaPayloadBytes = 0;
  for (const child of children) {
    if (child.type === 'mvhd') {
      const version = buffer[child.payloadStart];
      const base = child.payloadStart + 4;
      if (version === 0) {
        timestamps.push(buffer.readUInt32BE(base), buffer.readUInt32BE(base + 4));
        const timescale = buffer.readUInt32BE(base + 8);
        const duration = buffer.readUInt32BE(base + 12);
        durationSeconds = timescale > 0 ? duration / timescale : 0;
      } else if (version === 1) {
        timestamps.push(Number(buffer.readBigUInt64BE(base)), Number(buffer.readBigUInt64BE(base + 8)));
        const timescale = buffer.readUInt32BE(base + 16);
        const duration = Number(buffer.readBigUInt64BE(base + 20));
        durationSeconds = timescale > 0 ? duration / timescale : 0;
      }
    } else if (child.type === 'trak') {
      const trakChildren = readIsoBmffBoxes(buffer, child.payloadStart, child.end) || [];
      for (const tc of trakChildren) {
        if (tc.type === 'tkhd') {
          const version = buffer[tc.payloadStart];
          const base = tc.payloadStart + 4;
          if (version === 0) {
            timestamps.push(buffer.readUInt32BE(base), buffer.readUInt32BE(base + 4));
            const w = buffer.readUInt32BE(tc.end - 8) >>> 16;
            const h = buffer.readUInt32BE(tc.end - 4) >>> 16;
            if (w > 0 && h > 0) { width = w; height = h; }
          } else if (version === 1) {
            timestamps.push(Number(buffer.readBigUInt64BE(base)), Number(buffer.readBigUInt64BE(base + 8)));
            const w = buffer.readUInt32BE(tc.end - 8) >>> 16;
            const h = buffer.readUInt32BE(tc.end - 4) >>> 16;
            if (w > 0 && h > 0) { width = w; height = h; }
          }
        } else if (tc.type === 'mdia') {
          const mediaChildren = readIsoBmffBoxes(buffer, tc.payloadStart, tc.end) || [];
          for (const mdhd of mediaChildren.filter(box => box.type === 'mdhd')) {
            const version = buffer[mdhd.payloadStart];
            const base = mdhd.payloadStart + 4;
            if (version === 0 && base + 8 <= mdhd.end) {
              timestamps.push(buffer.readUInt32BE(base), buffer.readUInt32BE(base + 4));
            } else if (version === 1 && base + 16 <= mdhd.end) {
              timestamps.push(Number(buffer.readBigUInt64BE(base)), Number(buffer.readBigUInt64BE(base + 8)));
            }
          }
        }
      }
    } else if (child.type === 'udta') {
      const udtaChildren = readIsoBmffBoxes(buffer, child.payloadStart, child.end) || [];
      for (const uc of udtaChildren) {
        if (uc.type === 'meta') {
          const metaChildren = readIsoBmffBoxes(buffer, uc.payloadStart + 4, uc.end) || [];
          for (const mc of metaChildren) {
            if (mc.type === 'ilst') udtaPayloadBytes += mc.end - mc.payloadStart;
          }
        } else {
          udtaPayloadBytes += uc.end - uc.payloadStart;
        }
      }
    }
  }
  return { width, height, durationSeconds, timestamps, udtaPayloadBytes };
}

// Inspects JPEG header segments prior to SOS (0xda) and returns any disallowed metadata markers
// (APP1..APP15 0xe1..0xef including EXIF/XMP/ICC/IPTC, and COM 0xfe). Handles repeated 0xff fills.
function findJpegMetadataMarkers(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return ['INVALID_SOI'];
  const found = [];
  let offset = 2;
  while (offset + 2 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    if (offset >= buffer.length) break;
    const marker = buffer[offset];
    offset += 1;
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buffer.length) {
      found.push('TRUNCATED_SEGMENT');
      break;
    }
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) {
      found.push('INVALID_SEGMENT_LENGTH');
      break;
    }
    if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) {
      found.push(`0x${marker.toString(16)}`);
    }
    offset += segmentLength;
  }
  return found;
}

// Walks RIFF WebP chunks and returns any metadata chunks (EXIF, XMP , ICCP).
function findWebpMetadataChunks(buffer) {
  if (buffer.length < 12 || buffer.slice(0, 4).toString('ascii') !== 'RIFF'
    || buffer.slice(8, 12).toString('ascii') !== 'WEBP') {
    return ['INVALID_WEBP'];
  }
  const found = [];
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const fourcc = buffer.slice(offset, offset + 4).toString('ascii');
    const size = buffer.readUInt32LE(offset + 4);
    if (fourcc === 'EXIF' || fourcc === 'XMP ' || fourcc === 'ICCP') found.push(fourcc);
    offset += 8 + size + (size % 2);
  }
  return found;
}

function sha256Of(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

describe('Project Arcadia owner-authorized Cloud Forest media pack', () => {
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

  test('every manifest entry carries owner-authorized GPL provenance and no forbidden-source markers', () => {
    const forbidden = contract.provenance.forbidden_sources;
    for (const entry of ARCADIA_ASSET_MANIFEST) {
      expect(entry.synthetic).toBe(false);
      expect(entry.owner_authorized).toBe(true);
      expect(entry.metadata_stripped).toBe(true);
      expect(typeof entry.usage).toBe('string');
      expect(entry.usage.length).toBeGreaterThan(10);
      expect(entry.usage).toContain('Owner-authorized first-party Cloud Forest');
      expect(entry.usage).toContain('GPL-3.0-or-later');
      expect(entry.usage.toLowerCase()).not.toContain('not licensed for use outside');
      expect(typeof entry.alt).toBe('string');
      expect(entry.alt.length).toBeGreaterThan(10);
      expect(entry.alt.toLowerCase()).not.toContain('illustrated');
      expect(typeof entry.purpose).toBe('string');
      expect(typeof entry.generation_note).toBe('string');
      for (const marker of forbidden) {
        expect(entry.generator.toLowerCase()).not.toContain(marker.replace(/_/g, ' '));
        expect(entry.generation_note.toLowerCase()).not.toContain(marker.replace(/_/g, ' '));
      }
      expect(entry.generation_note).not.toMatch(/https?:\/\//i);
      expect(entry.generation_note.toLowerCase()).toContain('metadata');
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

  test('every JPEG still is decodable, matches manifest dimensions, and has zero EXIF/XMP/ICC/IPTC/COM metadata', () => {
    const stills = ARCADIA_ASSET_MANIFEST.filter(entry => entry.mimeType === 'image/jpeg');
    expect(stills.length).toBe(12);
    for (const entry of stills) {
      const buffer = fs.readFileSync(path.resolve(REPO_ROOT, entry.servedPath));
      expect(buffer.slice(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(findJpegMetadataMarkers(buffer)).toEqual([]);
      const dims = readJpegDimensions(buffer);
      expect(dims).not.toBeNull();
      expect(dims).toEqual({ width: entry.width, height: entry.height });
    }
  });

  test('the timelapse clip is a structurally valid, metadata-clean MP4 with manifest-declared dimensions', () => {
    const entry = getManifestEntry('arcadia-timelapse-clip');
    expect(entry.mimeType).toBe('video/mp4');
    const buffer = fs.readFileSync(path.resolve(REPO_ROOT, entry.servedPath));
    const boxes = readMp4TopLevelBoxes(buffer);
    expect(boxes).not.toBeNull();
    const boxTypes = boxes.map(box => box.type);
    expect(boxTypes[0]).toBe('ftyp');
    expect(boxTypes).toEqual(expect.arrayContaining(['moov', 'mdat']));
    // ISO BMFF / QuickTime GPS atom ©xyz uses single-byte Latin-1 <a9 78 79 7a>.
    expect(buffer.includes(Buffer.from('©xyz', 'latin1'))).toBe(false);
    expect(buffer.includes(Buffer.from('Exif', 'ascii'))).toBe(false);
    const moov = inspectMp4Moov(buffer, boxes.find(box => box.type === 'moov'));
    expect(moov).not.toBeNull();
    expect(moov.width).toBe(entry.width);
    expect(moov.height).toBe(entry.height);
    expect(moov.width).toBe(640);
    expect(moov.height).toBe(480);
    expect(moov.durationSeconds).toBeGreaterThan(0);
    expect(Math.abs(moov.durationSeconds - entry.durationSeconds)).toBeLessThan(0.25);
    expect(moov.timestamps.length).toBeGreaterThanOrEqual(6);
    expect(moov.timestamps.every(ts => ts === 0)).toBe(true);
    expect(moov.udtaPayloadBytes).toBe(0);
  });

  test('timelapse inspection detects nonzero media header timestamps', () => {
    const entry = getManifestEntry('arcadia-timelapse-clip');
    const buffer = Buffer.from(fs.readFileSync(path.resolve(REPO_ROOT, entry.servedPath)));
    const moovBox = readMp4TopLevelBoxes(buffer).find(box => box.type === 'moov');
    const trak = readIsoBmffBoxes(buffer, moovBox.payloadStart, moovBox.end).find(box => box.type === 'trak');
    const mdia = readIsoBmffBoxes(buffer, trak.payloadStart, trak.end).find(box => box.type === 'mdia');
    const mdhd = readIsoBmffBoxes(buffer, mdia.payloadStart, mdia.end).find(box => box.type === 'mdhd');
    expect(buffer[mdhd.payloadStart]).toBe(0);
    buffer.writeUInt32BE(12345, mdhd.payloadStart + 4);
    const moov = inspectMp4Moov(buffer, moovBox);
    expect(moov.timestamps).toContain(12345);
    expect(moov.timestamps.every(ts => ts === 0)).toBe(false);
  });

  test('timelapse inspection reads version 1 media header timestamps', () => {
    const box = (type, payload) => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(payload.length + 8);
      header.write(type, 4, 'ascii');
      return Buffer.concat([header, payload]);
    };
    const payload = Buffer.alloc(20);
    payload[0] = 1;
    payload.writeBigUInt64BE(123n, 4);
    payload.writeBigUInt64BE(456n, 12);
    const buffer = box('moov', box('trak', box('mdia', box('mdhd', payload))));
    const moov = inspectMp4Moov(buffer, readIsoBmffBoxes(buffer)[0]);
    expect(moov.timestamps).toEqual([123, 456]);
    expect(moov.timestamps.every(ts => ts === 0)).toBe(false);
  });

  test('docs/assets/product WebPs have zero EXIF/XMP/ICC chunks and match docs/assets/product/README.md SHA-256 table', () => {
    const productDir = path.resolve(REPO_ROOT, 'docs/assets/product');
    const readme = fs.readFileSync(path.join(productDir, 'README.md'), 'utf8');
    for (const file of ['overview.webp', 'trends.webp', 'reports.webp', 'timelapse-preview.webp']) {
      const buffer = fs.readFileSync(path.join(productDir, file));
      expect(findWebpMetadataChunks(buffer)).toEqual([]);
      expect(readme).toContain(`\`${sha256Of(buffer)}\``);
    }
    const mp4 = fs.readFileSync(path.resolve(REPO_ROOT, 'public/demo/arcadia/media/arcadia-timelapse-clip.mp4'));
    expect(readme).toContain(`\`${sha256Of(mp4)}\``);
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

  test('getManifestEntry returns null for an unknown id', () => {
    expect(getManifestEntry('not-a-real-asset')).toBeNull();
  });
});

describe('Project Arcadia manifest alt copy matches real Cloud Forest media', () => {
  const byId = id => getManifestEntry(id);

  test('resident portrait alts describe two distinct reference angles', () => {
    expect(byId('godofredo-profile-left').alt.toLowerCase()).toContain('portrait');
    expect(byId('godofredo-profile-right').alt.toLowerCase()).toContain('side-profile');
  });

  test('camera-frame alts describe fixed terrarium camera frames while resident/upload alts describe handheld keeper photos', () => {
    for (const id of [
      'arcadia-overview-day', 'arcadia-overview-night', 'godofredo-pending-review',
      'godofredo-evening-sighting', 'godofredo-feeding', 'arcadia-misting-recovery',
      'arcadia-condensation', 'arcadia-foliage', 'arcadia-cleanup-crew'
    ]) {
      expect(byId(id).alt.toLowerCase()).toContain('fixed terrarium camera');
    }
    expect(byId('arcadia-upload-candidate').alt.toLowerCase()).toContain('keeper-uploaded');
    expect(byId('arcadia-misting-recovery').alt.toLowerCase()).toContain('misting');
    expect(byId('arcadia-condensation').alt.toLowerCase()).toMatch(/condensation|mist/);
    expect(byId('arcadia-foliage').alt.toLowerCase()).toContain('foliage');
    expect(byId('arcadia-timelapse-clip').alt.toLowerCase()).toContain('timelapse');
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
      'package.json', // real file, wrong directory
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

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const os = require('os');
const { createThumbnailWorker } = require('../lib/media-thumbnail-worker');
const { createMediaThumbnails } = require('../lib/services/media-thumbnails');
const { Readable } = require('stream');

const privatePython = path.resolve(__dirname, '../.local-ci-tmp/ex03-thumbnail-venv/bin/python');
const python = process.env.MEDIA_THUMBNAIL_TEST_PYTHON || (fs.existsSync(privatePython) ? privatePython : 'python3');
const worker = path.resolve(__dirname, '../scripts/media-thumbnail.py');

function fixture(code, input) {
  const result = spawnSync(python, ['-I', '-B', '-c', code], { input, maxBuffer: 55 * 1024 * 1024 });
  expect(result.status).toBe(0);
  return result.stdout;
}

function jpeg({ width = 80, height = 40, orientation = 1 } = {}) {
  return fixture(`
import io, sys
from PIL import Image
image = Image.new('RGB', (${width}, ${height}))
for y in range(image.height):
    for x in range(image.width):
        image.putpixel((x,y), ((240,20,20) if x < image.width//2 else (20,240,20)) if y < image.height//2 else ((20,20,240) if x < image.width//2 else (240,240,20)))
exif = Image.Exif()
exif[274] = ${orientation}
exif[270] = 'private-description'
image.save(sys.stdout.buffer, format='JPEG', quality=95, exif=exif, icc_profile=b'private-icc', comment=b'private-comment', xmp=b'private-xmp')
`);
}

function decode(input) {
  return JSON.parse(fixture(`
import io, json, sys
from PIL import Image
with Image.open(io.BytesIO(sys.stdin.buffer.read())) as image:
    image.load()
    print(json.dumps({'size': image.size, 'exif': len(image.getexif()), 'keys': list(image.info), 'format': image.format}))
`, input));
}

function run(input) {
  return spawnSync(python, ['-I', '-B', worker], { input, timeout: 11_000, maxBuffer: 3 * 1024 * 1024 });
}

describe('real bounded Pillow worker', () => {
  test('binds the startup-selected Python before sanitizing child PATH', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbnail-python-selection-'));
    const selected = path.join(root, 'python3');
    const marker = path.join(root, 'selected');
    const actual = fixture('import sys; print(sys.executable)').toString().trim();
    const quote = value => `'${value.replace(/'/g, "'\\''")}'`;
    fs.writeFileSync(selected, `#!/bin/sh\n/usr/bin/touch ${quote(marker)}\nexec ${quote(actual)} "$@"\n`, { mode: 0o700 });
    const spawn = jest.fn(require('child_process').spawn);
    try {
      const decodeWorker = createThumbnailWorker({ python: 'python3', startupPath: `${root}:/usr/bin:/bin`, workerPath: worker,
        spawn, limits: { outputBytes: 2 * 1024 * 1024, stderrBytes: 4096 } });
      const result = await decodeWorker(jpeg());
      expect(result.state).toBe('created');
      expect(spawn.mock.calls[0][0]).toBe(selected);
      expect(spawn.mock.calls[0][2].env).toEqual({ LANG: 'C', PATH: '/usr/bin:/bin' });
      expect(fs.existsSync(marker)).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  test('explicit selected interpreter decodes while inherited loader options stay out of the child', async () => {
    const actual = fixture('import sys; print(sys.executable)').toString().trim();
    const spawn = jest.fn(require('child_process').spawn);
    const saved = { PYTHONPATH: process.env.PYTHONPATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
    process.env.PYTHONPATH = '/untrusted/modules'; process.env.NODE_OPTIONS = '--require=/untrusted/module.js';
    try {
      const decodeWorker = createThumbnailWorker({ python: actual, workerPath: worker, spawn,
        limits: { outputBytes: 2 * 1024 * 1024, stderrBytes: 4096 } });
      const result = await decodeWorker(jpeg()); expect(result.state).toBe('created');
      expect(decode(result.bytes).format).toBe('JPEG');
      expect(spawn.mock.calls[0][0]).toBe(actual);
      expect(spawn.mock.calls[0][1]).toEqual(['-I', '-B', worker]);
      expect(spawn.mock.calls[0][2].env).toEqual({ LANG: 'C', PATH: '/usr/bin:/bin' });
    } finally {
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  test('isolated worker suppresses bytecode from a startup .pth import in a fresh venv', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbnail-bytecode-guard-'));
    fs.chmodSync(root, 0o700);
    try {
      const venv = path.join(root, 'venv');
      const created = spawnSync(python, ['-I', '-B', '-m', 'venv', '--without-pip', '--copies', venv], {
        encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024
      });
      expect(created.status).toBe(0);
      const venvPython = path.join(venv, 'bin', 'python');
      const site = spawnSync(venvPython, ['-I', '-B', '-c', 'import sysconfig; print(sysconfig.get_path("purelib"))'], {
        encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024
      });
      expect(site.status).toBe(0);
      const sitePackages = site.stdout.trim();
      expect(sitePackages.startsWith(`${venv}${path.sep}`)).toBe(true);

      const marker = path.join(sitePackages, 'startup-imported');
      fs.writeFileSync(path.join(sitePackages, 'thumbnail_startup_probe.py'),
        `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text('loaded', encoding='utf-8')\n`, { mode: 0o600 });
      fs.writeFileSync(path.join(sitePackages, 'thumbnail_startup_probe.pth'), 'import thumbnail_startup_probe\n', { mode: 0o600 });
      const probe = path.join(root, 'probe.py');
      fs.writeFileSync(probe, 'import json, sys\nprint(json.dumps({"isolated": sys.flags.isolated, "no_bytecode": sys.dont_write_bytecode}))\n', { mode: 0o600 });

      const decodeWorker = createThumbnailWorker({ python: venvPython, workerPath: probe,
        limits: { outputBytes: 1024, stderrBytes: 1024 } });
      const result = await decodeWorker(Buffer.alloc(0));
      expect(result.state).toBe('created');
      expect(JSON.parse(result.bytes.toString('utf8'))).toEqual({ isolated: 1, no_bytecode: true });
      expect(fs.readFileSync(marker, 'utf8')).toBe('loaded');
      expect(fs.existsSync(path.join(sitePackages, '__pycache__'))).toBe(false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  test('real composed thumbnail service uses an explicit interpreter and preserves original bytes', async () => {
    const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbnail-service-python-'));
    const actual = fixture('import sys; print(sys.executable)').toString().trim();
    const bytes = jpeg(), originalHash = createHash('sha256').update(bytes).digest('hex');
    try {
      const thumbnails = createMediaThumbnails({ fs, path, cacheRoot, python: actual });
      const result = await thumbnails.getThumbnail({ scopeKey: 'synthetic:scope', sourceKind: 'upload', variant: 'overview',
        source: { size: bytes.length, identity: { id: 'synthetic' }, stream: Readable.from([bytes]), close() {}, verify: () => true } });
      expect(result.state).toBe('created'); expect(decode(result.bytes).format).toBe('JPEG');
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(originalHash);
    } finally { fs.rmSync(cacheRoot, { recursive: true, force: true }); }
  });
  test('records actual runtime; shrinks to 512 and removes private metadata without touching source', () => {
    const runtime = fixture('import sys, PIL; print(sys.version.split()[0], PIL.__version__)').toString().trim();
    console.info(`Thumbnail worker tested: Python/Pillow ${runtime}`);
    const input = jpeg({ width: 1024, height: 600 });
    const before = createHash('sha256').update(input).digest('hex');
    const result = run(input);
    expect(result.status).toBe(0);
    expect(result.stderr.length).toBe(0);
    expect(result.stdout.length).toBeLessThanOrEqual(2 * 1024 * 1024);
    const info = decode(result.stdout);
    expect(info).toMatchObject({ size: [512, 300], exif: 0, format: 'JPEG' });
    for (const key of ['exif', 'icc_profile', 'comment', 'xmp']) expect(info.keys).not.toContain(key);
    expect(result.stdout.includes(Buffer.from('private-'))).toBe(false);
    expect(createHash('sha256').update(input).digest('hex')).toBe(before);
  });

  test.each([1, 2, 3, 4, 5, 6, 7, 8])('orientation %i is correctly transposed without upscaling', orientation => {
    const input = jpeg({ orientation });
    const result = run(input);
    expect(result.status).toBe(0);
    expect(decode(result.stdout).size).toEqual(orientation >= 5 ? [40, 80] : [80, 40]);
    // Compare pixel content against a separately encoded oriented reference, not just dimensions.
    const reference = fixture(`
import io, sys
from PIL import Image, ImageOps
with Image.open(io.BytesIO(sys.stdin.buffer.read())) as image:
    image = ImageOps.exif_transpose(image).convert('RGB')
    clean = Image.new('RGB', image.size)
    clean.paste(image)
    clean.save(sys.stdout.buffer, format='JPEG', quality=82)
`, input);
    expect(result.stdout).toEqual(reference);
  });

  test.each(['prefix', 'truncated', 'png', 'dimension', 'pixels', 'bomb', 'metadata'])('rejects %s with category-only stderr', kind => {
    let input = jpeg();
    if (kind === 'prefix') input = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 20, 1, 2]);
    if (kind === 'truncated') input = input.subarray(0, input.length - 20);
    if (kind === 'png') input = fixture("from PIL import Image; import sys; Image.new('RGB',(5,5)).save(sys.stdout.buffer,format='PNG')");
    if (['dimension', 'pixels', 'bomb'].includes(kind)) {
      const sof = input.indexOf(Buffer.from([0xff, 0xc0]));
      const dimensions = { dimension: [12001, 1], pixels: [8000, 6000], bomb: [10000, 10000] }[kind];
      input.writeUInt16BE(dimensions[1], sof + 5);
      input.writeUInt16BE(dimensions[0], sof + 7);
    }
    if (kind === 'metadata') input = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff]), Buffer.from('private-path')]);
    const result = run(input);
    expect(result.status).toBe(2);
    expect(result.stdout.length).toBe(0);
    expect(result.stderr.toString()).toBe('{"category":"rejected"}\n');
  });

  test('rejects empty and over-cap pipe input', () => {
    for (const input of [Buffer.alloc(0), Buffer.alloc(50 * 1024 * 1024 + 1)]) {
      expect(run(input).status).toBe(2);
    }
  });
});

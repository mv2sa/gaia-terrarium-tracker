'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { once } = require('events');
const { createArchiveService } = require('../lib/services/archive');

describe('original-file historical archive service', () => {
  let notesDir, root, deps, service;
  const terrarium = 'arbitrary-enclosure_42';
  const observation = '2026-01-02-observations.jsonl';
  const args = () => ({ terrarium });
  const write = (directory, filename, bytes = Buffer.from('{}')) => {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
    fs.writeFileSync(path.join(root, directory, filename), bytes);
  };
  const list = options => service.listArchive({ ...args(), ...options });
  const download = id => service.openDownload({ ...args(), id });
  const bytesOf = async stream => {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const fault = code => Object.assign(new Error('/private/source/path'), { code });
  const inject = overrides => {
    deps.fs = { ...fs, ...overrides };
    service = createArchiveService(deps);
  };
  beforeEach(() => {
    notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-test-'));
    root = path.join(notesDir, terrarium);
    fs.mkdirSync(root);
    deps = { fs, path, notesDir, loadRegistry: jest.fn(() => ({ terrariums: [{ id: terrarium, has_camera: false }] })) };
    service = createArchiveService(deps);
  });
  afterEach(() => fs.rmSync(notesDir, { recursive: true, force: true }));

  test('downloads original mixed candidate/manual/malformed/blank/CRLF/invalid UTF8 bytes without a final newline', async () => {
    const bytes = Buffer.concat([
      Buffer.from('{"resident_sighted":true,"sighting_tier":"candidate","resident_id":"former"}\r\n\r\n  \n' +
        '{"type":"caretaker_note","note":"synthetic"}\n{"resident_confirmed":true}\nmalformed\r\n'),
      Buffer.from([0xff, 0xfe, 0x61])
    ]);
    write('observations', observation, bytes);
    const before = fs.statSync(path.join(root, 'observations', observation));
    const page = list({ tPaths: { terrariumId: terrarium, observationsDir: '/ignored', resident: null } });
    expect(page.status).toBe(200);
    expect(page.body.items).toEqual([{ id: expect.stringMatching(/^[a-f0-9]{64}$/), kind: 'observation', filename: observation, size_bytes: bytes.length }]);
    const result = download(page.body.items[0].id);
    expect(await bytesOf(result.stream)).toEqual(bytes);
    expect(fs.readFileSync(path.join(root, 'observations', observation))).toEqual(bytes);
    expect(fs.statSync(path.join(root, 'observations', observation)).mtimeMs).toBe(before.mtimeMs);
    expect(deps.loadRegistry).toHaveBeenCalledWith({ strict: true });
  });

  test('allowlists every cadence and seasonal diagnostic, excludes all unrelated stores and nested files', async () => {
    // Cadence names match HEAD Node/Python producers; the suffix-free daily name
    // is retained by tests/services-backup-demo-diag.test.js's historical fixture.
    const reports = ['2026-01-02', '2026-01-02-daily', '2026-01-02-weekly', '2026-01-monthly', '2026-Q1-quarterly', '2026-yearly'].map(s => `${s}-report.json`);
    for (const filename of reports) write('observations', filename, Buffer.from('not parsed\r\n'));
    const diagnostic = '2026-01-02T03-04-05-678Z.json';
    write('diagnostics', diagnostic, Buffer.from([0xff]));
    for (const filename of ['config.json', 'secret-report.json', '2026-Q5-quarterly-report.json', '.env', 'provider.json', 'image.jpg',
      'local-auth.json', 'credentials.json', 'dry-run-report.json', 'report.json', '2026-01-02-provider-report.json']) write('observations', filename);
    write('diagnostics', 'auth.json');
    write('observations/nested', observation);
    write('photos', observation);
    write('oracle', observation);
    const page = list();
    expect(page.body.items.map(item => item.filename).sort()).toEqual([...reports, diagnostic].sort());
    for (const item of page.body.items) {
      expect(await bytesOf(download(item.id).stream)).toEqual(fs.readFileSync(path.join(root, item.kind === 'report' ? 'observations' : 'diagnostics', item.filename)));
    }
  });

  test('empty directories, missing optional directories and zero-byte originals remain distinguishable', async () => {
    expect(list()).toEqual({ status: 200, body: { items: [], next_cursor: null } });
    fs.mkdirSync(path.join(root, 'observations'));
    expect(list().body.items).toEqual([]);
    write('observations', observation, Buffer.alloc(0));
    const item = list().body.items[0];
    expect(item.size_bytes).toBe(0);
    expect(await bytesOf(download(item.id).stream)).toEqual(Buffer.alloc(0));
  });

  test('bounded deterministic pagination has no duplicate/omitted items and rejects foreign/stale cursors', () => {
    for (let i = 0; i < 105; i++) write('observations', `${2000 + i}-yearly-report.json`);
    expect(list().body.items).toHaveLength(50);
    expect(list({ limit: '100' }).body.items).toHaveLength(100);
    const ids = [];
    let cursor;
    do {
      const page = list({ limit: '1', cursor });
      ids.push(...page.body.items.map(item => item.id));
      cursor = page.body.next_cursor;
    } while (cursor);
    expect(ids).toHaveLength(105);
    expect(new Set(ids).size).toBe(105);
    expect(ids).toEqual([...ids].sort());
    expect(list({ cursor: 'f'.repeat(64) }).body.code).toBe('ARCHIVE_INVALID_CURSOR');
    expect(list({ cursor: ids[ids.length - 1] }).body).toEqual({ items: [], next_cursor: null });
  });

  test.each([undefined, '', '../escape', '/absolute', 'a/b', 'a\\b', '.', '..', 'a\0b', ['a'], {}])('requires a safe explicit terrarium: %p', terrarium => {
    expect(list({ terrarium }).status).toBe(400);
    expect(deps.loadRegistry).not.toHaveBeenCalled();
  });
  test('rejects unknown and removed registry ids and mismatched scope, never follows fallback paths', () => {
    expect(list({ terrarium: 'unknown' }).body.code).toBe('ARCHIVE_TERRARIUM_NOT_FOUND');
    expect(list({ tPaths: { terrariumId: 'another' } }).body.code).toBe('ARCHIVE_SCOPE_MISMATCH');
    write('observations', observation);
    const id = list().body.items[0].id;
    deps.loadRegistry.mockReturnValue({ terrariums: [] });
    expect(download(id).status).toBe(404);
  });
  test.each([
    { terrarium: 'demo-custom', tPaths: { demo: true, terrariumId: 'demo-custom' } },
    { tPaths: { demo: true } },
    { terrarium: 'demo-fern', tPaths: { demo: true, terrariumId: 'demo-fern' } }
  ])('demo never reads real filesystem or registry: %p', options => {
    inject({ openSync: jest.fn(() => { throw new Error('must not access'); }) });
    expect(list(options).status).toBe(403);
    expect(service.openDownload({ ...args(), id: 'a'.repeat(64), ...options }).status).toBe(403);
    expect(deps.fs.openSync).not.toHaveBeenCalled();
    expect(deps.loadRegistry).not.toHaveBeenCalled();
  });
  test.each([undefined, false])('registered real demo-prefixed enclosure is allowed with demo=%p', async demo => {
    const realId = 'demo-fern';
    root = path.join(notesDir, realId);
    write('observations', observation, Buffer.from('real original'));
    deps.loadRegistry.mockReturnValue({ terrariums: [{ id: realId, has_camera: false }] });
    const scope = { terrarium: realId, tPaths: { terrariumId: realId, demo } };
    const page = service.listArchive(scope);
    expect(page.status).toBe(200);
    expect(await bytesOf(service.openDownload({ ...scope, id: page.body.items[0].id }).stream)).toEqual(Buffer.from('real original'));
  });
  test('unregistered demo-prefixed id fails registry lookup without archive filesystem access', () => {
    inject({ openSync: jest.fn(() => { throw new Error('must not access'); }) });
    expect(list({ terrarium: 'demo-unknown' }).body.code).toBe('ARCHIVE_TERRARIUM_NOT_FOUND');
    expect(service.openDownload({ terrarium: 'demo-unknown', id: 'a'.repeat(64) }).status).toBe(404);
    expect(deps.fs.openSync).not.toHaveBeenCalled();
  });
  test.each(['', '0', '101', '-1', '1.0', '1e1', '01', '2x', ['1'], {}, 1, null])('rejects malformed limit %p', limit => {
    expect(list({ limit }).body.code).toBe('ARCHIVE_INVALID_LIMIT');
  });
  test.each(['', '../x', '/secret', 'A'.repeat(64), 'a'.repeat(63), ['a'.repeat(64)], {}, null])('rejects malformed cursor and id %p', token => {
    expect(list({ cursor: token }).body.code).toBe('ARCHIVE_INVALID_CURSOR');
    expect(download(token).body.code).toBe('ARCHIVE_INVALID_ID');
  });
  test('missing, cross-enclosure and disappeared files return a generic 404', () => {
    expect(download(undefined).body.code).toBe('ARCHIVE_INVALID_ID');
    expect(download('a'.repeat(64)).status).toBe(404);
    write('observations', observation);
    const id = list().body.items[0].id;
    const other = 'other-enclosure';
    fs.mkdirSync(path.join(notesDir, other, 'observations'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, other, 'observations', observation), '{}');
    deps.loadRegistry.mockReturnValue({ terrariums: [{ id: terrarium }, { id: other }] });
    expect(service.openDownload({ terrarium: other, id }).status).toBe(404);
    fs.unlinkSync(path.join(root, 'observations', observation));
    expect(download(id).status).toBe(404);
    write('observations', observation);
    inject({ openSync: (file, flags) => {
      if (file.endsWith(observation)) throw fault('ENOENT');
      return fs.openSync(file, flags);
    } });
    expect(download(id).body.code).toBe('ARCHIVE_NOT_FOUND');
  });

  test.each(['EACCES', 'EPERM', 'EIO', 'ENOTDIR'])('unreadable archive is not empty: %s', code => {
    write('observations', observation);
    inject({ opendirSync: () => { throw fault(code); } });
    expect(list()).toEqual({ status: 503, body: { error: 'Historical archive unavailable.', code: 'ARCHIVE_UNAVAILABLE' } });
  });
  test('registry failures and unexpected throws are generic, not empty', () => {
    deps.loadRegistry.mockImplementation(() => { throw new Error('/private/registry'); });
    expect(list().body.code).toBe('ARCHIVE_UNAVAILABLE');
    deps.loadRegistry.mockImplementation(() => { throw fault('EACCES'); });
    expect(list().status).toBe(503);
  });
  test('source symlink files/directories are excluded and symlink ancestors fail closed', () => {
    write('observations', 'private.json');
    fs.symlinkSync('private.json', path.join(root, 'observations', observation));
    fs.mkdirSync(path.join(root, 'observations', '2026-yearly-report.json'));
    expect(list().body.items).toEqual([]);
    fs.symlinkSync('observations', path.join(root, 'diagnostics'));
    expect(list().status).toBe(503);
    fs.unlinkSync(path.join(root, 'diagnostics'));
    const moved = `${root}-moved`;
    fs.renameSync(root, moved);
    fs.symlinkSync(moved, root);
    expect(list().status).toBe(503);
    const alias = path.join(notesDir, 'alias');
    fs.symlinkSync(notesDir, alias);
    service = createArchiveService({ ...deps, notesDir: alias });
    expect(list().status).toBe(503);
  });
  test('NOFOLLOW rejects file swaps and fstat rejects non-regular descriptors; all fds close', () => {
    write('observations', observation);
    const id = list().body.items[0].id;
    const closeSync = jest.fn(fs.closeSync);
    inject({ closeSync, fstatSync: () => ({ isFile: () => false }) });
    expect(download(id).status).toBe(503);
    expect(closeSync).toHaveBeenCalled();
    inject({ openSync: (file, flags) => {
      if (file.endsWith(observation)) {
        expect(flags & fs.constants.O_NOFOLLOW).toBeTruthy();
        expect(flags & fs.constants.O_NONBLOCK).toBeTruthy();
        fs.unlinkSync(path.join(root, 'observations', observation));
        fs.symlinkSync('/etc/passwd', path.join(root, 'observations', observation));
      }
      return fs.openSync(file, flags);
    } });
    expect(download(id).status).toBe(503);
  });
  test('verified descriptor survives replacement of the pathname without a second lookup', async () => {
    write('observations', observation, Buffer.from('original'));
    const id = list().body.items[0].id;
    inject({ createReadStream: (file, options) => {
      expect(file).toBeNull();
      expect(options.autoClose).toBe(true);
      fs.renameSync(path.join(root, 'observations', observation), path.join(root, 'observations', 'moved'));
      write('observations', observation, Buffer.from('replacement'));
      return fs.createReadStream(file, options);
    } });
    expect(await bytesOf(download(id).stream)).toEqual(Buffer.from('original'));
  });
  test('file permission and descriptor-stat errors fail closed and do not leak handles', () => {
    write('observations', observation);
    const id = list().body.items[0].id;
    inject({ openSync: (file, flags) => {
      if (file.endsWith(observation)) throw fault('EACCES');
      return fs.openSync(file, flags);
    } });
    expect(list().status).toBe(503);
    expect(download(id).status).toBe(503);
    const closeSync = jest.fn(fs.closeSync);
    inject({ closeSync, fstatSync: () => { throw fault('EIO'); } });
    expect(download(id).status).toBe(503);
    for (const [fd] of closeSync.mock.calls) expect(() => fs.fstatSync(fd)).toThrow();
  });
  test.each([0, 3])('truncation after fstat to %s bytes must not complete successfully', async remaining => {
    write('observations', observation, Buffer.from('original bytes'));
    const id = list().body.items[0].id;
    inject({ createReadStream: (file, options) => {
      fs.truncateSync(path.join(root, 'observations', observation), remaining);
      return fs.createReadStream(file, options);
    } });
    const result = download(id);
    expect(result.item.size_bytes).toBe(14);
    await expect(bytesOf(result.stream)).rejects.toMatchObject({ code: 'ARCHIVE_SHORT_READ' });
  });
  test('later appends are excluded from the initial range and preserved in the source', async () => {
    const initial = Buffer.from('initial bytes');
    const appended = Buffer.from('later bytes');
    write('observations', observation, initial);
    const id = list().body.items[0].id;
    let source;
    inject({ createReadStream: (file, options) => {
      expect(options).toMatchObject({ start: 0, end: initial.length - 1, autoClose: true });
      fs.appendFileSync(path.join(root, 'observations', observation), appended);
      source = fs.createReadStream(file, { ...options, highWaterMark: 3 });
      return source;
    } });
    const result = download(id);
    const bytes = await bytesOf(result.stream);
    expect(bytes).toEqual(initial);
    expect(bytes.length).toBe(result.item.size_bytes);
    expect(source.bytesRead).toBe(initial.length);
    expect(source.closed).toBe(true);
    expect(fs.readFileSync(path.join(root, 'observations', observation))).toEqual(Buffer.concat([initial, appended]));
  });
  test('initial zero-byte files never open a stream, even if subsequently appended', async () => {
    write('observations', observation, Buffer.alloc(0));
    const id = list().body.items[0].id;
    const createReadStream = jest.fn();
    inject({ createReadStream, fstatSync: fd => {
      const stat = fs.fstatSync(fd);
      fs.appendFileSync(path.join(root, 'observations', observation), 'later');
      return stat;
    } });
    const result = download(id);
    expect(result.item.size_bytes).toBe(0);
    expect(await bytesOf(result.stream)).toEqual(Buffer.alloc(0));
    expect(createReadStream).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(root, 'observations', observation), 'utf8')).toBe('later');
  });
  test('zero-byte descriptor cleanup failure is not reported as a successful empty download', () => {
    write('observations', observation, Buffer.alloc(0));
    const id = list().body.items[0].id;
    inject({ closeSync: fd => {
      const regular = fs.fstatSync(fd).isFile();
      fs.closeSync(fd);
      if (regular) throw fault('EIO');
    } });
    expect(download(id).status).toBe(503);
  });
  test('descriptor-close failure rejects without leaking the handle', async () => {
    write('observations', observation, Buffer.from('original'));
    const id = list().body.items[0].id;
    let source;
    inject({ createReadStream: (file, options) => {
      source = fs.createReadStream(file, { ...options, fs: {
        read: fs.read,
        close: (fd, callback) => fs.close(fd, () => callback(fault('EIO')))
      } });
      return source;
    } });
    const result = download(id);
    const fd = source.fd;
    await expect(bytesOf(result.stream)).rejects.toMatchObject({ code: 'EIO' });
    expect(() => fs.fstatSync(fd)).toThrow();
  });
  test('read errors propagate and late cleanup errors after early cancellation are handled', async () => {
    write('observations', observation, Buffer.from('original'));
    const id = list().body.items[0].id;
    let source;
    inject({ createReadStream: (file, options) => {
      source = fs.createReadStream(file, { ...options, fs: {
        read: (fd, buffer, offset, length, position, callback) => callback(fault('EIO')),
        close: fs.close
      } });
      return source;
    } });
    await expect(bytesOf(download(id).stream)).rejects.toMatchObject({ code: 'EIO' });
    expect(source.closed).toBe(true);

    inject({ createReadStream: (file, options) => {
      source = fs.createReadStream(file, { ...options, fs: {
        read: fs.read,
        close: (fd, callback) => fs.close(fd, () => callback(fault('EIO')))
      } });
      return source;
    } });
    const result = download(id);
    const fd = source.fd;
    const closed = new Promise(resolve => source.once('close', resolve));
    result.stream.destroy();
    await closed;
    expect(() => fs.fstatSync(fd)).toThrow();
  });
  test('interrupted original-file stream closes its owned descriptor', async () => {
    write('observations', observation);
    let source;
    inject({ createReadStream: (file, options) => { source = fs.createReadStream(file, options); return source; } });
    const result = download(list().body.items[0].id);
    const fd = source.fd;
    const closed = once(source, 'close');
    result.stream.destroy();
    await closed;
    expect(() => fs.fstatSync(fd)).toThrow();
  });
  test('descriptor-relative traversal cannot be redirected by a swapped parent', async () => {
    write('observations', observation, Buffer.from('original'));
    const id = list().body.items[0].id;
    inject({ opendirSync: directory => {
      const dir = fs.opendirSync(directory);
      fs.renameSync(path.join(root, 'observations'), path.join(root, 'old-observations'));
      fs.symlinkSync('/etc', path.join(root, 'observations'));
      return dir;
    } });
    expect(await bytesOf(download(id).stream)).toEqual(Buffer.from('original'));
  });
  test('setup failure closes the verified file fd; scan failure destroys an already-open download', async () => {
    write('observations', observation);
    const id = list().body.items[0].id;
    const closeSync = jest.fn(fs.closeSync);
    inject({ closeSync, createReadStream: () => { throw fault('EIO'); } });
    expect(download(id).status).toBe(503);
    for (const [fd] of closeSync.mock.calls) expect(() => fs.fstatSync(fd)).toThrow();
    let stream;
    inject({
      createReadStream: (file, options) => { stream = fs.createReadStream(file, options); return stream; },
      openSync: (file, flags) => {
        if (file.endsWith('/diagnostics')) throw fault('EACCES');
        return fs.openSync(file, flags);
      }
    });
    expect(download(id).status).toBe(503);
    await once(stream, 'close');
    expect(stream.destroyed).toBe(true);
    expect(stream.closed).toBe(true);
  });
});

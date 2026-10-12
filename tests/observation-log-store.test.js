'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  REMOVE,
  splitJsonlBuffer,
  joinJsonlBody,
  parseLineEntry,
  createObservationLogStore
} = require('../lib/observation-log-store');

const FILE = '2026-07-19-observations.jsonl';
let root;
let obsDir;
let obsFile;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-store-'));
  obsDir = path.join(root, 'observations');
  fs.mkdirSync(obsDir, { recursive: true });
  obsFile = path.join(obsDir, FILE);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

// Passthrough lock so store tests exercise the IO/byte logic directly; a dedicated test asserts the
// real lock is actually consulted.
function store(extra = {}) {
  return createObservationLogStore({ withObservationLock: (_d, _f, fn) => fn(), ...extra });
}

describe('byte-level JSONL split/join helpers', () => {
  test.each([
    Buffer.alloc(0),
    Buffer.from('{"a":1}\n'),
    Buffer.from('{"a":1}'),
    Buffer.from('{"a":1}\n\n{"b":2}\n'),
    Buffer.from('{"a":1}\n'),
    Buffer.concat([Buffer.from('{"a":1}\n'), Buffer.from([0xff, 0xfe]), Buffer.from('\n{"b":2}\n')])
  ])('round-trips %# byte-for-byte', raw => {
    const { body, hadTrailingNewline } = splitJsonlBuffer(raw);
    expect(joinJsonlBody(body, hadTrailingNewline).equals(raw)).toBe(true);
  });

  test('parseLineEntry decodes only valid non-blank JSON lines', () => {
    expect(parseLineEntry(Buffer.from('{"a":1}'))).toEqual({ a: 1 });
    expect(parseLineEntry(Buffer.from('   '))).toBeNull();
    expect(parseLineEntry(Buffer.from('{bad'))).toBeNull();
    expect(parseLineEntry(Buffer.from([0xff]))).toBeNull();
  });
});

describe('appendObservationEntry', () => {
  test('creates the file, then appends further lines', async () => {
    const s = store();
    await s.appendObservationEntry(obsDir, FILE, { image: 'a.jpg', n: 1 });
    await s.appendObservationEntry(obsDir, FILE, { image: 'b.jpg', n: 2 });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"a.jpg","n":1}\n{"image":"b.jpg","n":2}\n');
  });

  test('repairs a missing final newline before appending', async () => {
    fs.writeFileSync(obsFile, '{"image":"tail"}'); // no trailing newline
    await store().appendObservationEntry(obsDir, FILE, { image: 'next' });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"tail"}\n{"image":"next"}\n');
  });

  test('goes through the observation lock with the canonical file name', async () => {
    const withObservationLock = jest.fn((_d, _f, fn) => fn());
    await createObservationLogStore({ withObservationLock }).appendObservationEntry(obsDir, FILE, { x: 1 });
    expect(withObservationLock).toHaveBeenCalledWith(obsDir, FILE, expect.any(Function), expect.any(Object));
  });

  test('fsyncs the file and parent directory when creating it', async () => {
    const fsyncSync = jest.spyOn(fs, 'fsyncSync');
    await store().appendObservationEntry(obsDir, FILE, { x: 1 });
    expect(fsyncSync).toHaveBeenCalledTimes(2); // file + parent dir (created)
    fsyncSync.mockRestore();
  });

  test('treats an empty existing file as newline-terminated but fails closed on an unreadable tail', async () => {
    fs.writeFileSync(obsFile, ''); // empty but existing
    await store().appendObservationEntry(obsDir, FILE, { x: 1 });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"x":1}\n');

    // A non-ENOENT stat failure must NOT be silently treated as newline-terminated: guessing the
    // tail state could concatenate a new entry onto a partial line and corrupt welfare data, so the
    // append must fail closed and leave the file untouched.
    fs.writeFileSync(obsFile, '{"x":1}\n');
    const statless = store({ fs: { ...fs, statSync: () => { throw Object.assign(new Error('io'), { code: 'EIO' }); } } });
    await expect(statless.appendObservationEntry(obsDir, FILE, { y: 2 })).rejects.toMatchObject({ code: 'EIO' });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"x":1}\n');
  });

  test('the factory is usable with no deps (defaults to real fs + observation lock)', () => {
    const s = createObservationLogStore();
    expect(typeof s.appendObservationEntry).toBe('function');
    expect(s.REMOVE).toBe(REMOVE);
  });
});

describe('conditionalAppendObservationEntry', () => {
  test('appends only when decide asks, exposing current entries for a race-free dedup', async () => {
    const s = store();
    fs.writeFileSync(obsFile, '{"image":"a.jpg"}\n');
    const decide = jest.fn(entries => (entries.some(e => e.image === 'a.jpg') ? { result: { appended: 0, skipped: true } } : { append: { image: 'a.jpg' } }));
    const first = await s.conditionalAppendObservationEntry(obsDir, FILE, decide);
    expect(first).toEqual({ appended: 0, skipped: true });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"a.jpg"}\n');

    const added = await s.conditionalAppendObservationEntry(obsDir, FILE, () => ({ append: { image: 'c.jpg' } }));
    expect(added).toEqual({ appended: 1 });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"a.jpg"}\n{"image":"c.jpg"}\n');
  });

  test('supports appending several entries and default skip result', async () => {
    const s = store();
    await s.conditionalAppendObservationEntry(obsDir, FILE, () => ({ append: [{ a: 1 }, { b: 2 }] }));
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"a":1}\n{"b":2}\n');
    const skip = await s.conditionalAppendObservationEntry(obsDir, FILE, () => null);
    expect(skip).toEqual({ appended: 0, skipped: true });
  });

  test('returns the caller-supplied result even when it appended', async () => {
    const out = await store().conditionalAppendObservationEntry(obsDir, FILE, () => ({ append: { a: 1 }, result: { created: true } }));
    expect(out).toEqual({ created: true });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"a":1}\n');
  });
});

describe('rewriteObservationEntries', () => {
  test('replaces one entry while preserving every other line byte-for-byte (incl. malformed/blank)', async () => {
    const raw = Buffer.concat([
      Buffer.from('{"image":"keep.jpg","v":1}\n'),
      Buffer.from('\n'),
      Buffer.from([0x7b, 0xff, 0x0a]), // malformed line + newline
      Buffer.from('{"image":"edit.jpg","v":2}\n')
    ]);
    fs.writeFileSync(obsFile, raw);
    const res = await store().rewriteObservationEntries(obsDir, FILE, {
      map: entry => (entry.image === 'edit.jpg' ? { ...entry, v: 99 } : null)
    });
    expect(res).toEqual({ changed: true, deleted: false });
    const after = fs.readFileSync(obsFile);
    // The keep line, the blank line, and the malformed bytes are unchanged; only edit.jpg changed.
    expect(after.subarray(0, raw.length - '{"image":"edit.jpg","v":2}\n'.length)
      .equals(raw.subarray(0, raw.length - '{"image":"edit.jpg","v":2}\n'.length))).toBe(true);
    expect(after.toString('utf8')).toContain('{"image":"edit.jpg","v":99}');
  });

  test('a no-op transform leaves the file byte-for-byte unchanged and writes no temp', async () => {
    const raw = Buffer.from('{"image":"a.jpg"}\n{"image":"b.jpg"}\n');
    fs.writeFileSync(obsFile, raw);
    const renameSync = jest.spyOn(fs, 'renameSync');
    const res = await store().rewriteObservationEntries(obsDir, FILE, { map: () => null });
    expect(res).toEqual({ changed: false, deleted: false });
    expect(fs.readFileSync(obsFile).equals(raw)).toBe(true);
    expect(renameSync).not.toHaveBeenCalled();
    expect(fs.readdirSync(obsDir).filter(f => f.endsWith('.tmp'))).toEqual([]);
    renameSync.mockRestore();
  });

  test('REMOVE drops matching lines and deleteWhenEmpty unlinks a fully-emptied log', async () => {
    fs.writeFileSync(obsFile, '{"image":"gone.jpg"}\n');
    const res = await store().rewriteObservationEntries(obsDir, FILE, { map: () => REMOVE, deleteWhenEmpty: true });
    expect(res).toEqual({ changed: true, deleted: true });
    expect(fs.existsSync(obsFile)).toBe(false);
  });

  test('REMOVE keeps surviving lines when others remain', async () => {
    fs.writeFileSync(obsFile, '{"image":"a.jpg"}\n{"image":"b.jpg"}\n');
    await store().rewriteObservationEntries(obsDir, FILE, { map: e => (e.image === 'a.jpg' ? REMOVE : null), deleteWhenEmpty: true });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"b.jpg"}\n');
  });

  test('appends new entries after existing lines, forcing a trailing newline', async () => {
    fs.writeFileSync(obsFile, '{"image":"a.jpg"}'); // no trailing newline
    await store().rewriteObservationEntries(obsDir, FILE, { appendEntries: [{ type: 'caretaker_note', note: 'hi' }] });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"a.jpg"}\n{"type":"caretaker_note","note":"hi"}\n');
  });

  test('operates on a missing file as empty input', async () => {
    const res = await store().rewriteObservationEntries(obsDir, FILE, { map: () => REMOVE });
    expect(res).toEqual({ changed: false, deleted: false });
    expect(fs.existsSync(obsFile)).toBe(false);
  });

  test('an omitted spec is a no-op', async () => {
    fs.writeFileSync(obsFile, '{"a":1}\n');
    const res = await store().rewriteObservationEntries(obsDir, FILE);
    expect(res).toEqual({ changed: false, deleted: false });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"a":1}\n');
  });

  test('cleans up the temp file when the durable write fails', async () => {
    fs.writeFileSync(obsFile, '{"image":"a.jpg"}\n');
    const writeSync = jest.spyOn(fs, 'writeSync').mockImplementation(() => { throw new Error('disk full'); });
    await expect(store().rewriteObservationEntries(obsDir, FILE, { map: e => ({ ...e, v: 1 }) }))
      .rejects.toThrow('disk full');
    writeSync.mockRestore();
    expect(fs.readdirSync(obsDir).filter(f => f.endsWith('.tmp'))).toEqual([]);
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"a.jpg"}\n'); // original intact
  });
});

describe('open-failure and existence defensive branches', () => {
  test('directory fsync open failure with a benign code is swallowed', async () => {
    const openSync = (p, flags, mode) => {
      if (flags === 'r' && p === obsDir) throw Object.assign(new Error('x'), { code: 'EACCES' });
      return fs.openSync(p, flags, mode);
    };
    await expect(store({ fs: { ...fs, openSync } }).appendObservationEntry(obsDir, FILE, { x: 1 })).resolves.toBeDefined();
  });

  test('tail-check open failure propagates', async () => {
    fs.writeFileSync(obsFile, '{"a":1}\n');
    const openSync = (p, flags, mode) => {
      if (flags === 'r' && p === obsFile) throw Object.assign(new Error('x'), { code: 'EIO' });
      return fs.openSync(p, flags, mode);
    };
    await expect(store({ fs: { ...fs, openSync } }).appendObservationEntry(obsDir, FILE, { y: 2 }))
      .rejects.toMatchObject({ code: 'EIO' });
  });

  test('durable-replace temp open failure cleans up and propagates', async () => {
    fs.writeFileSync(obsFile, '{"image":"a.jpg"}\n');
    const openSync = (p, flags, mode) => {
      if (String(flags) === 'wx') throw Object.assign(new Error('x'), { code: 'EACCES' });
      return fs.openSync(p, flags, mode);
    };
    await expect(store({ fs: { ...fs, openSync } }).rewriteObservationEntries(obsDir, FILE, { map: e => ({ ...e, v: 1 }) }))
      .rejects.toMatchObject({ code: 'EACCES' });
    expect(fs.readdirSync(obsDir).filter(f => f.endsWith('.tmp'))).toEqual([]);
  });

  test('deleteWhenEmpty tolerates the file already vanishing before unlink', async () => {
    fs.writeFileSync(obsFile, '{"image":"gone.jpg"}\n');
    let obsChecks = 0;
    const existsSync = p => {
      if (p === obsFile) { obsChecks += 1; return obsChecks === 1; }
      return fs.existsSync(p);
    };
    const res = await store({ fs: { ...fs, existsSync } }).rewriteObservationEntries(obsDir, FILE, { map: () => REMOVE, deleteWhenEmpty: true });
    expect(res).toEqual({ changed: true, deleted: true });
  });
});

describe('replaceObservationFile', () => {
  test('replaces the whole file under the lock, accepting a Buffer or string', async () => {
    fs.writeFileSync(obsFile, '{"old":1}\n');
    const res = await store().replaceObservationFile(obsDir, FILE, Buffer.from('{"new":1}\n'));
    expect(res).toEqual({ replaced: true, conflict: false });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"new":1}\n');
    await store().replaceObservationFile(obsDir, FILE, '{"str":1}\n');
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"str":1}\n');
  });

  test('revalidate sees current bytes (or null when missing) and can veto the replace', async () => {
    let seen;
    const vetoed = await store().replaceObservationFile(obsDir, FILE, Buffer.from('x'), {
      revalidate: current => { seen = current; return false; }
    });
    expect(vetoed).toEqual({ replaced: false, conflict: true });
    expect(seen).toBeNull(); // missing target
    expect(fs.existsSync(obsFile)).toBe(false);

    fs.writeFileSync(obsFile, '{"keep":1}\n');
    const conflict = await store().replaceObservationFile(obsDir, FILE, Buffer.from('{"new":1}\n'), {
      revalidate: current => current.toString() === 'WRONG'
    });
    expect(conflict).toEqual({ replaced: false, conflict: true });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"keep":1}\n'); // untouched on conflict

    const ok = await store().replaceObservationFile(obsDir, FILE, Buffer.from('{"new":1}\n'), {
      revalidate: current => current.toString() === '{"keep":1}\n'
    });
    expect(ok).toEqual({ replaced: true, conflict: false });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"new":1}\n');
  });
});

describe('durability helpers', () => {
  test('directory fsync swallows unsupported-fsync errors but rethrows real IO errors', async () => {
    const einval = Object.assign(new Error('einval'), { code: 'EINVAL' });
    const eio = Object.assign(new Error('eio'), { code: 'EIO' });
    const realOpen = fs.openSync;
    const fakeFs = {
      ...fs,
      openSync: (p, flags, mode) => (String(flags) === 'r' && p === obsDir ? 3 : realOpen(p, flags, mode))
    };
    // EINVAL on directory fsync is swallowed → append still resolves.
    const swallow = createObservationLogStore({ withObservationLock: (_d, _f, fn) => fn(), fs: { ...fakeFs, fsyncSync: fd => { if (fd === 3) throw einval; }, closeSync: () => {} } });
    await expect(swallow.appendObservationEntry(obsDir, FILE, { x: 1 })).resolves.toBeDefined();
    // A non-benign directory fsync error propagates.
    fs.rmSync(obsFile, { force: true });
    const propagate = createObservationLogStore({ withObservationLock: (_d, _f, fn) => fn(), fs: { ...fakeFs, fsyncSync: fd => { if (fd === 3) throw eio; }, closeSync: () => {} } });
    await expect(propagate.appendObservationEntry(obsDir, FILE, { x: 1 })).rejects.toMatchObject({ code: 'EIO' });
  });

  test('treats an ENOENT tail-stat on an existing file as newline-terminated (append adds no separator)', async () => {
    fs.writeFileSync(obsFile, '{"x":1}'); // no trailing newline
    // existsSync sees the file, but statSync races to ENOENT: fail-open only for genuine absence.
    const enoentStat = { ...fs, statSync: p => { if (String(p) === obsFile) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return fs.statSync(p); } };
    const s = createObservationLogStore({ withObservationLock: (_d, _f, fn) => fn(), fs: enoentStat });
    await s.appendObservationEntry(obsDir, FILE, { y: 2 });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"x":1}{"y":2}\n');
  });

  test('a short write fails closed instead of reporting a partial line as success', async () => {
    fs.writeFileSync(obsFile, '{"x":1}\n');
    const realWrite = fs.writeSync;
    // Report one fewer byte than requested so writeAll must detect the truncation.
    const shortFs = { ...fs, writeSync: (fd, buf, off, len, pos) => realWrite(fd, buf, off, Math.max(0, len - 1), pos) };
    const s = createObservationLogStore({ withObservationLock: (_d, _f, fn) => fn(), fs: shortFs });
    await expect(s.appendObservationEntry(obsDir, FILE, { y: 2 })).rejects.toMatchObject({ code: 'OBSERVATION_SHORT_WRITE' });
  });
});

describe('upsertObservationEntry', () => {
  test('replaces the first matching row under one lock hold, preserving every other line verbatim', async () => {
    fs.writeFileSync(obsFile, '{"image":"a.jpg","v":1}\n\n{"image":"b.jpg","v":1}\n{"image":"a.jpg","v":2}\n');
    const res = await store().upsertObservationEntry(obsDir, FILE, {
      match: e => e.image === 'a.jpg',
      replacement: e => ({ ...e, v: 99 }),
      appendWhenMissing: { image: 'a.jpg', v: 0 }
    });
    expect(res).toEqual({ replaced: true, appended: false });
    // Only the FIRST a.jpg row changes; the blank line, the b.jpg row, and the later a.jpg row are kept.
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"a.jpg","v":99}\n\n{"image":"b.jpg","v":1}\n{"image":"a.jpg","v":2}\n');
  });

  test('appends when nothing matches and appendWhenMissing is provided', async () => {
    fs.writeFileSync(obsFile, '{"image":"b.jpg"}\n');
    const res = await store().upsertObservationEntry(obsDir, FILE, {
      match: e => e.image === 'a.jpg',
      replacement: e => e,
      appendWhenMissing: { image: 'a.jpg', created: true }
    });
    expect(res).toEqual({ replaced: false, appended: true });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"b.jpg"}\n{"image":"a.jpg","created":true}\n');
  });

  test('is a no-op (no write) when nothing matches and no append is requested', async () => {
    fs.writeFileSync(obsFile, '{"image":"b.jpg"}\nnot json\n');
    const before = fs.statSync(obsFile).mtimeMs;
    // appendWhenMissing and options are omitted so the defaults (null / {}) are exercised.
    const res = await store().upsertObservationEntry(obsDir, FILE, {
      match: e => e.image === 'a.jpg',
      replacement: e => e
    });
    expect(res).toEqual({ replaced: false, appended: false });
    // Unparseable lines are left untouched and the file is not rewritten.
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"b.jpg"}\nnot json\n');
    expect(fs.statSync(obsFile).mtimeMs).toBe(before);
  });

  test('appends into an absent file when appendWhenMissing is given', async () => {
    const res = await store().upsertObservationEntry(obsDir, FILE, {
      match: () => false,
      replacement: e => e,
      appendWhenMissing: { image: 'a.jpg' }
    });
    expect(res).toEqual({ replaced: false, appended: true });
    expect(fs.readFileSync(obsFile, 'utf8')).toBe('{"image":"a.jpg"}\n');
  });

  test('defaults to a safe no-op when called with no spec against an absent file', async () => {
    const res = await store().upsertObservationEntry(obsDir, FILE);
    expect(res).toEqual({ replaced: false, appended: false });
    expect(fs.existsSync(obsFile)).toBe(false);
  });
});

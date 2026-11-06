'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable, PassThrough } = require('stream');
const { EventEmitter } = require('events');
const { writeZipEntriesToFile, stageFileToScratch, combineExportFailures,
  getExportCleanupCompletion, mapArchiveErrorToJobFailure } = require('../lib/backup-export-jobs');
const { projectEncryptionFailure } = require('../lib/backup-encrypted-zip');

let root, tmpPath, destPath, secret;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c06-writer-')); fs.chmodSync(root, 0o700);
  tmpPath = path.join(root, 'archive.tmp'); destPath = path.join(root, 'archive.zip');
  secret = crypto.randomBytes(24).toString('base64url');
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const deferred = () => { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; };
const stream = () => Readable.from([Buffer.from('generated')]);
const start = extra => writeZipEntriesToFile({ entries: [], createZipStream: stream, tmpPath, destPath, ...extra });
async function until(predicate) {
  const end = Date.now() + 2000;
  while (!predicate() && Date.now() < end) await new Promise(resolve => setImmediate(resolve));
  expect(Boolean(predicate())).toBe(true);
}

test('publication waits for producer completion and output close before the validation hook', async () => {
  const source = new PassThrough(), done = deferred(); let completed = false;
  source.completion = done.promise.then(() => { completed = true; });
  const beforePublish = jest.fn(() => { expect(completed).toBe(true); expect(fs.existsSync(tmpPath)).toBe(true); });
  const result = start({ createZipStream: () => source, beforePublish, exclusivePublication: true });
  source.end('generated'); await until(() => fs.existsSync(tmpPath));
  await new Promise(resolve => setImmediate(resolve)); expect(fs.existsSync(destPath)).toBe(false);
  done.resolve(); await result; expect(beforePublish).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(tmpPath)).toBe(false); expect(fs.statSync(destPath).mode & 0o777).toBe(0o600);
});

test('abort waits for delayed producer shutdown before temp cleanup', async () => {
  const source = new PassThrough(), done = deferred(), controller = new AbortController();
  source.completion = done.promise; source.abort = jest.fn(() => source.destroy());
  const result = start({ createZipStream: () => source, signal: controller.signal }); result.catch(() => {});
  source.write('generated'); await until(() => fs.existsSync(tmpPath)); controller.abort(secret);
  await new Promise(resolve => setImmediate(resolve)); expect(fs.existsSync(tmpPath)).toBe(true);
  done.resolve(); let caught; try { await result; } catch (error) { caught = error; }
  expect(caught.code).toBe('BACKUP_EXPORT_CANCELLED'); expect(source.abort).toHaveBeenCalledTimes(1);
  expect(await getExportCleanupCompletion(caught)).toMatchObject({ publicationSettled: true, cleanupFailed: false });
  expect(fs.existsSync(tmpPath) || fs.existsSync(destPath)).toBe(false);
});

test('a producer-close failure preserves unsettled flags through disk-full and aggregate classification', async () => {
  const source = new PassThrough(), done = deferred(); source.completion = done.promise;
  source.abort = () => source.destroy();
  const result = start({ createZipStream: () => source }); result.catch(() => {});
  source.write('generated'); await until(() => fs.existsSync(tmpPath));
  source.emit('error', Object.assign(new Error(secret), { code: 'ENOSPC' }));
  done.reject(Object.assign(new Error(secret), { resourceUnsettled: true }));
  let caught; try { await result; } catch (error) { caught = error; }
  expect(caught).toMatchObject({ code: 'BACKUP_EXPORT_DISK_FULL', resourceUnsettled: true });
  const aggregate = combineExportFailures(caught, new Error(secret));
  expect(aggregate.resourceUnsettled).toBe(true);
  const safe = projectEncryptionFailure(aggregate);
  expect(safe).toMatchObject({ code: 'BACKUP_EXPORT_DISK_FULL', resourceUnsettled: true, cleanupFailed: true });
  expect(`${safe.stack}${JSON.stringify(safe)}`.includes(secret)).toBe(false);
  expect(safe.cleanupCompletion).toBe(getExportCleanupCompletion(caught));
});

test.each([false, true])('synchronous publication-start failure is settled and preserves foreign output: exclusive=%s', async exclusivePublication => {
  fs.writeFileSync(destPath, 'foreign sentinel');
  jest.spyOn(fs, exclusivePublication ? 'link' : 'rename').mockImplementation(() => { throw Object.assign(new Error(secret), { code: 'EIO' }); });
  await expect(start({ exclusivePublication })).rejects.toHaveProperty('code', 'EIO');
  expect(fs.existsSync(tmpPath)).toBe(false); expect(fs.readFileSync(destPath, 'utf8')).toBe('foreign sentinel');
});

test('post-link temp/ready cleanup failures report both owned paths explicitly', async () => {
  const original = fs.unlinkSync.bind(fs);
  jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (file === tmpPath || file === destPath) throw Object.assign(new Error(secret), { code: 'EACCES' });
    return original(file);
  });
  let caught; try { await start({ exclusivePublication: true }); } catch (error) { caught = error; }
  const safe = projectEncryptionFailure(caught);
  expect(safe).toMatchObject({ code: 'EACCES', cleanupFailed: true,
    backupExportOwnedTempPath: tmpPath, backupExportOwnedArchivePath: destPath });
  expect(await safe.cleanupCompletion).toMatchObject({ cleanupFailed: true, ownedTempPath: tmpPath, ownedArchivePath: destPath });
  expect(JSON.stringify(safe).includes(secret)).toBe(false);
});

test('late publication cleanup has a separately observable sanitized outcome after primary projection', async () => {
  const source = new PassThrough(), originalLink = fs.link.bind(fs), originalUnlink = fs.unlinkSync.bind(fs);
  let publish; jest.spyOn(fs, 'link').mockImplementation((from, to, callback) => { publish = () => originalLink(from, to, callback); });
  const result = start({ createZipStream: () => source, exclusivePublication: true }); result.catch(() => {});
  source.end('generated'); await until(() => publish);
  source.emit('error', Object.assign(new Error(secret), { code: 'ENOSPC' }));
  let caught; try { await result; } catch (error) { caught = error; }
  const safe = projectEncryptionFailure(caught);
  expect(safe).toMatchObject({ code: 'BACKUP_EXPORT_DISK_FULL', publicationPending: true, resourceUnsettled: true });
  expect(fs.existsSync(tmpPath)).toBe(true);
  jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (file === tmpPath || file === destPath) throw Object.assign(new Error(secret), { code: 'EACCES' });
    return originalUnlink(file);
  });
  publish();
  const outcome = await safe.cleanupCompletion;
  expect(outcome).toMatchObject({ publicationSettled: true, cleanupFailed: true, ownedTempPath: tmpPath, ownedArchivePath: destPath });
  expect(JSON.stringify(outcome).includes(secret)).toBe(false);
});

test('late EEXIST publication never marks or removes the foreign destination', async () => {
  const source = new PassThrough(), controller = new AbortController(); let callback;
  const originalLink = fs.link.bind(fs);
  jest.spyOn(fs, 'link').mockImplementation((from, to, done) => { callback = () => originalLink(from, to, done); });
  fs.writeFileSync(destPath, 'foreign sentinel');
  const result = start({ createZipStream: () => source, exclusivePublication: true, signal: controller.signal }); result.catch(() => {});
  source.end('generated'); await until(() => callback); controller.abort();
  let caught; try { await result; } catch (error) { caught = error; }
  callback(); const outcome = await projectEncryptionFailure(caught).cleanupCompletion;
  expect(outcome).toMatchObject({ publicationSettled: true, cleanupFailed: false, ownedTempPath: null, ownedArchivePath: null });
  expect(fs.readFileSync(destPath, 'utf8')).toBe('foreign sentinel');
});

test('output allocation failure stops a producer before rejecting its completion', async () => {
  const source = new PassThrough(); source.abort = jest.fn(() => source.destroy());
  source.completion = Promise.reject(new Error(secret)); source.completion.catch(() => {});
  jest.spyOn(fs, 'createWriteStream').mockImplementation(() => { throw new Error(secret); });
  await expect(start({ createZipStream: () => source })).rejects.toThrow();
  expect(source.abort).toHaveBeenCalledTimes(1); expect(fs.readdirSync(root)).toEqual([]);
});

test('output allocation failure also stops a conventional destroyable producer', async () => {
  const source = new PassThrough(); const destroy = jest.spyOn(source, 'destroy');
  jest.spyOn(fs, 'createWriteStream').mockImplementation(() => { throw new Error(secret); });
  await expect(start({ createZipStream: () => source })).rejects.toThrow(); expect(destroy).toHaveBeenCalled();
});

test('before-publication validation failure and an intervening abort cannot publish', async () => {
  const controller = new AbortController();
  await expect(start({ beforePublish() { controller.abort(); }, signal: controller.signal })).rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
  expect(fs.readdirSync(root)).toEqual([]);
});

test('staging output setup failure waits for and closes an abortable source', async () => {
  const source = new PassThrough(), controller = new AbortController();
  jest.spyOn(fs, 'createWriteStream').mockImplementation(() => { throw new Error(secret); });
  await expect(stageFileToScratch({ source, scratchPath: tmpPath, signal: controller.signal })).rejects.toThrow();
  expect(source.closed).toBe(true);
});

test('primitive stream failure is safe and the existing authority error mapper remains callable without SQLite', async () => {
  const source = new PassThrough(); const result = start({ createZipStream: () => source }); result.catch(() => {});
  source.emit('error', undefined);
  await expect(result).rejects.toHaveProperty('code', 'BACKUP_EXPORT_FAILED');
  expect(mapArchiveErrorToJobFailure(null).code).toBe('BACKUP_EXPORT_FAILED');
});

test('duplicate output close cannot run failure cleanup twice while producer shutdown is delayed', async () => {
  const source = new PassThrough(), output = new EventEmitter(), done = deferred();
  source.completion = done.promise; source.abort = () => source.destroy(); source.pipe = jest.fn(); output.destroy = jest.fn();
  jest.spyOn(fs, 'createWriteStream').mockReturnValue(output);
  const result = start({ createZipStream: () => source }); result.catch(() => {});
  source.emit('error', new Error('fixed generated failure')); output.emit('close'); output.emit('close');
  done.resolve(); await expect(result).rejects.toThrow('fixed generated failure');
  expect(await getExportCleanupCompletion(await result.catch(error => error))).toMatchObject({ cleanupFailed: false });
});

test('abort during final producer completion prevents the pre-publication hook', async () => {
  const source = new PassThrough(), done = deferred(), controller = new AbortController(), beforePublish = jest.fn();
  source.completion = done.promise; source.abort = () => source.destroy();
  let output;
  const create = fs.createWriteStream.bind(fs);
  jest.spyOn(fs, 'createWriteStream').mockImplementation((...args) => { output = create(...args); return output; });
  const result = start({ createZipStream: () => source, signal: controller.signal, beforePublish }); result.catch(() => {});
  source.end('generated'); await until(() => output?.closed); controller.abort(); done.resolve();
  await expect(result).rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
  expect(beforePublish).not.toHaveBeenCalled(); expect(fs.readdirSync(root)).toEqual([]);
});

test('the final signal snapshot catches cancellation independently of event-listener delivery', async () => {
  const signal = { aborted: false, addEventListener: jest.fn(), removeEventListener: jest.fn() };
  await expect(start({ signal, beforePublish() { signal.aborted = true; } })).rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
  expect(fs.readdirSync(root)).toEqual([]);
  await expect(start({ signal })).rejects.toHaveProperty('code', 'BACKUP_EXPORT_CANCELLED');
  expect(fs.readdirSync(root)).toEqual([]);
});

test('pre-publication validation exceptions clean the owned temp without making a ready artifact', async () => {
  await expect(start({ beforePublish() { throw Object.assign(new Error('fixed validation failure'), { code: 'EIO' }); } }))
    .rejects.toHaveProperty('code', 'EIO');
  expect(fs.readdirSync(root)).toEqual([]);
});

test('a late completion-only rejection is handled even without a separate stream error', async () => {
  const source = new PassThrough(), done = deferred(); source.completion = done.promise;
  let output; const create = fs.createWriteStream.bind(fs);
  jest.spyOn(fs, 'createWriteStream').mockImplementation((...args) => { output = create(...args); return output; });
  const result = start({ createZipStream: () => source }); result.catch(() => {});
  source.end('generated'); await until(() => output?.closed);
  done.reject(Object.assign(new Error('fixed completion failure'), { code: 'EIO' }));
  await expect(result).rejects.toHaveProperty('code', 'EIO'); expect(fs.readdirSync(root)).toEqual([]);
});

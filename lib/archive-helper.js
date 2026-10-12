'use strict';

// Shared ZIP archive helper used by the (not yet built) Backup/Restore and
// Diagnostics Bundle features. Centralizes archive creation, lazy reading,
// zip-slip/path validation, symlink detection, and size/count limit
// enforcement so those features don't each reinvent (and potentially get
// wrong) the same security-sensitive plumbing.
//
// Uses `archiver` for ZIP creation and `yauzl` for ZIP reading/extraction,
// per the Project Amora archive research recommendation.
//
// This module intentionally does NOT implement any backup/restore routes
// or disk-extraction logic — it only provides the building blocks (safe
// path resolution + lazy per-entry read streams) that a future
// restore/diagnostics feature can compose.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const archiver = require('archiver');
const yauzl = require('yauzl');

// Unix file mode bits (from POSIX stat.h) used to detect symlink entries
// from a ZIP's external file attributes.
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

// High byte of yauzl's `versionMadeBy` field identifying the OS that wrote
// the entry. External file attributes only encode a Unix file mode when
// this is 3 (Unix); other host systems (e.g. 0 = DOS/Windows) don't.
const UNIX_HOST_OS = 3;

class ArchiveValidationError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ArchiveValidationError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------
// Path validation / zip-slip prevention
// ---------------------------------------------------------------------

// Validates a zip entry name is a safe *relative* path: no null bytes, no
// absolute paths (unix or Windows drive-letter style), and no `..`
// traversal segments. Returns the name normalized to forward slashes.
// Throws ArchiveValidationError when the name is unsafe.
function assertSafeEntryName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new ArchiveValidationError('Zip entry name must be a non-empty string.', 'INVALID_ENTRY_NAME');
  }
  if (name.indexOf('\0') !== -1) {
    throw new ArchiveValidationError(`Zip entry name "${name}" contains a null byte.`, 'INVALID_ENTRY_NAME');
  }
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new ArchiveValidationError(`Zip entry name "${name}" is an absolute path.`, 'ABSOLUTE_PATH');
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new ArchiveValidationError(`Zip entry name "${name}" attempts to traverse outside the archive root.`, 'ZIP_SLIP');
  }
  return normalized;
}

// Boolean convenience wrapper around assertSafeEntryName for call sites
// that want to check-and-skip rather than catch.
function isSafeEntryName(name) {
  try {
    assertSafeEntryName(name);
    return true;
  } catch (_) {
    return false;
  }
}

// Resolves a zip entry name against a destination directory for a future
// extraction step, guaranteeing the resolved path stays within destDir at the
// path-string level. Use assertNoSymlinkPathComponents() before writing to the
// returned path when extracting into an existing directory tree.
function resolveEntryPath(destDir, name) {
  const safeName = assertSafeEntryName(name);
  const resolvedDest = path.resolve(destDir);
  const resolvedTarget = path.resolve(resolvedDest, safeName);
  const relative = path.relative(resolvedDest, resolvedTarget);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ArchiveValidationError(`Zip entry name "${name}" resolves outside the destination directory.`, 'ZIP_SLIP');
  }
  return resolvedTarget;
}

function assertNoSymlinkPathComponents(destDir, targetPath) {
  const resolvedDest = path.resolve(destDir);
  const realDest = fs.realpathSync(destDir);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedDest, resolvedTarget);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new ArchiveValidationError('Resolved target path is outside the destination directory.', 'ZIP_SLIP');
  }

  const dirname = path.dirname(resolvedTarget);
  const relativeDir = path.relative(resolvedDest, dirname);
  if (!relativeDir || relativeDir === '.') {
    if (pathExistsAsSymlink(resolvedTarget)) {
      throw new ArchiveValidationError(`Destination target "${resolvedTarget}" is a symlink.`, 'DESTINATION_SYMLINK');
    }
    return true;
  }

  let current = resolvedDest;
  for (const segment of relativeDir.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = lstatIfExists(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw new ArchiveValidationError(`Destination path component "${current}" is a symlink.`, 'DESTINATION_SYMLINK');
    }
    const realCurrent = fs.realpathSync(current);
    const currentRelative = path.relative(realDest, realCurrent);
    if (currentRelative === '' || currentRelative.startsWith('..') || path.isAbsolute(currentRelative)) {
      throw new ArchiveValidationError(`Destination path component "${current}" resolves outside the destination directory.`, 'ZIP_SLIP');
    }
  }
  if (pathExistsAsSymlink(resolvedTarget)) {
    throw new ArchiveValidationError(`Destination target "${resolvedTarget}" is a symlink.`, 'DESTINATION_SYMLINK');
  }
  return true;
}

function lstatIfExists(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function pathExistsAsSymlink(targetPath) {
  const stat = lstatIfExists(targetPath);
  return !!stat && stat.isSymbolicLink();
}

// ---------------------------------------------------------------------
// Symlink / entry metadata helpers (yauzl entries only)
// ---------------------------------------------------------------------

// Returns the Unix file mode (e.g. 0o120000 for a symlink) encoded in a
// yauzl entry's external file attributes, or null when the entry wasn't
// written by a Unix zip tool (no reliable mode bits available).
function getEntryUnixMode(entry) {
  if (!entry || typeof entry.versionMadeBy !== 'number' || typeof entry.externalFileAttributes !== 'number') {
    return null;
  }
  const hostOs = (entry.versionMadeBy >> 8) & 0xff;
  if (hostOs !== UNIX_HOST_OS) return null;
  return (entry.externalFileAttributes >>> 16) & 0xffff;
}

// True when a yauzl entry's Unix mode bits identify it as a symlink.
function isSymlinkEntry(entry) {
  const mode = getEntryUnixMode(entry);
  if (mode === null) return false;
  return (mode & S_IFMT) === S_IFLNK;
}

// ZIP directory entries are conventionally named with a trailing slash;
// yauzl doesn't expose a dedicated boolean for this.
function isDirectoryEntry(entry) {
  return !!entry && typeof entry.fileName === 'string' && entry.fileName.endsWith('/');
}

// ---------------------------------------------------------------------
// Checksums
// ---------------------------------------------------------------------

// Computes a hex-encoded SHA-256 digest. Accepts either a Buffer
// (synchronous result) or a Readable stream (returns a Promise<string>).
function sha256Hex(input) {
  if (Buffer.isBuffer(input)) {
    return crypto.createHash('sha256').update(input).digest('hex');
  }
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    input.on('data', (chunk) => hash.update(chunk));
    input.on('end', () => resolve(hash.digest('hex')));
    input.on('error', reject);
  });
}

function streamToBuffer(readable) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    readable.on('data', (chunk) => chunks.push(chunk));
    readable.on('end', () => resolve(Buffer.concat(chunks)));
    readable.on('error', reject);
  });
}

// ---------------------------------------------------------------------
// ZIP creation
// ---------------------------------------------------------------------

// Builds a ZIP archive from a list of named entries and returns the
// underlying archiver stream (a Readable) so callers can pipe it wherever
// they need — an HTTP response, a file, another stream — without ever
// persisting the archive to disk. Call createZipBuffer instead when a
// fully in-memory result is wanted.
//
// Each entry is one of:
//   { name, buffer }        - in-memory content
//   { name, stream }        - a Readable content source
//   { name, content }       - a string content source
//   { name, filePath }      - streamed from disk without full buffering
//   { name, isDirectory }   - a directory placeholder entry (no content)
//   { name, symlinkTarget } - a symlink entry pointing at another in-archive path
function createZipStream(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ArchiveValidationError('At least one entry is required to create a zip archive.', 'EMPTY_ARCHIVE');
  }

  const archive = archiver('zip', { zlib: { level: options.zlibLevel != null ? options.zlibLevel : 9 } });
  // archiver emits recoverable issues (e.g. a stat failure) as 'warning'
  // rather than 'error'; treat all of them as real errors so callers never
  // silently receive a truncated/incomplete archive.
  archive.on('warning', (err) => archive.emit('error', err));

  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string') {
      throw new ArchiveValidationError('Each archive entry requires a name.', 'INVALID_ENTRY');
    }
    const safeName = assertSafeEntryName(entry.name);
    const appendOptions = { name: safeName };
    if (entry.date !== undefined) appendOptions.date = entry.date;

    if (entry.isDirectory) {
      archive.append(Buffer.alloc(0), { ...appendOptions, name: safeName.endsWith('/') ? safeName : `${safeName}/` });
    } else if (typeof entry.symlinkTarget === 'string') {
      // Programmatic symlink entry (no filesystem symlink involved) — used
      // by tests to exercise symlink detection/rejection on read.
      archive.symlink(safeName, entry.symlinkTarget);
    } else if (entry.buffer !== undefined) {
      archive.append(entry.buffer, appendOptions);
    } else if (entry.stream !== undefined) {
      archive.append(entry.stream, appendOptions);
    } else if (typeof entry.content === 'string') {
      archive.append(entry.content, appendOptions);
    } else if (typeof entry.filePath === 'string') {
      archive.file(entry.filePath, appendOptions);
    } else {
      throw new ArchiveValidationError(
        `Entry "${entry.name}" needs one of buffer, stream, content, filePath, symlinkTarget, or isDirectory.`,
        'INVALID_ENTRY'
      );
    }
  }

  archive.finalize();
  return archive;
}

// Builds a ZIP archive fully in memory and returns its bytes plus a SHA-256
// checksum for integrity verification. See createZipStream for entry shape.
async function createZipBuffer(entries, options = {}) {
  const archive = createZipStream(entries, options);
  const buffer = await streamToBuffer(archive);
  return { buffer, sha256: sha256Hex(buffer) };
}

// ---------------------------------------------------------------------
// ZIP reading (lazy)
// ---------------------------------------------------------------------

function openZip(source) {
  if (Buffer.isBuffer(source)) {
    return yauzl.fromBufferPromise(source, { lazyEntries: true });
  }
  if (typeof source === 'string') {
    return yauzl.openPromise(source, { lazyEntries: true });
  }
  return Promise.reject(
    new ArchiveValidationError('Zip source must be a file path string or a Buffer.', 'INVALID_SOURCE')
  );
}

// Wraps yauzl's lazy, event-based `readEntry()` in a promise resolving to
// the next entry, or null at end-of-archive. Rejects with any error yauzl
// raises for the archive (including its own built-in absolute-path/`..`
// filename validation).
function nextRawEntry(zipfile) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      zipfile.removeListener('entry', onEntry);
      zipfile.removeListener('end', onEnd);
      zipfile.removeListener('error', onError);
    }
    function onEntry(entry) {
      cleanup();
      resolve(entry);
    }
    function onEnd() {
      cleanup();
      resolve(null);
    }
    function onError(err) {
      cleanup();
      reject(err);
    }
    zipfile.on('entry', onEntry);
    zipfile.on('end', onEnd);
    zipfile.on('error', onError);
    zipfile.readEntry();
  });
}

// yauzl itself rejects absolute/`..` entry names before ever emitting
// 'entry' (see its internal validateFileName), but raises a plain Error
// rather than our ArchiveValidationError. Normalize those specific,
// well-known messages so callers get a consistent error type/code
// regardless of which layer caught the problem. (yauzl's default,
// non-strict file name handling normalizes backslashes to forward slashes
// itself — matching assertSafeEntryName's own normalization — so no
// "invalid characters" case can reach here.)
function normalizeYauzlError(err) {
  const message = err.message;
  if (message.startsWith('absolute path: ')) {
    return new ArchiveValidationError(`Zip entry name is an absolute path: ${message.slice('absolute path: '.length)}`, 'ABSOLUTE_PATH');
  }
  if (message.startsWith('invalid relative path: ')) {
    return new ArchiveValidationError(
      `Zip entry name attempts to traverse outside the archive root: ${message.slice('invalid relative path: '.length)}`,
      'ZIP_SLIP'
    );
  }
  return err;
}

function openEntryReadStream(zipfile, entry) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, readStream) => {
      if (err) return reject(err);
      resolve(readStream);
    });
  });
}

// Lazily iterates the entries of a ZIP archive (from a file path or an
// in-memory Buffer), yielding one entry's metadata at a time. Entry
// content is only decompressed on demand via `openReadStream()`, so
// listing/validating a large archive never buffers unread entry data.
//
// options:
//   rejectSymlinks (default true) - throw on symlink entries
//   limits.maxEntries             - max total entry count
//   limits.maxEntryBytes          - max uncompressed size per entry
//   limits.maxTotalBytes          - max cumulative uncompressed size
async function* iterateZipEntries(source, options = {}) {
  const rejectSymlinks = options.rejectSymlinks !== false;
  const limits = options.limits || {};
  const zipfile = await openZip(source);
  let count = 0;
  let totalBytes = 0;
  try {
    for (;;) {
      let entry;
      try {
        entry = await nextRawEntry(zipfile);
      } catch (err) {
        throw normalizeYauzlError(err);
      }
      if (!entry) return;

      count += 1;
      if (limits.maxEntries != null && count > limits.maxEntries) {
        throw new ArchiveValidationError(
          `Zip archive exceeds the maximum allowed entry count of ${limits.maxEntries}.`,
          'ENTRY_COUNT_LIMIT'
        );
      }

      // Defense-in-depth: yauzl already rejects absolute/`..` filenames
      // before emitting 'entry', but re-validate with our own rules so
      // behavior doesn't silently depend on yauzl internals.
      assertSafeEntryName(entry.fileName);

      const isDirectory = isDirectoryEntry(entry);
      const isSymlink = isSymlinkEntry(entry);

      if (isSymlink && rejectSymlinks) {
        throw new ArchiveValidationError(
          `Zip entry "${entry.fileName}" is a symlink, which is rejected by default. Pass { rejectSymlinks: false } to allow reading it.`,
          'SYMLINK_ENTRY'
        );
      }

      if (!isDirectory) {
        if (limits.maxEntryBytes != null && entry.uncompressedSize > limits.maxEntryBytes) {
          throw new ArchiveValidationError(
            `Zip entry "${entry.fileName}" exceeds the maximum allowed entry size of ${limits.maxEntryBytes} bytes.`,
            'ENTRY_SIZE_LIMIT'
          );
        }
        totalBytes += entry.uncompressedSize;
        if (limits.maxTotalBytes != null && totalBytes > limits.maxTotalBytes) {
          throw new ArchiveValidationError(
            `Zip archive exceeds the maximum allowed total uncompressed size of ${limits.maxTotalBytes} bytes.`,
            'TOTAL_SIZE_LIMIT'
          );
        }
      }

      yield {
        name: entry.fileName,
        isDirectory,
        isSymlink,
        isEncrypted: entry.isEncrypted(),
        uncompressedSize: entry.uncompressedSize,
        compressedSize: entry.compressedSize,
        crc32: entry.crc32,
        lastModified: entry.getLastModDate(),
        openReadStream: () => openEntryReadStream(zipfile, entry)
      };
    }
  } finally {
    zipfile.close();
  }
}

// Convenience wrapper collecting iterateZipEntries into a plain array of
// metadata (without the openReadStream accessor) for simple listing.
async function listZipEntries(source, options = {}) {
  const result = [];
  for await (const entry of iterateZipEntries(source, options)) {
    const { openReadStream, ...meta } = entry;
    result.push(meta);
  }
  return result;
}

// Reads a single named entry's full content into a Buffer. Throws
// ArchiveValidationError (code ENTRY_NOT_FOUND) when no entry with that
// exact name exists, or (code IS_DIRECTORY) when the name refers to a
// directory placeholder entry. Honors the same options as
// iterateZipEntries (symlink rejection, size/count limit hooks), which
// validate the (trusted) central directory size before ever opening the
// entry's read stream. yauzl itself separately guarantees the actual
// decompressed byte count can never exceed that declared size — it aborts
// the read stream with an error if a malicious/corrupt entry tries to
// inflate to more bytes than its own metadata claims — so no further
// post-read size re-check is needed here.
async function readZipEntryBuffer(source, entryName, options = {}) {
  const entries = await listZipEntries(source, options);
  const targetMeta = entries.find((entry) => entry.name === entryName);
  if (!targetMeta) {
    throw new ArchiveValidationError(`Zip entry "${entryName}" was not found in the archive.`, 'ENTRY_NOT_FOUND');
  }
  if (targetMeta.isDirectory) {
    throw new ArchiveValidationError(`Zip entry "${entryName}" is a directory, not a file.`, 'IS_DIRECTORY');
  }

  const readOptions = { ...options, limits: undefined };
  for await (const entry of iterateZipEntries(source, readOptions)) {
    if (entry.name !== entryName) continue;
    const readStream = await entry.openReadStream();
    return streamToBuffer(readStream);
  }
  /* istanbul ignore next -- only reachable if a path-backed archive changes between validation and read passes. */
  throw new ArchiveValidationError(`Zip entry "${entryName}" was not found while reopening the archive.`, 'ENTRY_NOT_FOUND');
}

module.exports = {
  ArchiveValidationError,
  // path validation / zip-slip prevention
  assertSafeEntryName,
  isSafeEntryName,
  resolveEntryPath,
  assertNoSymlinkPathComponents,
  // symlink / entry metadata helpers
  getEntryUnixMode,
  isSymlinkEntry,
  isDirectoryEntry,
  // checksums
  sha256Hex,
  // creation
  createZipStream,
  createZipBuffer,
  // reading
  iterateZipEntries,
  listZipEntries,
  readZipEntryBuffer
};

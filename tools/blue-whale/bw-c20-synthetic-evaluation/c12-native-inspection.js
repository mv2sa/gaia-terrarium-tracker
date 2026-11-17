'use strict';

const jsoncParser = require('jsonc-parser');
const UINT64_MAX = 18446744073709551615n;
const HEADER = new Set([
  'message_type', 'struct_type', 'id', 'short_id', 'time', 'parent', 'tree', 'paths',
  'hostname', 'username', 'uid', 'gid', 'excludes', 'tags', 'original', 'program_version', 'summary'
]);
const NODE = new Set([
  'message_type', 'struct_type', 'name', 'type', 'path', 'size', 'uid', 'gid', 'mode',
  'permissions', 'mtime', 'atime', 'ctime', 'inode', 'linktarget', 'deviceid'
]);
const LIMITS = ['maxPayloadEntries', 'maxFileBytes', 'maxTotalBytes', 'maxOutputBytes', 'maxRecordBytes'];
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const FAILURE = new Set([
  'INVALID_OPTIONS', 'INVALID_NATIVE_ID', 'INVALID_LIMITS', 'INVALID_CHUNKS', 'INVALID_CHUNK',
  'INVALID_EXPECTATION', 'ENTRY_LIMIT', 'FILE_LIMIT', 'TOTAL_LIMIT', 'OUTPUT_LIMIT', 'RECORD_LIMIT',
  'INVALID_UTF8', 'MALFORMED_JSON', 'DUPLICATE_JSON_KEY', 'INVALID_HEADER', 'INVALID_NODE',
  'INVALID_TAGS', 'UNSAFE_PATH', 'UNSAFE_NODE_TYPE', 'INVALID_INODE', 'HARDLINK',
  'INVALID_MTIME', 'INVALID_SIZE', 'IDENTITY_MISMATCH', 'DUPLICATE_PATH',
  'MEMBERSHIP_MISMATCH', 'MISSING_HEADER', 'MALFORMED_INPUT'
]);

function fail(suffix) {
  const code = FAILURE.has(suffix) ? suffix : 'MALFORMED_INPUT';
  const error = new Error(`C12 inspection refused (${code})`);
  error.code = `C12_INSPECTION_${code}`;
  return error;
}

function ownDataObject(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const names = Object.keys(value);
  return Object.getOwnPropertySymbols(value).length === 0 &&
    names.length === keys.length && names.every((key) => keys.includes(key)) &&
    names.every((key) => Object.getOwnPropertyDescriptor(value, key).enumerable &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
}

function parseJson(text) {
  const value = JSON.parse(text);
  const tree = jsoncParser.parseTree(text);
  if (!tree || tree.type !== 'object') throw fail('MALFORMED_JSON');
  const keys = new Set();
  for (const prop of tree.children) {
    const key = prop.children[0].value;
    if (keys.has(key)) throw fail('DUPLICATE_JSON_KEY');
    keys.add(key);
  }
  return { value, tree, keys };
}

function inodeToken(tree, text) {
  const prop = tree.children.find((entry) => entry.children[0].value === 'inode');
  if (!prop || !prop.children[1] || prop.children[1].type !== 'number') throw fail('INVALID_INODE');
  const raw = text.slice(prop.children[1].offset, prop.children[1].offset + prop.children[1].length);
  if (!/^(0|[1-9]\d*)$/.test(raw) || BigInt(raw) > UINT64_MAX) throw fail('INVALID_INODE');
  return raw;
}

function relativePath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') ||
      path.endsWith('/') || path.length > 4097 || /[\x00-\x1f\x7f\\]/.test(path)) throw fail('UNSAFE_PATH');
  const rel = path.slice(1);
  if (rel.split('/').some((part) => !part || part === '.' || part === '..')) throw fail('UNSAFE_PATH');
  return rel;
}

function readLimits(input) {
  if (!ownDataObject(input, LIMITS)) throw fail('INVALID_LIMITS');
  const copy = {};
  for (const key of LIMITS) {
    const value = input[key];
    if (!Number.isSafeInteger(value) || value <= 0) throw fail('INVALID_LIMITS');
    copy[key] = value;
  }
  return Object.freeze(copy);
}

function readExpected(input, limits) {
  if (!Array.isArray(input)) throw fail('INVALID_EXPECTATION');
  if (Object.getPrototypeOf(input) !== Array.prototype ||
      Object.getOwnPropertySymbols(input).length || input.length === 0 ||
      input.length > limits.maxPayloadEntries) {
    throw fail(input && input.length > limits.maxPayloadEntries ? 'ENTRY_LIMIT' : 'INVALID_EXPECTATION');
  }
  const names = Object.keys(input);
  if (names.length !== input.length || names.some((key, i) => key !== String(i)) ||
      names.some((key) => !Object.hasOwn(Object.getOwnPropertyDescriptor(input, key), 'value'))) {
    throw fail('INVALID_EXPECTATION');
  }
  const expected = new Map();
  const dirs = new Set();
  let total = 0;
  for (const entry of input) {
    const fields = ['path', 'size', 'sha256', 'mtimeMs'];
    if (!ownDataObject(entry, fields)) throw fail('INVALID_EXPECTATION');
    const { path, size, sha256, mtimeMs } = entry;
    const match = typeof path === 'string' && path.match(
      /^timelapse\/(\d{4})\/(\d{2})\/(\d{2})\/([^/]+)_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.jpg$/
    );
    if (!match || path.length > 4096 || /[\x00-\x1f\x7f\\]/.test(path) ||
        !Number.isSafeInteger(size) || size <= 0 ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(mtimeMs) || mtimeMs < 0 || mtimeMs > 8640000000000000) {
      throw fail('INVALID_EXPECTATION');
    }
    if (size > limits.maxFileBytes) throw fail('FILE_LIMIT');
    const [, ys, ms, ds, prefix, fys, fms, fds, hs, mis, ss] = match;
    const y = +ys; const mo = +ms; const d = +ds; const h = +hs; const mi = +mis; const s = +ss;
    const date = new Date(0);
    date.setUTCFullYear(y, mo - 1, d);
    date.setUTCHours(h, mi, s, 0);
    if (!prefix || date.getUTCFullYear() !== y || date.getUTCMonth() + 1 !== mo ||
        date.getUTCDate() !== d || y !== +fys || mo !== +fms || d !== +fds ||
        h > 23 || mi > 59 || s > 59) throw fail('INVALID_EXPECTATION');
    if (expected.has(path)) throw fail('DUPLICATE_PATH');
    total += size;
    if (!Number.isSafeInteger(total) || total > limits.maxTotalBytes) throw fail('TOTAL_LIMIT');
    expected.set(path, Object.freeze({ path, size, sha256, mtimeMs }));
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  return { expected, dirs, total };
}

function asyncIteratorMethod(value) {
  let cursor = value;
  for (let depth = 0; cursor && depth < 32; depth++) {
    const descriptor = Object.getOwnPropertyDescriptor(cursor, Symbol.asyncIterator);
    if (descriptor) return Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'function'
      ? descriptor.value : null;
    cursor = Object.getPrototypeOf(cursor);
  }
  return null;
}

async function inspectC12Snapshot(options) {
  try {
    if (!ownDataObject(options, ['chunks', 'nativeId', 'expectedFiles', 'limits'])) throw fail('INVALID_OPTIONS');
    const { chunks, nativeId, expectedFiles } = options;
    const limits = readLimits(options.limits);
    if (typeof nativeId !== 'string' || !/^[a-f0-9]{64}$/.test(nativeId)) throw fail('INVALID_NATIVE_ID');
    const iterate = asyncIteratorMethod(chunks);
    if (!iterate) throw fail('INVALID_CHUNKS');
    const expected = readExpected(expectedFiles, limits);
    let output = 0; let lineSize = 0; let fragments = [];
    let header = false; let files = 0; let bytes = 0; let directories = 0;
    const paths = new Set(); const inodes = new Set(); const foundDirs = new Set();

    async function record(parts, length) {
      const raw = Buffer.concat(parts, length);
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      } catch (_) {
        throw fail('INVALID_UTF8');
      }
      if (!text.trim()) throw fail('MALFORMED_JSON');
      const { value, tree, keys } = parseJson(text);
      const allowed = header ? NODE : HEADER;
      if ([...keys].some((key) => !allowed.has(key))) throw fail(header ? 'INVALID_NODE' : 'INVALID_HEADER');
      if (!header) {
        if (value.struct_type !== 'snapshot' || value.message_type !== 'snapshot' ||
            value.id !== nativeId || !/^[a-f0-9]{64}$/.test(value.id) ||
            typeof value.time !== 'string' || !ISO.test(value.time) || Number.isNaN(Date.parse(value.time)) ||
            !Array.isArray(value.paths) || !value.paths.every((p) => typeof p === 'string') ||
            (value.short_id !== undefined && typeof value.short_id !== 'string') ||
            (value.parent !== undefined && value.parent !== null && typeof value.parent !== 'string') ||
            (value.tree !== undefined && typeof value.tree !== 'string') ||
            (value.hostname !== undefined && typeof value.hostname !== 'string') ||
            (value.username !== undefined && typeof value.username !== 'string') ||
            (value.uid !== undefined && !Number.isSafeInteger(value.uid)) ||
            (value.gid !== undefined && !Number.isSafeInteger(value.gid)) ||
            (value.excludes !== undefined && (!Array.isArray(value.excludes) ||
              !value.excludes.every((entry) => typeof entry === 'string'))) ||
            (value.original !== undefined && value.original !== null && typeof value.original !== 'string') ||
            (value.program_version !== undefined && typeof value.program_version !== 'string') ||
            (value.summary !== undefined && (!value.summary || typeof value.summary !== 'object' ||
              Array.isArray(value.summary))) ||
            (value.tags !== undefined && value.tags !== null && !Array.isArray(value.tags))) throw fail('INVALID_HEADER');
        const tags = value.tags || [];
        if (tags.some((tag) => typeof tag !== 'string' || !tag.trim()) || new Set(tags).size !== tags.length ||
            tags.some((tag) => {
              if (!tag.startsWith('gaia-b-')) return false;
              const match = tag.match(/^gaia-b-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-(\d+)$/);
              return !match || !Number.isSafeInteger(Number(match[1])) || String(Number(match[1])) !== match[1];
            })) {
          throw fail('INVALID_TAGS');
        }
        header = true;
        return;
      }
      if (value.struct_type !== 'node' || value.message_type !== 'node' ||
          typeof value.name !== 'string') throw fail('INVALID_NODE');
      const inode = inodeToken(tree, text);
      if (value.type !== 'file' && value.type !== 'dir') throw fail('UNSAFE_NODE_TYPE');
      const rel = relativePath(value.path);
      if (value.name !== rel.split('/').pop()) throw fail('INVALID_NODE');
      if (paths.has(rel)) throw fail('DUPLICATE_PATH');
      paths.add(rel);
      if (typeof value.mtime !== 'string' || !ISO.test(value.mtime) ||
          Number.isNaN(Date.parse(value.mtime))) throw fail('INVALID_MTIME');
      if (value.type === 'dir') {
        if (!expected.dirs.has(rel)) throw fail('MEMBERSHIP_MISMATCH');
        foundDirs.add(rel); directories++;
        return;
      }
      if (inodes.has(inode)) throw fail('HARDLINK');
      inodes.add(inode);
      const entry = expected.expected.get(rel);
      if (!entry) throw fail('MEMBERSHIP_MISMATCH');
      if (!Number.isSafeInteger(value.size) || value.size < 0) throw fail('INVALID_SIZE');
      if (value.size > limits.maxFileBytes) throw fail('FILE_LIMIT');
      if (value.size !== entry.size || Math.abs(Date.parse(value.mtime) - entry.mtimeMs) > 1) {
        throw fail('IDENTITY_MISMATCH');
      }
      files++; bytes += value.size;
      if (files > limits.maxPayloadEntries) throw fail('ENTRY_LIMIT');
      if (bytes > limits.maxTotalBytes) throw fail('TOTAL_LIMIT');
    }
    async function finishLine() {
      if (lineSize && fragments.length) {
        if (fragments.length && fragments[fragments.length - 1][fragments[fragments.length - 1].length - 1] === 13) {
          const last = fragments.pop();
          fragments.push(last.subarray(0, last.length - 1));
          lineSize--;
        }
        await record(fragments, lineSize);
      } else throw fail('MALFORMED_JSON');
      fragments = []; lineSize = 0;
    }
    for await (const chunk of { [Symbol.asyncIterator]: () => iterate.call(chunks) }) {
      if (!Buffer.isBuffer(chunk)) throw fail('INVALID_CHUNK');
      output += chunk.length;
      if (output > limits.maxOutputBytes) throw fail('OUTPUT_LIMIT');
      let start = 0;
      for (let i = 0; i <= chunk.length; i++) {
        if (i < chunk.length && chunk[i] !== 10) continue;
        const size = i - start;
        if (lineSize + size > limits.maxRecordBytes) throw fail('RECORD_LIMIT');
        if (size) fragments.push(chunk.subarray(start, i));
        lineSize += size;
        if (i < chunk.length) await finishLine();
        start = i + 1;
      }
    }
    if (lineSize) await record(fragments, lineSize);
    if (!header) throw fail('MISSING_HEADER');
    if (files !== expected.expected.size || bytes !== expected.total ||
        foundDirs.size !== expected.dirs.size || [...expected.dirs].some((p) => !foundDirs.has(p))) {
      throw fail('MEMBERSHIP_MISMATCH');
    }
    return Object.freeze({ nativeId, fileCount: files, payloadBytes: bytes, directoryCount: directories });
  } catch (error) {
    let suffix = 'MALFORMED_INPUT';
    try {
      if (error instanceof SyntaxError) suffix = 'MALFORMED_JSON';
      const descriptor = Object.getOwnPropertyDescriptor(Object(error), 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string' &&
          descriptor.value.startsWith('C12_INSPECTION_')) {
        suffix = descriptor.value.slice('C12_INSPECTION_'.length);
      }
    } catch (_) { /* A foreign proxy is not trusted error metadata. */ }
    throw fail(suffix);
  }
}

module.exports = { inspectC12Snapshot };

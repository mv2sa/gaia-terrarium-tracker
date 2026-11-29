'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { isDeepStrictEqual } = require('util');

const MODE = 'diagnostic-native-closeout-v2';
const FRAME = Object.freeze({ version: 1, kind: 'handled-native-diagnostic-failure', mode: MODE,
  fullRun: false, receiptPublished: false, authority: false });

function isTerminalFrame(value) {
  return isDeepStrictEqual(value, FRAME);
}

function sameFile(a, b) {
  return ['dev', 'ino', 'mode', 'uid', 'nlink', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key]);
}

function boundedFile(file, limit, privateMode) {
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() || before.nlink !== 1 ||
      !Number.isSafeInteger(before.size) || before.size < 0 || before.size > limit ||
      privateMode && (before.mode & 0o7777) !== 0o600 || fs.realpathSync(file) !== file) {
    throw new Error('Unsafe diagnostic input.');
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!sameFile(before, fs.fstatSync(fd))) throw new Error('Changed diagnostic input.');
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, length);
      if (!count) break;
      length += count;
    }
    if (length !== before.size || !sameFile(before, fs.fstatSync(fd)) ||
        !sameFile(before, fs.lstatSync(file)) || fs.realpathSync(file) !== file) {
      throw new Error('Changed diagnostic input.');
    }
    return { bytes: bytes.subarray(0, length), stat: before };
  } finally { fs.closeSync(fd); }
}

function readHandledReport(cwd) {
  const dir = path.join(cwd, '.local-ci-tmp');
  const file = path.join(dir, 'delivery-diagnostic-report.json');
  const directory = fs.lstatSync(dir);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid() ||
      (directory.mode & 0o7777) !== 0o700 || fs.realpathSync(dir) !== dir) throw new Error('Unsafe diagnostic directory.');
  const { bytes } = boundedFile(file, 128 * 1024, true);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const report = JSON.parse(text);
  if (JSON.stringify(report) !== text) throw new Error('Noncanonical diagnostic report.');
  const { safeDiagnosticPayload } = require('./failure-summary');
  const { diagnosticReproduction } = require('./diagnostic-report');
  const { DIAGNOSTIC_MODE_FILES } = require('./native-qualification-profile');
  const safe = safeDiagnosticPayload(report);
  const entries = DIAGNOSTIC_MODE_FILES[MODE].map(name => {
    const selected = path.join(cwd, name);
    const { bytes: content, stat } = boundedFile(selected, 1024 * 1024, false);
    return [name, stat.mode & 0o7777, content.length, createHash('sha256').update(content).digest('hex')];
  });
  const selectedIdentity = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  if (report.outcome !== 'failed' || report.exitCode !== 1 || report.signal !== null ||
      report.failureCategory !== 'child-failed' || report.source?.stable !== true ||
      report.source?.identity !== selectedIdentity || report.native?.mode !== MODE ||
      !isDeepStrictEqual(report.repro, diagnosticReproduction(DIAGNOSTIC_MODE_FILES[MODE], MODE)) ||
      !safe.caseInventory?.complete || !safe.testCases.some(item => item.status === 'failed')) {
    throw new Error('Invalid diagnostic report.');
  }
  const currentDir = fs.lstatSync(dir);
  if (directory.dev !== currentDir.dev || directory.ino !== currentDir.ino || directory.mode !== currentDir.mode ||
      directory.uid !== currentDir.uid || !currentDir.isDirectory() || fs.realpathSync(dir) !== dir) {
    throw new Error('Changed diagnostic directory.');
  }
  return true;
}

module.exports = { MODE, FRAME, isTerminalFrame, readHandledReport };

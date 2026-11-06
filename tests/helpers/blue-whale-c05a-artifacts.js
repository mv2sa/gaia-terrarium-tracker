'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pins = require('../fixtures/blue-whale-c05a-artifacts.json');
const { fail, privateDirectory } = require('./blue-whale-c05a-policy');

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function privateFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid() ||
      (stat.mode & 0o022) || fs.realpathSync(file) !== file) fail('C05_PROFILE_BLOCKED');
  return fs.readFileSync(file);
}

function artifactTree(directory) {
  const records = [];
  function walk(current) {
    privateDirectory(current);
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name), stat = fs.lstatSync(file);
      if (stat.isDirectory()) walk(file);
      else { const bytes = privateFile(file); records.push({ path: path.relative(directory, file).split(path.sep).join('/'),
        size: bytes.length, sha256: sha256(bytes) }); }
    }
  }
  walk(directory); records.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return sha256(JSON.stringify(records));
}

function loadArtifacts(root) {
  try {
    if (process.platform !== 'linux' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) !== 22) fail('C05_PROFILE_BLOCKED');
    privateDirectory(root);
    const packageRoot = path.join(root, 'zipjs/package'), candidateEntry = path.join(packageRoot, pins.candidate.entry);
    const binary = path.join(root, '7zip', pins.sevenZip.binary);
    if (sha256(privateFile(path.join(root, 'zip.js-2.23.0.tgz'))) !== pins.candidate.archiveSha256 ||
        sha256(privateFile(path.join(root, pins.sevenZip.archive))) !== pins.sevenZip.archiveSha256 ||
        artifactTree(path.join(root, 'zipjs')) !== pins.candidate.treeSha256 ||
        sha256(privateFile(candidateEntry)) !== pins.candidate.entrySha256 ||
        sha256(privateFile(binary)) !== pins.sevenZip.binarySha256) fail('C05_PROFILE_BLOCKED');
    const metadata = JSON.parse(privateFile(path.join(packageRoot, 'package.json')).toString('utf8'));
    if (metadata.name !== pins.candidate.name || metadata.version !== pins.candidate.version) fail('C05_PROFILE_BLOCKED');
    fs.accessSync(binary, fs.constants.X_OK);
    // The pinned, self-contained Node-native entry uses built-in compression/crypto.
    // This is private experiment loading, never runtime/production dependency resolution.
    const zip = require(candidateEntry);
    zip.configure({ chunkSize: 64 * 1024, useWebWorkers: false });
    return { zip, binary, provenance: { node: process.version,
      nodeExecutableSha256: sha256(fs.readFileSync(process.execPath)), candidate: pins.candidate,
      sevenZip: pins.sevenZip, webWorkers: false, entry: pins.candidate.entry,
      qualification: 'Ubuntu x64 candidate probe only; not production adoption or full CI' } };
  } catch (_) { fail('C05_PROFILE_BLOCKED'); }
}

module.exports = { sha256, artifactTree, loadArtifacts };

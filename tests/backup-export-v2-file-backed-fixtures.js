'use strict';

// Shared fixture helpers for the Blue Whale BW-03 selective v2 file-backed export tests.
//
// Owned by the test-split lane; production behavior is never defined here. Every helper returns
// fresh, isolated state so the happy-path and safety suites can run independently without
// cross-file mutable fixture dependencies.

const fs = require('fs');
const os = require('os');
const path = require('path');

const tempRoots = [];

// Create a unique private scratch root and register it for afterEach cleanup.
function tempDir() {
  const root = path.join(os.tmpdir(), 'backup-export-v2-file-backed-');
  const dir = fs.mkdtempSync(root);
  tempRoots.push(dir);
  return dir;
}

// Remove every temp root created through tempDir(). Used by afterEach in both suites.
function cleanupTempRoots() {
  while (tempRoots.length) {
    fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
  }
}

function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

// Fresh private child directories for an export: output parent deliberately distinct from the
// private scratch subdirectory production creates exclusively. The scratchDir is a child of its
// own fresh output parent so the export's exclusive-create rule never collides with a reused path.
//
// Both parents are created here because production's exclusive scratch creation
// (ensureExportScratchDir) intentionally uses a non-recursive mkdir that must fail if the parent
// is missing. Tests must supply a fresh, private parent rather than planting the scratch path.
function archivePaths(root) {
  const outputParent = path.join(root, 'output');
  const scratchParent = path.join(root, 'scratch');
  fs.mkdirSync(outputParent, { recursive: true });
  fs.mkdirSync(scratchParent, { recursive: true });
  return {
    tmpPath: path.join(outputParent, 'out.zip.tmp'),
    destPath: path.join(outputParent, 'out.zip'),
    scratchDir: path.join(scratchParent, 'out.d')
  };
}

const CONFIRMED_ROW = JSON.stringify({ image: '/frames/c1.jpg', resident_sighted: true, resident_confirmed: true });
const CANDIDATE_ROW = JSON.stringify({ image: '/frames/p1.jpg', resident_sighted: true });

// Shared registry fixture. Returned as a fresh object each call so tests that spread or mutate
// registry entries cannot leak state between cases or across files.
function makeRegistry() {
  return {
    default_terrarium: 'primary',
    terrariums: [
      {
        id: 'primary',
        name: 'Primary Habitat',
        role: 'animal',
        has_camera: true,
        has_sensors: true,
        custom_notes: 'Prose mentioning secondary habitat'
      },
      {
        id: 'secondary',
        name: 'Secondary Habitat',
        role: 'animal',
        has_camera: false,
        has_sensors: false
      }
    ]
  };
}

module.exports = {
  tempDir,
  cleanupTempRoots,
  writeFile,
  archivePaths,
  makeRegistry,
  CONFIRMED_ROW,
  CANDIDATE_ROW
};

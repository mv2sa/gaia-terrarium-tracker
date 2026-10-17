'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIRMED_ROW = JSON.stringify({ image: '/frames/c1.jpg', resident_sighted: true, resident_confirmed: true });
const CANDIDATE_ROW = JSON.stringify({ image: '/frames/p1.jpg', resident_sighted: true });

const registry = Object.freeze({
  default_terrarium: 'primary',
  terrariums: Object.freeze([
    Object.freeze({ id: 'primary', name: 'Primary Enclosure', role: 'animal', has_camera: true, has_sensors: true }),
    Object.freeze({ id: 'secondary', name: 'Secondary Enclosure', role: 'plant', has_camera: false, has_sensors: false })
  ])
});

function createTempDirManager(prefix = 'backup-selective-dataset-') {
  const tempRoots = [];
  function tempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }
  function cleanup() {
    while (tempRoots.length) {
      try {
        fs.rmSync(tempRoots.pop(), { recursive: true, force: true });
      } catch (_) {}
    }
  }
  return { tempDir, cleanup };
}

function writeFile(filePath, content = 'x') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

module.exports = {
  CONFIRMED_ROW,
  CANDIDATE_ROW,
  registry,
  createTempDirManager,
  writeFile
};

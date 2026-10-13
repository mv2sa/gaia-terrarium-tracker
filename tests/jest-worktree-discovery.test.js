'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const projectPackage = require('../package.json');
const projectJest = projectPackage.jest;

const jestBin = require.resolve('jest/bin/jest');
let fixtureRoot;

function writeJestConfig(rootDir) {
  const slimTestPattern = projectJest.testPathIgnorePatterns.find(pattern => pattern.includes('.slim'));
  const configPath = path.join(rootDir, 'jest.config.cjs');
  fs.writeFileSync(configPath, `module.exports = ${JSON.stringify({
    rootDir,
    testEnvironment: 'node',
    testMatch: ['**/*.test.js'],
    testPathIgnorePatterns: [slimTestPattern],
    modulePathIgnorePatterns: projectJest.modulePathIgnorePatterns,
    cacheDirectory: path.join(rootDir, '.jest-cache')
  }, null, 2)};\n`);
  return configPath;
}

function runJest(rootDir, args) {
  const configPath = writeJestConfig(rootDir);
  return spawnSync(process.execPath, [jestBin, '--config', configPath, ...args], {
    cwd: rootDir,
    encoding: 'utf8',
    timeout: 30000
  });
}

beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jest-worktree-discovery-'));
});

afterEach(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

test('root-relative .slim ignores isolate parent discovery without self-excluding a nested lane', () => {
  expect(projectJest.testPathIgnorePatterns).toContain('<rootDir>/.slim/');
  expect(projectJest.modulePathIgnorePatterns).toEqual(['<rootDir>/.slim/']);
  const laneRoot = path.join(fixtureRoot, '.slim', 'worktrees', 'lane-a');
  fs.mkdirSync(laneRoot, { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'package.json'), JSON.stringify({ name: projectPackage.name }));
  fs.writeFileSync(path.join(laneRoot, 'package.json'), JSON.stringify({ name: projectPackage.name }));
  fs.writeFileSync(path.join(fixtureRoot, 'parent.test.js'), "test('parent', () => expect(true).toBe(true));\n");
  fs.writeFileSync(path.join(laneRoot, 'lane.test.js'), "test('lane', () => expect(true).toBe(true));\n");

  const parent = runJest(fixtureRoot, ['--listTests', '--runInBand']);
  expect(parent.status).toBe(0);
  expect(`${parent.stdout}\n${parent.stderr}`)
    .not.toMatch(/Haste module naming collision|Duplicate module/);
  expect(parent.stdout.trim().split(/\r?\n/)).toEqual([path.join(fixtureRoot, 'parent.test.js')]);

  const laneList = runJest(laneRoot, ['--listTests', '--runInBand']);
  expect(laneList.status).toBe(0);
  expect(laneList.stdout).toContain(path.join(laneRoot, 'lane.test.js'));

  const laneRun = runJest(laneRoot, ['--runInBand']);
  expect(laneRun.status).toBe(0);
  expect(`${laneRun.stdout}\n${laneRun.stderr}`).toMatch(/1 passed/);
  expect(JSON.parse(fs.readFileSync(path.join(laneRoot, 'package.json'), 'utf8')).name)
    .toBe(projectPackage.name);
}, 60000);

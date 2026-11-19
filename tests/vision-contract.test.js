'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { createTimelapseQualityRunner } = require('../lib/timelapse-quality-runner');

function worker(input) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-B', '-m', 'vision.timelapse_quality'], { cwd: path.join(__dirname, '..') });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('retained Python worker streams unavailable frames without private paths', async () => {
  const result = await worker(JSON.stringify({ id: '1', path: '/synthetic-missing/frame.jpg' }) + '\n');
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ id: '1', status: 'unavailable', reason: 'file_unavailable',
    metrics: null, out_of_focus: null });
  expect(result.stdout + result.stderr).not.toContain('/synthetic-missing');
});

test('malformed protocol fails closed while clean EOF exits successfully', async () => {
  expect(await worker('{}\n')).toMatchObject({ code: 2, stdout: '' });
  expect(await worker('')).toMatchObject({ code: 0, stdout: '' });
});

test('the real worker measures only the descriptor matching the Node snapshot', async () => {
  const rootDir = path.join(__dirname, '..');
  const photo = path.join(rootDir, 'vision/fixtures/mind-eye-neutral/frame-001.png');
  const different = path.join(rootDir, 'vision/fixtures/mind-eye-neutral/frame-002.png');
  function identity(filename) {
    const stat = fs.lstatSync(filename, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }
  const { scanFrameQuality } = createTimelapseQualityRunner({ spawn, rootDir });
  const onResult = jest.fn();
  await scanFrameQuality({ frames: [photo, different],
    expectedIdentities: new Map([[photo, identity(photo)], [different, identity(photo)]]), onResult });
  expect(onResult.mock.calls.map(([result]) => [result.status, result.reason])).toEqual([
    ['measured', null], ['unavailable', 'file_changed']
  ]);
});

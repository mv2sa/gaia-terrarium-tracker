'use strict';

const path = require('path');
const { createDemoCameraHistory } = require('../../lib/arcadia/demo-camera-history');
const { buildFixedScenario, materializeToTempWorkspace, installOutboundTripwire } = require('./support');

describe('read-only demo camera history adapter', () => {
  const date = '2026-06-18';
  const terrariumId = 'demo-arcadia';
  const scope = { demo: true, terrariumId, observationsDir: '/sandbox/observations' };
  const row = { demo: true, state: 'camera_frame', image_time: `${date}T12:00:00-07:00`, image: 'demo://assets/arcadia-overview-day' };
  let fs, assertWorkspaceGeneration, reader;
  beforeEach(() => {
    fs = { readFileSync: jest.fn(() => JSON.stringify(row)) };
    assertWorkspaceGeneration = jest.fn();
    reader = createDemoCameraHistory({ fs, path, assertWorkspaceGeneration });
  });
  test('returns verified committed frame references in the live enumerator shape without writes', () => {
    expect(reader.demoCameraFramesForDate(scope, date)).toEqual([
      { path: row.image, mtime: new Date(row.image_time) }
    ]);
    expect(assertWorkspaceGeneration).toHaveBeenCalledWith(scope);
    expect(fs.readFileSync).toHaveBeenCalledWith('/sandbox/observations/2026-06-18-observations.jsonl', 'utf8');
  });
  test('plugs directly into retained observations without invoking the real enumerator', () => {
    const { createObservationsService } = require('../../lib/services/observations');
    const cameraFramesForDate = jest.fn(() => { throw new Error('real camera must not run'); });
    const observations = createObservationsService({
      fs: { ...fs, existsSync: () => false }, path, pathInsideDir: () => true,
      demoCameraFramesForDate: reader.demoCameraFramesForDate, cameraFramesForDate,
      timelapseImageUrl: () => '/api/images/timelapse/demo-asset/arcadia-overview-day'
    });
    expect(observations.listObservations(scope, date).body).toEqual([{
      type: 'camera_frame', image: row.image,
      image_url: '/api/images/timelapse/demo-asset/arcadia-overview-day',
      image_time: new Date(row.image_time).toISOString()
    }]);
    expect(cameraFramesForDate).not.toHaveBeenCalled();
  });
  test.each([undefined, { ...scope, demo: false }, { ...scope, terrariumId: null }, { ...scope, terrariumId: '' }])('fails closed before filesystem access for invalid scope %p', tPaths => {
    expect(() => reader.demoCameraFramesForDate(tPaths, date)).toThrow('Demo camera scope required.');
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });
  test.each([null, '../secret', ''])('rejects invalid date %p', invalid => {
    expect(() => reader.demoCameraFramesForDate(scope, invalid)).toThrow('Invalid demo camera date.');
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });
  test('missing history is empty; unreadable or stale history is not an empty success', () => {
    fs.readFileSync.mockImplementation(() => { throw Object.assign(new Error('private'), { code: 'ENOENT' }); });
    expect(reader.demoCameraFramesForDate(scope, date)).toEqual([]);
    fs.readFileSync.mockImplementation(() => { throw Object.assign(new Error('private'), { code: 'EACCES' }); });
    expect(() => reader.demoCameraFramesForDate(scope, date)).toThrow('Demo camera history unavailable.');
    fs.readFileSync.mockClear();
    assertWorkspaceGeneration.mockImplementation(() => { throw new Error('stale workspace'); });
    expect(() => reader.demoCameraFramesForDate(scope, date)).toThrow('stale workspace');
    expect(fs.readFileSync).not.toHaveBeenCalled();
  });
  test('ignores malformed, manual, uploaded, non-demo and unresolvable asset rows', () => {
    fs.readFileSync.mockReturnValue(['', 'malformed', 'null', ...[
      {}, { ...row, demo: false }, { ...row, state: 'caretaker_note' }, { ...row, image_time: null }, { ...row, image_time: 'invalid' },
      { ...row, image: '/real/photo.jpg' }, { ...row, image: 'demo://assets/unknown' }, row
    ].map(JSON.stringify)].join('\n'));
    expect(reader.demoCameraFramesForDate(scope, date)).toHaveLength(1);
  });
  test('materialized raw frames feed the adapter without live network or camera access', () => {
    const tripwire = installOutboundTripwire();
    const scenario = buildFixedScenario({ anchorDate: date });
    const workspace = materializeToTempWorkspace(scenario);
    try {
      const adapter = createDemoCameraHistory({ fs: require('fs'), path, assertWorkspaceGeneration });
      const frames = adapter.demoCameraFramesForDate({ ...scope, observationsDir: workspace.paths.observationsDir }, date);
      expect(frames.length).toBeGreaterThanOrEqual(8);
      expect(frames.every(frame => frame.path.startsWith('demo://assets/') && frame.mtime instanceof Date && Number.isFinite(frame.mtime.getTime()))).toBe(true);
      tripwire.assertNoOutboundCalls();
    } finally { workspace.cleanup(); tripwire.restore(); }
  });
});

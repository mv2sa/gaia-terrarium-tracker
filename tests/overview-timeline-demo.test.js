'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createOverviewTimelineDemo } = require('../lib/overview-timeline-demo');
const { createMediaOriginals } = require('../lib/media-originals');
const { listRequiredAssetIds } = require('../lib/arcadia/asset-resolver');
const collect = async iterable => { const rows = []; for await (const row of iterable) rows.push(row); return rows; };

describe('composed bounded demo evidence adapters', () => {
  let root, context, demo, assetId;
  function write(dir, name, rows) { fs.writeFileSync(path.join(root, dir, name), rows.map(row => JSON.stringify(row)).join('\n')); }
  const frame = (asset, at = '2026-09-07T12:00:00Z') => ({ demo: true, state: 'camera_frame', image: `demo://assets/${asset}`, image_time: at });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'overview-demo-'));
    for (const dir of ['observations', 'sensors']) fs.mkdirSync(path.join(root, dir));
    context = { id: 'demo-fixture', tPaths: { observationsDir: path.join(root, 'observations'), sensorsDir: path.join(root, 'sensors') } };
    demo = createOverviewTimelineDemo({ fs, path, originals: createMediaOriginals({ fs, path }), now: () => 1 });
    assetId = listRequiredAssetIds()[0];
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  test('missing demo evidence remains missing; invalid source never falls back', async () => {
    expect(await demo.latest(context)).toEqual({ status: 'missing' });
    await expect(demo.sensors(context)).rejects.toThrow(/Demo sensors unavailable/);
    expect(() => demo.asset(context, { relativePath: 'unknown', identity: { mtimeMs: 0 } })).toThrow(/Demo asset unavailable/);
    write('observations', '2026-09-07-observations.jsonl', [frame('unknown-asset')]);
    await expect(collect(demo.frames(context))).rejects.toThrow(/Demo asset unavailable/);
  });
  test('filters date and malformed/non-demo rows and retains distinct frame identities', async () => {
    write('observations', '2026-09-06-observations.jsonl', [frame(assetId)]);
    write('observations', '2026-09-08-observations.jsonl', [frame(assetId)]);
    write('observations', '2026-09-07-observations.jsonl', [
      { ...frame(assetId), demo: false }, { ...frame(assetId), state: 'not-a-frame' },
      { ...frame(assetId), image: '/real/private.jpg' }, frame(assetId, 'bad-time'),
      frame(assetId), frame(assetId, '2026-09-07T14:00:00Z'), frame(assetId, '2026-09-07T13:00:00Z')
    ]);
    const scoped = { ...context, query: { start: '2026-09-07', end: '2026-09-07' } };
    const rows = await collect(demo.frames(scoped)); expect(rows).toHaveLength(3);
    expect(new Set(rows.map(row => row.relativePath)).size).toBe(3);
    expect((await demo.latest(scoped)).at).toBe('2026-09-07T14:00:00Z');
    const resolved = demo.asset(context, { relativePath: rows[0].relativePath, identity: rows[0].identity });
    expect(resolved.buffer.length).toBe(rows[0].identity.size); expect(resolved.sha256).toBe(rows[0].identity.sha256);
    expect(resolved.mtimeMs).toBe(rows[0].mtimeMs);
  });
  test('latest synthetic sensor row is adapted to v2 without real Pi access', async () => {
    write('sensors', 'ignored.txt', [{ private: true }]);
    write('sensors', 'history.jsonl', [
      { timestamp: '2026-09-07T12:00:00Z', probes: { canopy: { temp_c: 2, humidity_pct: 3 } } },
      { timestamp: '2026-09-07T14:00:00Z', probes: { canopy: { temp_c: 0, humidity_pct: 0 } } },
      { timestamp: '2026-09-07T13:00:00Z', probes: { canopy: { temp_c: 1, humidity_pct: 1 } } }
    ]);
    const result = await demo.sensors(context);
    expect(result.contract_version).toBe('sensor-telemetry-v2'); expect(result.timestamp).toBe('2026-09-07T14:00:00Z');
    expect(Object.values(result.readings)[0]).toEqual({ temp_c: 0, humidity_pct: 0 });
  });
});

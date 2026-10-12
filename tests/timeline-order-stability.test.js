'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const { createTimelineSources } = require('../lib/timeline-sources');
const { createTimelineIndex } = require('../lib/timeline-index');

describe('timeline tie order survives workspace reconstruction', () => {
  let root, index;
  const at = '2026-09-07T12:00:00Z';
  const query = { start: '2026-09-07', end: '2026-09-07', types: ['camera', 'upload', 'note'], undated: true, limit: 1 };
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'timeline-order-')); });
  afterEach(() => { index?.close(); fs.rmSync(root, { recursive: true, force: true }); });

  function workspace(generation) {
    const directory = path.join(root, `workspace-${generation}`);
    const photosDir = path.join(directory, 'photos'), observationsDir = path.join(directory, 'observations');
    fs.mkdirSync(photosDir, { recursive: true }); fs.mkdirSync(observationsDir);
    for (const name of ['first.jpg', 'second.jpg']) fs.writeFileSync(path.join(photosDir, name), 'same source pixels');
    const rows = ['earlier revision', 'current revision'].map(note => ({ type: 'caretaker_note', note, timestamp: at }));
    fs.writeFileSync(path.join(observationsDir, '2026-09-07-observations.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    return { key: 'demo:trusted-workspace', generation, terrariumId: 'arbitrary-enclosure',
      tPaths: { demo: true, photosDir, observationsDir, terrarium: { id: 'arbitrary-enclosure' } } };
  }
  async function ready(scope) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const result = index.ensureSnapshot(scope, query);
      if (result.status !== 202) { expect(result.status).toBe(200); return result; }
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    throw new Error('Snapshot did not settle');
  }
  function pages(scope, first) {
    const rows = [];
    let page = first;
    for (;;) {
      rows.push(...page.body.items);
      if (!page.body.next_cursor) return rows;
      page = index.readPage(scope, page.body.next_cursor, query);
      expect(page.status).toBe(200);
    }
  }

  test('SQLite keyset ties retain logical photo/revision order while IDs and cursors remain generation-bound', async () => {
    let scope = workspace(1);
    const frames = ['asset-amber', 'asset-fern'].map((asset, position) => ({ relativePath: `${asset}/2026-09-07-${position + 1}`,
      filename: `2026-09-07-${position + 1}`, at, mtimeMs: 100,
      identity: { sha256: String(position + 1).repeat(64), ino: position + 10, size: 18 } }));
    let currentFrames = frames;
    const sources = createTimelineSources({ fs, path, timezone: 'UTC',
      readDemoFrames: async function* () { yield* currentFrames; },
      readCameraFrames: () => { throw new Error('No real fallback'); },
      makeMedia: (_scope, reference) => ({ original_url: `/opaque/${reference.relativePath.split('/')[0]}` }) });
    const cacheRoot = path.join(root, 'index'); fs.mkdirSync(cacheRoot, { mode: 0o700 });
    index = createTimelineIndex({ fs, path, Database, cacheRoot,
      sourceReaders: Object.fromEntries(['camera', 'upload', 'note'].map(type => [type, (_scope, options) => sources[type](scope, options)])) });
    const first = await ready(scope), before = pages(scope, first);
    expect(before).toHaveLength(6);
    expect(before.filter(row => row.type === 'camera').every(row => row.sortTime === 43200)).toBe(true);
    const oldScope = scope, cursor = first.body.next_cursor;
    scope = workspace(2);
    expect(fs.statSync(path.join(scope.tPaths.photosDir, 'first.jpg')).ino)
      .not.toBe(fs.statSync(path.join(oldScope.tPaths.photosDir, 'first.jpg')).ino);
    currentFrames = [...frames].reverse().map(frame => ({ ...frame, identity: { ...frame.identity, ino: frame.identity.ino + 100 } }));
    const after = pages(scope, await ready(scope));
    const logical = rows => rows.map(row => ({ type: row.type, media: row.media, note: row.note, revision: row.revision }));
    expect(logical(after)).toEqual(logical(before));
    expect(after.map(row => row.id)).not.toEqual(before.map(row => row.id));
    for (let position = 0; position < before.length; position++) {
      expect(after[position].id.split(':')[1]).toBe(before[position].id.split(':')[1]);
      expect(after[position].id.split(':')[2]).not.toBe(before[position].id.split(':')[2]);
    }
    expect(index.readPage(oldScope, cursor, query).status).toBe(409);
    expect(index.readPage(scope, cursor, query).status).toBe(409);
    expect(after.filter(row => row.type === 'note')).toEqual(expect.arrayContaining([
      expect.objectContaining({ note: 'earlier revision', revision: { number: 1, current: false } }),
      expect.objectContaining({ note: 'current revision', revision: { number: 2, current: true } })
    ]));
    expect(JSON.stringify(after)).not.toContain(root);
  });
});

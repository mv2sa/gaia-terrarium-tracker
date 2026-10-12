'use strict';

const { parseDemoAssetId, resolveDemoAsset } = require('./asset-resolver');

// Read-only adapter for the demoCameraFramesForDate injection seam. Only authenticated
// demo tPaths may enter; no live camera root, provider or default registry resolver.
function createDemoCameraHistory({ fs, path, assertWorkspaceGeneration }) {
  function demoCameraFramesForDate(tPaths, date) {
    if (!tPaths || tPaths.demo !== true || typeof tPaths.terrariumId !== 'string' || !tPaths.terrariumId) {
      throw Object.assign(new Error('Demo camera scope required.'), { code: 'ARCADIA_SCOPE_REQUIRED' });
    }
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw Object.assign(new Error('Invalid demo camera date.'), { code: 'ARCADIA_INVALID_DATE' });
    }
    assertWorkspaceGeneration(tPaths);
    let text;
    try { text = fs.readFileSync(path.join(tPaths.observationsDir, `${date}-observations.jsonl`), 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      throw Object.assign(new Error('Demo camera history unavailable.'), { code: 'ARCADIA_HISTORY_UNAVAILABLE' });
    }
    const frames = [];
    for (const line of text.split('\n')) {
      let row;
      try { row = JSON.parse(line); } catch (_) { continue; }
      if (!row || row.demo !== true || row.state !== 'camera_frame' || typeof row.image_time !== 'string') continue;
      const mtime = new Date(row.image_time);
      if (!Number.isFinite(mtime.getTime())) continue;
      const assetId = parseDemoAssetId(row.image);
      if (!assetId) continue;
      const asset = resolveDemoAsset(row.image);
      if (!asset.ok) continue;
      frames.push({ path: row.image, mtime });
    }
    return frames;
  }
  return { demoCameraFramesForDate };
}

module.exports = { createDemoCameraHistory };

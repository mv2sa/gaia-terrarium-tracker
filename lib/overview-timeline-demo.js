'use strict';

const { createSourceLogs } = require('./timeline-source-logs');
const { sourceLimits, createBudget } = require('./timeline-source-common');
const { resolveDemoAsset, parseDemoAssetId } = require('./arcadia/asset-resolver');
const { adaptLatestToV2 } = require('./sensor-series-adapters');

function createOverviewTimelineDemo({ fs, path, originals, now }) {
  const bounds = sourceLimits(), logs = createSourceLogs({ fs, path, openOriginal: originals, limits: bounds });
  function asset(_, reference) {
    const result = resolveDemoAsset(`demo://assets/${reference.relativePath.split('/')[0]}`);
    if (!result.ok) throw new Error('Demo asset unavailable');
    return { buffer: result.buffer, sha256: result.manifestEntry.sha256, mtimeMs: reference.identity.mtimeMs };
  }
  async function* frames(context) {
    const spend = createBudget(bounds, now, context.signal);
    for await (const file of logs.files(context.tPaths.observationsDir, logs.logName, spend)) {
      const date = file.name.slice(0, 10);
      if (context.query && (date < context.query.start || date > context.query.end)) continue;
      for await (const { row, line } of logs.rows(context.tPaths.observationsDir, file, spend)) {
        if (row.demo !== true || row.state !== 'camera_frame') continue;
        const id = parseDemoAssetId(row.image), ms = Date.parse(row.image_time);
        if (!id || !Number.isFinite(ms)) continue;
        const resolved = resolveDemoAsset(row.image);
        if (!resolved.ok) throw new Error('Demo asset unavailable');
        const filename = `${date}-${line}`;
        yield { relativePath: `${id}/${filename}`, filename, at: row.image_time, mtimeMs: ms,
          identity: { sha256: resolved.manifestEntry.sha256, size: resolved.buffer.length, mtimeMs: ms } };
      }
    }
  }
  async function latest(context) {
    let latest;
    for await (const frame of frames(context)) if (!latest || frame.mtimeMs > latest.mtimeMs) latest = frame;
    return latest ? { status: 'available', ...latest } : { status: 'missing' };
  }
  async function sensors(context) {
    const spend = createBudget(bounds, now);
    let latest;
    for await (const file of logs.files(context.tPaths.sensorsDir, name => name.endsWith('.jsonl'), spend)) {
      for await (const { row } of logs.rows(context.tPaths.sensorsDir, file, spend)) {
        if (!latest || Date.parse(row.timestamp) > Date.parse(latest.timestamp)) latest = row;
      }
    }
    if (!latest) throw new Error('Demo sensors unavailable');
    return adaptLatestToV2(latest, { terrariumId: context.id, allowLegacy: true });
  }
  return { asset, frames, latest, sensors };
}
module.exports = { createOverviewTimelineDemo };

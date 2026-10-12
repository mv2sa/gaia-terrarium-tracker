'use strict';

const Database = require('better-sqlite3');

const TWO_YEARS_MS = 2 * 365 * 24 * 60 * 60 * 1000;

function initializeMediaQualityStorage({ fs, path, dbPath }) {
  if (typeof dbPath !== 'string' || !path.isAbsolute(dbPath) || path.resolve(dbPath) !== dbPath) {
    throw new TypeError('An absolute, resolved database path is required for media quality cache.');
  }

  // Dedicated private root, single writer. Unknown neighbours, group/other access, or a symlinked
  // root are refused rather than silently trusted for a cache the app writes real image metrics to.
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || (dirStat.mode & 0o077) !== 0) {
    throw new Error('Media quality cache root must be a private, non-symlinked directory.');
  }
  // Pre-create the database owner-only so SQLite derives the same mode for its WAL/SHM siblings,
  // matching the other private cache stores. An existing file must already be regular.
  if (fs.existsSync(dbPath)) {
    const fileStat = fs.lstatSync(dbPath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new Error('Media quality cache database must be a regular file.');
    }
  } else {
    const fd = fs.openSync(dbPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR |
      fs.constants.O_NOFOLLOW, 0o600);
    fs.closeSync(fd);
  }
  if ((fs.lstatSync(dbPath).mode & 0o777) !== 0o600) {
    throw new Error('Media quality cache database must be owner-only.');
  }
}

function initializeMediaQualityDatabase(DatabaseConstructor, dbPath) {
  const db = new DatabaseConstructor(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS media_frame_quality (
      terrarium_id TEXT NOT NULL,
      photo_path TEXT NOT NULL,
      identity TEXT NOT NULL,
      brightness_mean REAL NOT NULL,
      focus_score REAL NOT NULL,
      detail_score REAL NOT NULL,
      saturation_mean REAL NOT NULL,
      underexposed_pct REAL NOT NULL,
      condensation_pct REAL NOT NULL,
      out_of_focus INTEGER NOT NULL,
      profile_id TEXT NOT NULL,
      measured_at INTEGER NOT NULL,
      PRIMARY KEY (terrarium_id, photo_path)
    );
    CREATE INDEX IF NOT EXISTS idx_media_frame_quality_lookup
      ON media_frame_quality (terrarium_id, photo_path, identity);
    CREATE INDEX IF NOT EXISTS idx_media_frame_quality_measured_at
      ON media_frame_quality (measured_at);
  `);

  const columns = new Set(db.pragma('table_info(media_frame_quality)').map(col => col.name));
  if (!columns.has('brightness_mean')) {
    db.exec('ALTER TABLE media_frame_quality ADD COLUMN brightness_mean REAL NOT NULL DEFAULT 0');
  }
  if (!columns.has('detail_score')) {
    db.exec('ALTER TABLE media_frame_quality ADD COLUMN detail_score REAL NOT NULL DEFAULT 0');
  }
  if (!columns.has('saturation_mean')) {
    db.exec('ALTER TABLE media_frame_quality ADD COLUMN saturation_mean REAL NOT NULL DEFAULT 0');
  }
  return db;
}

function createMediaQualityCache({
  fs,
  path,
  dbPath,
  DatabaseConstructor = Database,
  profileId = 'bounded-inter-area-1920-v4',
  now = Date.now,
  ttlMs = TWO_YEARS_MS
}) {
  initializeMediaQualityStorage({ fs, path, dbPath });
  const db = initializeMediaQualityDatabase(DatabaseConstructor, dbPath);

  const selectStmt = db.prepare(`
    SELECT identity, brightness_mean, focus_score, detail_score, saturation_mean, underexposed_pct, condensation_pct, out_of_focus, profile_id, measured_at
    FROM media_frame_quality
    WHERE terrarium_id = ? AND photo_path = ?
  `);

  const upsertStmt = db.prepare(`
    INSERT INTO media_frame_quality (
      terrarium_id, photo_path, identity, brightness_mean, focus_score, detail_score, saturation_mean, underexposed_pct, condensation_pct, out_of_focus, profile_id, measured_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(terrarium_id, photo_path) DO UPDATE SET
      identity = excluded.identity,
      brightness_mean = excluded.brightness_mean,
      focus_score = excluded.focus_score,
      detail_score = excluded.detail_score,
      saturation_mean = excluded.saturation_mean,
      underexposed_pct = excluded.underexposed_pct,
      condensation_pct = excluded.condensation_pct,
      out_of_focus = excluded.out_of_focus,
      profile_id = excluded.profile_id,
      measured_at = excluded.measured_at
  `);

  const pruneStmt = db.prepare(`
    DELETE FROM media_frame_quality
    WHERE measured_at < ?
  `);

  function prune(currentTime = now()) {
    const cutoff = currentTime - ttlMs;
    return pruneStmt.run(cutoff).changes;
  }

  function get(terrariumId, photoPath, identity) {
    if (!terrariumId || !photoPath || !identity) return null;
    const row = selectStmt.get(terrariumId, photoPath);
    if (!row) return null;
    if (row.identity !== identity || row.profile_id !== profileId) return null;
    if (now() - row.measured_at >= ttlMs) return null;
    return {
      metrics: {
        brightness_mean: row.brightness_mean,
        condensation_pct: row.condensation_pct,
        detail_score: row.detail_score,
        focus_score: row.focus_score,
        saturation_mean: row.saturation_mean,
        underexposed_pixel_pct: row.underexposed_pct
      },
      out_of_focus: Boolean(row.out_of_focus)
    };
  }

  function getBatch(terrariumId, entries) {
    const hits = new Map();
    if (!terrariumId || !Array.isArray(entries) || entries.length === 0) return hits;
    for (const entry of entries) {
      const result = get(terrariumId, entry.path, entry.identity);
      if (result) {
        hits.set(entry.path, result);
      }
    }
    return hits;
  }

  const putBatchTx = db.transaction((terrariumId, results) => {
    const timestamp = now();
    pruneStmt.run(timestamp - ttlMs);
    for (const item of results) {
      if (!item || !item.path || !item.identity || !item.metrics) continue;
      upsertStmt.run(
        terrariumId,
        item.path,
        item.identity,
        item.metrics.brightness_mean,
        item.metrics.focus_score,
        item.metrics.detail_score,
        item.metrics.saturation_mean,
        item.metrics.underexposed_pixel_pct,
        item.metrics.condensation_pct,
        item.out_of_focus ? 1 : 0,
        profileId,
        timestamp
      );
    }
  });

  function putBatch(terrariumId, results) {
    if (!terrariumId || !Array.isArray(results) || results.length === 0) return;
    putBatchTx(terrariumId, results);
  }

  function close() {
    if (db && db.open) {
      db.close();
    }
  }

  return { get, getBatch, putBatch, prune, close, db };
}

module.exports = { createMediaQualityCache };

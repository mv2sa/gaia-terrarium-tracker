'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { canonicalJson } = require('./db-projection');
const { privateDirectory, assertStrictAncestors } = require('./pilot-file-security');
const { sha256Hex, DOMAIN_HANDOFF, computeAttestationSha256 } = require('./pilot-component-authority-crypto');
const { checkRegularPrivateFile } = require('./pilot-source-allocation');
const { currentProcessIdentity, isKnownDeadOwner } = require('./pilot-component-authority-process');
const { validateAuthoritySchema } = require('./pilot-component-authority-schema');

function fsyncDirectory(dirPath) {
  assertStrictAncestors(dirPath);
  let fd;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function preflightDbFile(resolvedDbPath, isNew = false) {
  assertStrictAncestors(path.dirname(resolvedDbPath));
  if (isNew) {
    if (fs.existsSync(resolvedDbPath)) {
      const err = new Error(`Authority database already exists: ${resolvedDbPath}`);
      err.code = 'AUTHORITY_ALREADY_EXISTS';
      throw err;
    }
  } else {
    // Assert strictly before opening SQLite handle: regular file, mode 0600, nlink 1, UID match, no symlinks
    const stat = checkRegularPrivateFile(resolvedDbPath, 1);
    if (!stat.isFile()) {
      const err = new Error(`Authority database must be a regular file: ${resolvedDbPath}`);
      err.code = 'INVALID_AUTHORITY_DATABASE';
      throw err;
    }
  }
}

function openOrCreateAuthorityDatabase(dbPath, isNew = false) {
  const resolved = path.resolve(dbPath);
  preflightDbFile(resolved, isNew);

  let db;
  try {
    db = new Database(resolved);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = ON');

    if (isNew) {
      fs.chmodSync(resolved, 0o600);
      checkRegularPrivateFile(resolved, 1);
    }
    return db;
  } catch (err) {
    if (db) {
      try { db.close(); } catch (_) {}
    }
    throw err;
  }
}

function initAuthorityDatabase(authorityRoot, { authorityId, keyId, publicKeyPem, publicKeySha256 }) {
  privateDirectory(authorityRoot, true);
  const dbPath = path.join(authorityRoot, 'authority.db');
  let db;

  try {
    db = openOrCreateAuthorityDatabase(dbPath, true);

    db.exec(`
      CREATE TABLE authority_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE authority_head (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        head_sha256 TEXT NOT NULL,
        ordinal TEXT NOT NULL,
        fence_token TEXT NOT NULL,
        epoch TEXT NOT NULL,
        terrarium_id TEXT NOT NULL,
        cut_sha256 TEXT NOT NULL,
        signed_head_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE authority_enrollments (
        terrarium_id TEXT PRIMARY KEY,
        enrollment_sha256 TEXT NOT NULL,
        signed_enrollment_json TEXT NOT NULL,
        allocation_record_json TEXT NOT NULL,
        epoch TEXT NOT NULL,
        db_path TEXT NOT NULL,
        db_dev TEXT NOT NULL,
        db_ino TEXT NOT NULL,
        roots_json TEXT NOT NULL,
        journal_root TEXT NOT NULL,
        seed_sha256 TEXT NOT NULL,
        enrolled_at_ms INTEGER NOT NULL
      );

      CREATE TABLE authority_cuts (
        cut_sha256 TEXT PRIMARY KEY,
        ordinal TEXT NOT NULL,
        terrarium_id TEXT NOT NULL,
        signed_handoff_json TEXT NOT NULL,
        head_sha256 TEXT NOT NULL,
        parent_cut_sha256 TEXT,
        committed_at_ms INTEGER NOT NULL
      );

      CREATE TABLE authority_objects (
        sha256 TEXT PRIMARY KEY,
        rel_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        role TEXT NOT NULL,
        stored_path TEXT NOT NULL,
        retained_at_ms INTEGER NOT NULL
      );

      CREATE TABLE authority_fences (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        fence_token TEXT NOT NULL,
        active_session_id TEXT NOT NULL,
        terrarium_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        owner_boot_id TEXT NOT NULL DEFAULT '',
        owner_start_ticks TEXT NOT NULL DEFAULT '',
        issued_at_ms INTEGER NOT NULL
      );
    `);

    const insertMeta = db.prepare('INSERT INTO authority_meta (key, value) VALUES (?, ?)');
    insertMeta.run('format', 'bw-c20-pilot-component-authority');
    insertMeta.run('version', '1');
    insertMeta.run('authority_id', authorityId);
    insertMeta.run('key_id', keyId);
    insertMeta.run('public_key_pem', publicKeyPem);
    insertMeta.run('public_key_sha256', publicKeySha256);
    insertMeta.run('created_at_iso', new Date().toISOString());

    privateDirectory(path.join(authorityRoot, 'allocations'), true);
    privateDirectory(path.join(authorityRoot, 'retained'), true);
    privateDirectory(path.join(authorityRoot, 'retained', 'candidates'), true);
    privateDirectory(path.join(authorityRoot, 'retained', 'objects'), true);

    fsyncDirectory(authorityRoot);
    return db;
  } catch (err) {
    if (db) {
      try { db.close(); } catch (_) {}
    }
    throw err;
  }
}

function openAuthorityDatabase(authorityRoot) {
  const dbPath = path.join(authorityRoot, 'authority.db');
  const db = openOrCreateAuthorityDatabase(dbPath, false);

  try {
    validateAuthoritySchema(db);
    const integrity = db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') {
      const err = new Error(`Authority database corrupted: ${integrity}`);
      err.code = 'CORRUPT_AUTHORITY_DATABASE';
      throw err;
    }

    const metaRows = db.prepare('SELECT key, value FROM authority_meta').all();
    const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));

    if (meta.format !== 'bw-c20-pilot-component-authority' || meta.version !== '1') {
      const err = new Error('Invalid authority format or version in authority.db');
      err.code = 'INVALID_AUTHORITY_FORMAT';
      throw err;
    }

    return { db, meta };
  } catch (err) {
    db.close();
    throw err;
  }
}

function safeFdRead(fullPath, expectedSize, expectedSha256) {
  assertStrictAncestors(fullPath);
  const fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 50 * 1024 * 1024 ||
        !Number.isSafeInteger(expectedSize) || expectedSize < 0 ||
        (stat.mode & 0o777) !== 0o600 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      const err = new Error(`Insecure file permissions or owner on ${fullPath}`);
      err.code = 'INSECURE_OBJECT_PERMISSIONS';
      throw err;
    }
    if (stat.size !== expectedSize) {
      const err = new Error(`Size mismatch on ${fullPath}: expected ${expectedSize}, got ${stat.size}`);
      err.code = 'OBJECT_SIZE_MISMATCH';
      throw err;
    }
    const buf = Buffer.alloc(stat.size);
    let bytesRead = 0;
    while (bytesRead < stat.size) {
      const n = fs.readSync(fd, buf, bytesRead, stat.size - bytesRead, bytesRead);
      if (n === 0) break;
      bytesRead += n;
    }
    if (bytesRead !== expectedSize) {
      const err = new Error(`Incomplete read on ${fullPath}`);
      err.code = 'OBJECT_SIZE_MISMATCH';
      throw err;
    }
    const actualSha = sha256Hex(buf);
    if (actualSha !== expectedSha256) {
      const err = new Error(`Digest mismatch on ${fullPath}: expected ${expectedSha256}, got ${actualSha}`);
      err.code = 'OBJECT_DIGEST_MISMATCH';
      throw err;
    }
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function writeImmutableFile(destPath, contentBuf, expectedSha256) {
  assertStrictAncestors(path.dirname(destPath));
  privateDirectory(path.dirname(destPath), true);

  let writtenNew = false;
  let fd;
  try {
    fd = fs.openSync(
      destPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0),
      0o600
    );
    writtenNew = true;
    fs.writeSync(fd, contentBuf, 0, contentBuf.length, 0);
    fs.fsyncSync(fd);
  } catch (err) {
    if (err.code === 'EEXIST') {
      // Existing exact immutable object: verify entire metadata and bytes; never overwrite
      safeFdRead(destPath, contentBuf.length, expectedSha256);
      return destPath;
    }
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }

  if (writtenNew) {
    fsyncDirectory(path.dirname(destPath));
    safeFdRead(destPath, contentBuf.length, expectedSha256);
  }

  return destPath;
}

function retainCandidateClosure({ authorityRoot, stagingRoot, candidate, db }) {
  const retainedDir = path.join(authorityRoot, 'retained');
  const candidatesDir = path.join(retainedDir, 'candidates');
  const objectsDir = path.join(retainedDir, 'objects');

  privateDirectory(retainedDir, true);
  privateDirectory(candidatesDir, true);
  privateDirectory(objectsDir, true);

  // 1. Durably retain candidate wire JSON
  const candidateRel = `candidates/cut-${candidate.ordinal}-${candidate.sha256}.json`;
  const candidateDest = path.join(retainedDir, candidateRel);
  const candidateBytes = Buffer.from(canonicalJson(candidate) + '\n', 'utf8');

  writeImmutableFile(candidateDest, candidateBytes, sha256Hex(candidateBytes));

  // 2. Durably retain all new_objects from stagingRoot into immutable retained objects
  const insertObject = db.prepare(`
    INSERT INTO authority_objects (sha256, rel_path, size, role, stored_path, retained_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(sha256) DO NOTHING
  `);

  for (const obj of candidate.new_objects) {
    const srcPath = path.join(stagingRoot, obj.rel_path);
    const objBytes = safeFdRead(srcPath, obj.size, obj.sha256);

    const destRel = path.join('objects', obj.rel_path);
    const destFull = path.join(retainedDir, destRel);

    writeImmutableFile(destFull, objBytes, obj.sha256);
    insertObject.run(obj.sha256, obj.rel_path, obj.size, obj.role, destFull, Date.now());
  }

  return candidateDest;
}

function casCommitHead({
  db,
  terrariumId,
  epoch,
  handoffPayload,
  signedHandoffJson,
  expectedHead
}) {
  if (expectedHead === undefined) {
    const err = new Error('Explicit expectedHead parameter is required for CAS commit (pass null for root cut)');
    err.code = 'CAS_HEAD_CONFLICT';
    throw err;
  }

  const commitTx = db.transaction(() => {
    const currentHeadRow = db.prepare('SELECT * FROM authority_head WHERE id = 1').get();

    if (expectedHead === null) {
      if (currentHeadRow) {
        const err = new Error(`CAS conflict: expected null genesis head, found existing head ${currentHeadRow.head_sha256}`);
        err.code = 'CAS_HEAD_CONFLICT';
        throw err;
      }
      if (handoffPayload.ordinal !== '1') {
        const err = new Error(`Root cut without parent must have ordinal 1, found ${handoffPayload.ordinal}`);
        err.code = 'ORDINAL_SEQUENCE_GAP';
        throw err;
      }
    } else {
      const expectedSha = typeof expectedHead === 'string' ? expectedHead : expectedHead?.headSha256;
      if (!currentHeadRow || currentHeadRow.head_sha256 !== expectedSha) {
        const found = currentHeadRow ? currentHeadRow.head_sha256 : 'none';
        const err = new Error(`CAS conflict: expected head ${expectedSha}, found ${found}`);
        err.code = 'CAS_HEAD_CONFLICT';
        throw err;
      }
      const expectedNextOrdinal = String(BigInt(currentHeadRow.ordinal) + 1n);
      if (handoffPayload.ordinal !== expectedNextOrdinal) {
        const err = new Error(
          `Ordinal sequence gap: expected successor ordinal ${expectedNextOrdinal}, found ${handoffPayload.ordinal}`
        );
        err.code = 'ORDINAL_SEQUENCE_GAP';
        throw err;
      }
    }

    if (handoffPayload.parentCutSha256) {
      if (!currentHeadRow || currentHeadRow.cut_sha256 !== handoffPayload.parentCutSha256) {
        const err = new Error(
          `Parent cut linkage broken: expected current cut ${handoffPayload.parentCutSha256}, found ${currentHeadRow?.cut_sha256}`
        );
        err.code = 'PARENT_CUT_MISMATCH';
        throw err;
      }
    } else {
      if (currentHeadRow) {
        const err = new Error('Root cut handoff without parent cut cannot be committed onto non-empty head');
        err.code = 'CAS_HEAD_CONFLICT';
        throw err;
      }
    }

    const headSha256 = computeAttestationSha256(DOMAIN_HANDOFF, handoffPayload);
    const nowMs = Date.now();
    const fenceToken = currentHeadRow ? currentHeadRow.fence_token : crypto.randomUUID();

    db.prepare(`
      INSERT INTO authority_head (id, head_sha256, ordinal, fence_token, epoch, terrarium_id, cut_sha256, signed_head_json, updated_at_ms)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        head_sha256 = excluded.head_sha256,
        ordinal = excluded.ordinal,
        epoch = excluded.epoch,
        terrarium_id = excluded.terrarium_id,
        cut_sha256 = excluded.cut_sha256,
        signed_head_json = excluded.signed_head_json,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      headSha256,
      handoffPayload.ordinal,
      fenceToken,
      epoch,
      terrariumId,
      handoffPayload.cutSha256,
      signedHandoffJson,
      nowMs
    );

    db.prepare(`
      INSERT INTO authority_cuts (cut_sha256, ordinal, terrarium_id, signed_handoff_json, head_sha256, parent_cut_sha256, committed_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      handoffPayload.cutSha256,
      handoffPayload.ordinal,
      terrariumId,
      signedHandoffJson,
      headSha256,
      handoffPayload.parentCutSha256,
      nowMs
    );

    return {
      headSha256,
      ordinal: handoffPayload.ordinal,
      cutSha256: handoffPayload.cutSha256,
      committedAtMs: nowMs
    };
  });

  return commitTx.immediate();
}

function casAcquireSessionFence({ db, terrariumId, expectedHeadSha }) {
  const sessionTx = db.transaction(() => {
    const headRow = db.prepare('SELECT * FROM authority_head WHERE id = 1').get();
    if (!headRow) {
      const err = new Error('Cannot acquire session: authority has no committed head');
      err.code = 'NO_COMMITTED_HEAD';
      throw err;
    }
    if (headRow.terrarium_id !== terrariumId) {
      const err = new Error(`Terrarium mismatch: head is for ${headRow.terrarium_id}, requested ${terrariumId}`);
      err.code = 'TERRARIUM_MISMATCH';
      throw err;
    }
    if (headRow.head_sha256 !== expectedHeadSha) {
      const err = new Error(`Head SHA mismatch: expected ${expectedHeadSha}, current ${headRow.head_sha256}`);
      err.code = 'CAS_HEAD_CONFLICT';
      throw err;
    }

    const currentFence = db.prepare('SELECT * FROM authority_fences WHERE id = 1').get();
    if (currentFence && currentFence.active_session_id) {
      // Positively competing live owner check
      if (!isKnownDeadOwner(currentFence)) {
        const err = new Error(`Concurrent live session active in process PID ${currentFence.pid}`);
        err.code = 'CONCURRENT_SESSION_ACTIVE';
        throw err;
      }
    }

    const fenceToken = crypto.randomUUID();
    const sessionId = `ses_${crypto.randomBytes(16).toString('hex')}`;
    const nowMs = Date.now();
    const owner = currentProcessIdentity();

    db.prepare(`
      INSERT INTO authority_fences (id, fence_token, active_session_id, terrarium_id, pid, owner_boot_id, owner_start_ticks, issued_at_ms)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        fence_token = excluded.fence_token,
        active_session_id = excluded.active_session_id,
        terrarium_id = excluded.terrarium_id,
        pid = excluded.pid,
        owner_boot_id = excluded.owner_boot_id,
        owner_start_ticks = excluded.owner_start_ticks,
        issued_at_ms = excluded.issued_at_ms
    `).run(fenceToken, sessionId, terrariumId, owner.pid, owner.bootId, owner.startTicks, nowMs);

    db.prepare('UPDATE authority_head SET fence_token = ? WHERE id = 1').run(fenceToken);

    return {
      sessionId,
      fenceToken,
      acquiredAtMs: nowMs
    };
  });

  return sessionTx.immediate();
}

function releaseSessionFence({ db, sessionId, fenceToken }) {
  const relTx = db.transaction(() => {
    const row = db.prepare('SELECT * FROM authority_fences WHERE id = 1').get();
    if (row && row.active_session_id === sessionId && row.fence_token === fenceToken) {
      db.prepare(`
        UPDATE authority_fences
        SET active_session_id = '', fence_token = '', pid = 0
        WHERE id = 1
      `).run();
      return true;
    }
    return false;
  });
  return relTx.immediate();
}

function verifySessionFence({ db, sessionId, fenceToken, terrariumId = null }) {
  const row = db.prepare('SELECT * FROM authority_fences WHERE id = 1').get();
  if (!row || !row.active_session_id) {
    const err = new Error('No active component session fence found');
    err.code = 'STALE_SESSION_FENCE';
    throw err;
  }
  if (row.fence_token !== fenceToken || row.active_session_id !== sessionId) {
    const err = new Error('Session fence has been superseded or invalidated');
    err.code = 'STALE_SESSION_FENCE';
    throw err;
  }
  if (terrariumId && row.terrarium_id !== terrariumId) {
    const err = new Error(`Session terrarium mismatch: fence ${row.terrarium_id}, requested ${terrariumId}`);
    err.code = 'SESSION_TERRARIUM_MISMATCH';
    throw err;
  }
  return true;
}

function readCurrentHead(db) {
  const row = db.prepare('SELECT * FROM authority_head WHERE id = 1').get();
  if (!row) return null;
  return {
    headSha256: row.head_sha256,
    ordinal: row.ordinal,
    cutSha256: row.cut_sha256,
    committedAtMs: row.updated_at_ms,
    epoch: row.epoch,
    terrariumId: row.terrarium_id
  };
}

module.exports = {
  initAuthorityDatabase,
  openAuthorityDatabase,
  safeFdRead,
  writeImmutableFile,
  retainCandidateClosure,
  casCommitHead,
  casAcquireSessionFence,
  releaseSessionFence,
  verifySessionFence,
  readCurrentHead
};

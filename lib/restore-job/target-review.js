'use strict';

const { createHash, randomBytes } = require('crypto');
const { sha256Hex } = require('../archive-helper');
const { fsyncDirectory } = require('../atomic-write');
const { renameAt2NoReplaceSync } = require('../backup-retention-fences');

const isLedger = name => /\.jsonl$/i.test(name);
const isBaselineMarkdown = name => /^notes\/[^/]+\/enclosure_baseline\.txt$/.test(name);
// Bound synchronous preimage reads at the per-entry restore limit.
const MAX_TARGET_BYTES = 50 * 1024 * 1024;

// Until an authoritative JSON generation exists, Markdown is the keeper's
// source record. An incoming JSON sibling alone does not make it disposable.
function requiresMarkdownPreimage(name, baselineJsonSnapshots, resumedPaths) {
  if (!isBaselineMarkdown(name)) return false;
  const json = name.replace(/\.txt$/, '.json');
  return baselineJsonSnapshots?.[json]?.exists !== true && !resumedPaths.has(json);
}

// Persistence's beforeWrite callback is synchronous. Compare raw bytes with
// bounded reads; only an absent path is null, never a failed read or a link.
function targetSnapshotSync(fs, target) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  if (!O_NOFOLLOW || !O_NONBLOCK) throw new Error('Safe target read unavailable.');
  let fd;
  try { fd = fs.openSync(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > MAX_TARGET_BYTES) throw new Error('Invalid restore target.');
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(65536);
    for (let offset = 0; offset < before.size;) {
      const size = fs.readSync(fd, chunk, 0, Math.min(chunk.length, before.size - offset), offset);
      if (!size) throw new Error('Incomplete restore target.');
      hash.update(chunk.subarray(0, size));
      offset += size;
    }
    const after = fs.lstatSync(target);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.ctimeMs !== after.ctimeMs) throw new Error('Restore target changed.');
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

// The upload hash binds the source, not the files the keeper agreed to replace. Bind the
// destination evidence separately. Hash-only API confirmations can identify only the original
// review, never a replacement review issued by a second client.
function reviewDigest(job, selective) {
  // Older records can omit an absent retained sibling outside the archive.
  // Its continued absence is checked by assertCarePreimages under the lock.
  const care = Object.entries(job.careFileSnapshots || {}).filter(([name, snapshot]) =>
    snapshot?.exists !== false || Object.hasOwn(job.targetSnapshots, name));
  // Legacy observation preimages are captured at Apply, after the review.
  return sha256Hex(Buffer.from(JSON.stringify([job.id, job.sha256, job.zoneSnapshots,
    job.targetSnapshots, Object.fromEntries(care), job.baselineJsonSnapshots ?? {}, selective ? job.observationBaselines : null])));
}

function hasTargetReview(job, selective = Boolean(job.selectivePlan)) {
  return Boolean(job.targetSnapshots && job.zoneSnapshots && job.reviewId === reviewDigest(job, selective));
}

function bindTargetReview(job, selective) {
  const digest = reviewDigest(job, selective);
  if (!job.reviewId && job.previewedAt == null) job.originalReviewId = digest;
  if (job.reviewId && job.reviewId !== digest) delete job.originalReviewId;
  job.reviewId = digest;
}

function reviewMatches(job, req) {
  const supplied = req.headers?.['x-restore-review'] ?? req.body?.review_id;
  if (supplied !== undefined) return typeof supplied === 'string' && supplied === job.reviewId;
  if (req.headers?.['sec-fetch-mode'] || req.headers?.origin) return false;
  return Boolean(job.originalReviewId && job.originalReviewId === job.reviewId);
}

// A resumed preview may describe checkpoints but must never replace their authorization.
async function reviewInterruptedLogs({ job, preview, source, manifest, notesDir, engine, rewrites }) {
  await engine.reviewRestoreTargets(notesDir, preview, manifest);
  const written = new Set(job.filesWritten);
  for (const file of preview.files) {
    if (!written.has(file.path) || !isLedger(file.path) || file.auth_protected) continue;
    if (file.action === 'write') file.target_unverified = true;
    if (file.target_unverified || !rewrites.length) continue;
    const matches = await engine.restoredFileMatches({ buffer: source, notesDir, manifestPath: file.path,
      legacyPathRewrites: rewrites, strictTarget: true });
    file.ledger = matches ? 'identical' : 'divergent';
  }
}

// Compare raw bytes, never parsed records. Even a malformed suffix belongs to
// the keeper. Only a complete row boundary counts as an append.
async function inspectTarget(fs, target, archive, maxBytes = Infinity) {
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes) throw new Error('Invalid restore target');
    const hash = createHash('sha256');
    const prefix = archive && before.size > archive.size && archive.size > 0;
    const limit = prefix ? archive.size + 1 : before.size;
    let size = 0, lastByte, nextByte;
    if (limit) {
      const stream = fs.createReadStream(target, { fd, autoClose: false, end: limit - 1 });
      for await (const chunk of stream) {
        const count = prefix ? Math.min(archive.size - size, chunk.length) : chunk.length;
        if (count > 0) {
          hash.update(chunk.subarray(0, count));
          lastByte = chunk[count - 1];
        }
        if (count < chunk.length) nextByte = chunk[count];
        size += chunk.length;
      }
    }
    const after = fs.lstatSync(target);
    if (size !== limit || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.ctimeMs !== after.ctimeMs) throw new Error('Restore target changed');
    const digest = hash.digest('hex');
    if (!archive) return { digest };
    const matches = digest === archive.sha256;
    if (matches && size === archive.size) return { digest, ledger: 'identical' };
    const localAppend = prefix && matches && (lastByte === 10 || nextByte === 10);
    return { digest: null, ledger: localAppend ? 'local_append' : 'divergent' };
  } finally {
    fs.closeSync(fd);
  }
}

async function reviewTargets({ fs, notesDir, fileTargetPath, assertNoSymlinkPathComponents, preview, manifest }) {
  const archived = new Map((manifest.files || []).map(item => [item.path, item]));
  const references = new Set(preview.terrariums.filter(item => item.action === 'keep').map(item => item.id));
  const snapshots = {};
  for (const file of preview.files) {
    if (file.action === 'registry_merge' || file.auth_protected) continue;
    const source = archived.get(file.path);
    if (source?.category) file.category = source.category;
    const markdown = isBaselineMarkdown(file.path);
    if (file.action === 'write' && !markdown) {
      snapshots[file.path] = null;
      continue;
    }
    try {
      const target = fileTargetPath(notesDir, file.path);
      assertNoSymlinkPathComponents(notesDir, target);
      // existsSync alone does not distinguish unreadable Markdown from absence.
      if (file.action === 'write') {
        if (targetSnapshotSync(fs, target) !== null) file.target_unverified = true;
        else snapshots[file.path] = null;
        continue;
      }
      const result = await inspectTarget(fs, target, isLedger(file.path) ? source : null, isLedger(file.path) ? Infinity : MAX_TARGET_BYTES);
      snapshots[file.path] = result.digest ?? result.ledger;
      if (result.ledger) file.ledger = result.ledger;
      if (references.has(file.path.split('/')[1]) && result.digest === source?.sha256) {
        file.action = 'keep';
      }
    } catch {
      file.target_unverified = true;
    }
  }
  return snapshots;
}

function ledgerConflict(name, filesWritten = []) {
  return Object.assign(new Error('Restore cannot replace a different local log.'), {
    code: 'RESTORE_CONFLICT', status: 409, fileConflicts: [name], filesWritten: [...filesWritten]
  });
}

// Preflight also protects the legacy two-upload route. A matching unlocked
// file is a no-op, never a reason to replace an inode another writer may use.
async function verifyExistingLedger(fs, file, entry, filesWritten) {
  const expected = entry.sha256 ? entry : { size: entry.buffer.length, sha256: sha256Hex(entry.buffer) };
  const result = await inspectTarget(fs, entry.targetPath, expected).catch(() => null);
  if (result?.ledger !== 'identical') throw ledgerConflict(file.path, filesWritten);
}

function publishAbsent(fs, path, tmp, target, guard, markPublished) {
  try { fs.linkSync(tmp, target); }
  catch (error) {
    if (!['EPERM', 'EXDEV', 'ENOSYS', 'EOPNOTSUPP', 'ENOTSUP', 'EMLINK'].includes(error.code)) throw error;
    if (isLedger(target)) throw Object.assign(new Error('Restore storage must support hard links for new logs.'),
      { code: 'RESTORE_HARD_LINK_REQUIRED' });
    // Ordinary files can also use the existing atomic no-replace rename.
    const fd = fs.openSync(path.dirname(target), fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      guard();
      renameAt2NoReplaceSync({ srcDirFd: fd, dstDirFd: fd, srcLeaf: path.basename(tmp), dstLeaf: path.basename(target) });
      markPublished();
    } finally { fs.closeSync(fd); }
  }
}

// Keep the last preimage/ownership check and live publication synchronous.
// An absent destination can never become an overwrite, even after staging.
async function publishReviewedFile({ fs, path, file, target, write, filesWritten, onPublished, guard, createOnly }) {
  const directory = path.dirname(target);
  const sibling = `.restore-${randomBytes(16).toString('hex')}.tmp`;
  const tmp = path.join(directory, sibling);
  let published = false, failure, retained;
  try {
    await write(tmp);
    guard();
    try {
      if (createOnly) publishAbsent(fs, path, tmp, target, guard, () => { published = true; });
      else fs.renameSync(tmp, target);
    } catch (error) {
      if (error.code === 'EEXIST') throw ledgerConflict(file.path, filesWritten);
      throw error;
    }
    published = true;
    fsyncDirectory(fs, directory);
  } catch (error) { failure = error; }
  try { if (!published || createOnly) fs.unlinkSync(tmp); }
  catch (error) {
    if (error.code !== 'ENOENT') {
      retained = sibling;
      failure ??= error;
    }
  }
  // The link, not the sibling writer's rename or cleanup, publishes the log.
  // Even an interrupted durability barrier must leave a checkpoint.
  if (published) onPublished(retained);
  if (failure) throw failure;
}

// Called only after another exact byte comparison under the apply locks. Never
// delete a name from the journal unless it still aliases this published file.
function settlePublishedLedger(fs, path, target, sibling) {
  const directory = path.dirname(target);
  if (sibling !== undefined) {
    if (typeof sibling !== 'string' || !/^\.restore-[a-f0-9]{32}\.tmp$/.test(sibling)) {
      throw new Error('Invalid ledger cleanup evidence.');
    }
    const tmp = path.join(directory, sibling);
    const live = fs.lstatSync(target);
    try {
      const candidate = fs.lstatSync(tmp);
      if (candidate.isFile() && live.dev === candidate.dev && live.ino === candidate.ino) fs.unlinkSync(tmp);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  fsyncDirectory(fs, directory);
}

module.exports = { reviewTargets, isLedger, verifyExistingLedger, publishReviewedFile, settlePublishedLedger, inspectTarget,
  bindTargetReview, hasTargetReview, reviewMatches, reviewInterruptedLogs, requiresMarkdownPreimage, targetSnapshotSync };

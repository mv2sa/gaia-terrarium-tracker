import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildC14MergeApplyCommand, C14_CONFLICT_REASONS, C14_ERROR_COPY,
  MAX_C14_PREVIEW_BYTES, parseC14MergePreview } from '../../public/app/features/backup-restore/media-merge-contract.js';

const digest = 'a'.repeat(64);
const encode = value => JSON.stringify(value);
function preview() {
  return {
    ok: true, dry_run: true, hashes_verified: true, run_id: 'a'.repeat(32), restore_id: 'b'.repeat(32),
    manifest_sha256: 'c'.repeat(64), plan_sha256: digest, can_apply: true,
    summary: { total_staged_files: 2, total_staged_bytes: 30, exact_match_count: 1, exact_match_bytes: 10,
      identical_mtime_differs_count: 1, to_add_count: 1, to_add_bytes: 20, conflict_count: 0, conflict_bytes: 0 },
    conflicts: [], journal_status: null, journal_plan_sha256: null,
    exact_matches: [{ path: '2026/existing.jpg', size: 10, sha256: digest, mtime_matches: false }],
    to_add: [{ path: '2026/new.jpg', size: 20, sha256: digest, mtime_ns: 1796700000000000000 }],
  };
}
const parse = value => parseC14MergePreview(encode(value));

describe('C14 merge preview contract', () => {
  it('accepts the Python merge-preview canonical full-row shape with nanosecond mtime', () => {
    const output = preview();
    expect(output.to_add[0].mtime_ns).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
    expect(parse(output)).toMatchObject({ state: 'ready', summaryOnly: false });
  });

  it('projects full and summary-only previews into immutable ready views', () => {
    const full = preview();
    const result = parse(full);
    expect(result.state).toBe('ready');
    expect(result.summaryOnly).toBe(false);
    expect(Object.isFrozen(result.summary)).toBe(true);
    expect(result.cliCommand).toBe(buildC14MergeApplyCommand(digest));
    expect(result.handoffNotice).toMatch(/0700.*0600/);
    delete full.exact_matches;
    delete full.to_add;
    expect(parse(full)).toMatchObject({ state: 'ready', summaryOnly: true, planSha256: digest });
  });

  it('groups all conflict reasons and blocks the command', () => {
    const p = preview();
    p.conflicts = Object.keys(C14_CONFLICT_REASONS).map((reason, i) => ({
      path: `2026/10/frame${i}.jpg`, reason, staged_size: 10, staged_sha256: digest,
      target_size: i === 0 ? 11 : i === 1 ? 10 : null,
      target_sha256: i === 1 ? 'b'.repeat(64) : null,
      ...(i === 2 ? { target_type: 'dir' } : {}),
      ...(i === 3 ? { blocked_ancestor: '2026/10' } : {}),
    }));
    p.summary = { ...p.summary, total_staged_files: 4, total_staged_bytes: 40, exact_match_count: 0,
      exact_match_bytes: 0, identical_mtime_differs_count: 0, to_add_count: 0, to_add_bytes: 0,
      conflict_count: 4, conflict_bytes: 40 };
    p.exact_matches = [];
    p.to_add = [];
    p.can_apply = false;
    const result = parse(p);
    expect(result.state).toBe('conflicts');
    expect(result.cliCommand).toBeNull();
    for (const reason of Object.keys(C14_CONFLICT_REASONS)) expect(result.conflictsByReason[reason].count).toBe(1);
    for (const path of ['/etc/passwd', 'C:/file', '../file', 'a/../b', 'a\u0000b', 'a\\b']) {
      p.conflicts[0].path = path;
      expect(() => parse(p)).toThrow();
    }
  });

  it('classifies matching and mismatching journals', () => {
    const p = preview();
    p.journal_status = 'in_progress';
    p.journal_plan_sha256 = digest;
    expect(parse(p).state).toBe('resume');
    p.journal_status = 'completed';
    expect(parse(p)).toMatchObject({ state: 'completed', cliCommand: null });
    p.journal_plan_sha256 = 'b'.repeat(64);
    expect(parse(p)).toMatchObject({ state: 'journal-mismatch', cliCommand: null });
    p.journal_plan_sha256 = null;
    expect(() => parse(p)).toThrow();
  });

  it('rejects contradictory totals, flags, invalid fields and partial arrays', () => {
    for (const mutate of [
      p => { p.can_apply = false; },
      p => { p.summary.total_staged_files++; },
      p => { p.summary.total_staged_bytes++; },
      p => { p.summary.identical_mtime_differs_count = 2; },
      p => { p.summary.to_add_bytes = -1; },
      p => { p.hashes_verified = false; },
      p => { p.run_id = 'A'.repeat(32); },
      p => { p.to_add = []; },
      p => { delete p.to_add; },
      p => { p.exact_matches = [{}]; },
      p => { p.to_add = [{}]; },
      p => { p.to_add[0].path = p.exact_matches[0].path; },
      p => { p.summary.exact_match_bytes++; p.summary.to_add_bytes--; },
      p => { p.summary.identical_mtime_differs_count = 0; },
      p => { p.to_add[0].mtime_ns = -1; },
    ]) {
      const p = preview();
      mutate(p);
      expect(() => parse(p)).toThrow();
    }
  });

  it('rejects conflicts with contradictory shapes, byte totals, or duplicate paths', () => {
    const blocked = () => {
      const p = preview();
      p.can_apply = false;
      p.conflicts = [{ path: '2026/blocked.jpg', reason: 'size_mismatch', staged_size: 5,
        staged_sha256: digest, target_size: 6, target_sha256: null }];
      p.summary.total_staged_files++; p.summary.total_staged_bytes += 5;
      p.summary.conflict_count = 1; p.summary.conflict_bytes = 5;
      return p;
    };
    for (const mutate of [
      p => { p.conflicts[0].path = p.to_add[0].path; },
      p => { p.conflicts[0].path = p.exact_matches[0].path; },
      p => { p.conflicts.push({ ...p.conflicts[0] }); p.summary.conflict_count++; p.summary.conflict_bytes += 5;
        p.summary.total_staged_files++; p.summary.total_staged_bytes += 5; },
      p => { p.conflicts[0].target_size = 5; },
      p => { p.conflicts[0].reason = 'sha256_mismatch'; p.conflicts[0].target_size = 5; },
      p => { p.conflicts[0].reason = 'parent_type_mismatch'; p.conflicts[0].target_size = null; p.conflicts[0].blocked_ancestor = 'other'; },
      p => { p.summary.conflict_bytes++; p.summary.total_staged_bytes++; },
    ]) {
      const p = blocked(); mutate(p); expect(() => parse(p)).toThrow();
    }
    expect(parse(blocked()).state).toBe('conflicts');
  });

  it('limits UTF-8 input and safely handles malformed JSON and CLI errors', () => {
    expect(() => parseC14MergePreview('x'.repeat(MAX_C14_PREVIEW_BYTES + 1))).toThrow('--summary-only');
    expect(() => parseC14MergePreview('é'.repeat(MAX_C14_PREVIEW_BYTES / 2 + 1))).toThrow('--summary-only');
    expect(() => parseC14MergePreview('{')).toThrow('Invalid preview JSON');
    expect(() => parseC14MergePreview(null)).toThrow();
    for (const [code, copy] of Object.entries(C14_ERROR_COPY)) {
      try {
        parse({ ok: false, code });
        throw new Error('Expected an error');
      } catch (error) {
        expect(error).toMatchObject({ code, safeCopy: true, message: copy });
      }
    }
    expect(() => parse({ ok: false, code: '../unsafe' })).toThrow('Invalid merge preview');
  });

  it('constructs only the exact confirmation-bound command', () => {
    expect(buildC14MergeApplyCommand(digest)).toBe(`python3 -m raw_camera_backup merge-apply --scratch <SCRATCH_DIR> --target <TARGET_TIMELAPSE_DIR> --confirm-plan ${digest}`);
    for (const invalid of ['A'.repeat(64), `${digest};id`, '', null]) {
      expect(() => buildC14MergeApplyCommand(invalid)).toThrow();
    }
  });

  it('parses real raw_camera_backup merge-preview stdout (full, summary-only, and conflict)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c17-c14-cli-'));
    fs.chmodSync(root, 0o700);
    try {
      const src = path.join(root, 'src');
      const dest = path.join(root, 'dest');
      const scratch = path.join(root, 'scratch');
      const targetReady = path.join(root, 'target-ready');
      const targetConflict = path.join(root, 'target-conflict');
      for (const dir of [src, dest, scratch, targetReady, targetConflict]) fs.mkdirSync(dir, { mode: 0o700 });
      const dayDir = path.join(src, '2026', '10', '01');
      fs.mkdirSync(dayDir, { recursive: true, mode: 0o700 });
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
      fs.writeFileSync(path.join(dayDir, 'fern_20261001120000.jpg'), jpeg, { mode: 0o600 });
      const runCli = args => execFileSync('/usr/bin/python3', ['-S', '-B', '-m', 'raw_camera_backup', ...args], {
        cwd: process.cwd(), encoding: 'utf8'
      });
      runCli(['backup', '--source-dir', src, '--dest', dest, '--min-free-bytes', '0', '--min-free-inodes', '0']);
      runCli(['restore-stage', '--dest', dest, '--scratch', scratch, '--min-free-bytes', '0', '--min-free-inodes', '0']);
      const fullOut = runCli(['merge-preview', '--scratch', scratch, '--target', targetReady]);
      const parsedFull = parseC14MergePreview(fullOut);
      expect(parsedFull).toMatchObject({ state: 'ready', summaryOnly: false, canApply: true });
      expect(parsedFull.summary.to_add_count).toBe(1);
      expect(parsedFull.cliCommand).toBe(buildC14MergeApplyCommand(parsedFull.planSha256));

      const summaryOut = runCli(['merge-preview', '--scratch', scratch, '--target', targetReady, '--summary-only']);
      const parsedSummary = parseC14MergePreview(summaryOut);
      expect(parsedSummary).toMatchObject({ state: 'ready', summaryOnly: true, planSha256: parsedFull.planSha256 });

      const conflictDay = path.join(targetConflict, '2026', '10', '01');
      fs.mkdirSync(conflictDay, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(conflictDay, 'fern_20261001120000.jpg'), Buffer.from('conflicting-bytes'), { mode: 0o600 });
      const conflictOut = runCli(['merge-preview', '--scratch', scratch, '--target', targetConflict]);
      const parsedConflict = parseC14MergePreview(conflictOut);
      expect(parsedConflict).toMatchObject({ state: 'conflicts', canApply: false, cliCommand: null });
      expect(parsedConflict.conflictsByReason.size_mismatch.count).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

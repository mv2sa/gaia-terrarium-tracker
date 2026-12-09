import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMediaMergeViewController } from '../../public/app/features/backup-restore/media-merge-view.js';

const plan = 'a'.repeat(64);
const base = () => ({
  ok: true, dry_run: true, hashes_verified: true, run_id: '1'.repeat(32), restore_id: '2'.repeat(32),
  manifest_sha256: 'b'.repeat(64), plan_sha256: plan, can_apply: true,
  journal_status: null, journal_plan_sha256: null, conflicts: [],
  summary: { total_staged_files: 3, total_staged_bytes: 30, exact_match_count: 2, exact_match_bytes: 20,
    identical_mtime_differs_count: 1, to_add_count: 1, to_add_bytes: 10, conflict_count: 0, conflict_bytes: 0 }
});
let controller;
function fixture() {
  document.body.innerHTML = '<main></main>';
  const root = document.querySelector('main');
  const toast = vi.fn();
  controller = createMediaMergeViewController({}, { root, document, window, showToast: toast });
  controller.bind();
  const q = selector => root.querySelector(selector);
  const review = data => { q('#c14-merge-json').value = JSON.stringify(data); q('#btn-c14-merge-review').click(); };
  return { root, q, toast, review };
}
afterEach(() => { controller?.dispose(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

describe('offline media merge review', () => {
  it('requires root, document and window', () => {
    for (const capabilities of [{}, { root: document.body }, { root: document.body, document }]) {
      expect(() => createMediaMergeViewController({}, capabilities)).toThrow(TypeError);
    }
  });

  it('reports missing and unreadable files and reads arrayBuffer fallback on review', async () => {
    const f = fixture();
    f.q('#btn-c14-merge-review').click();
    expect(f.q('#c14-merge-error').textContent).toContain('Choose a merge-preview');
    const input = f.q('#c14-merge-file');
    Object.defineProperty(input, 'files', { value: [{ size: 1, text: vi.fn().mockRejectedValue(new Error('read')) }], configurable: true });
    f.q('#btn-c14-merge-review').click();
    await vi.waitFor(() => expect(f.q('#c14-merge-error').textContent).toContain('Could not read'));
    const arrayBuffer = vi.fn().mockResolvedValue(new TextEncoder().encode(JSON.stringify(base())).buffer);
    Object.defineProperty(input, 'files', { value: [{ size: 100, arrayBuffer }], configurable: true });
    f.q('#btn-c14-merge-review').click();
    await vi.waitFor(() => expect(f.q('.c14-merge-banner').dataset.state).toBe('ready'));
    expect(arrayBuffer).toHaveBeenCalledOnce();
  });

  it.each(['false', 'throw'])('offers manual copying when fallback returns %s', async outcome => {
    const f = fixture();
    f.review(base());
    Object.defineProperty(window.navigator, 'clipboard', { value: undefined, configurable: true });
    document.execCommand = vi.fn(() => {
      if (outcome === 'throw') throw new Error('denied');
      return false;
    });
    f.q('.c14-cli-box button').click();
    await vi.waitFor(() => expect(f.toast).toHaveBeenCalledWith('Select and copy the command manually.', 'info'));
    delete document.execCommand;
    delete window.navigator.clipboard;
  });

  it('cleans up immediately when bound with an already-aborted signal', () => {
    const f = fixture();
    const abort = new AbortController();
    abort.abort();
    controller.bind({ signal: abort.signal });
    f.q('#btn-c14-merge-review').click();
    expect(f.q('#c14-merge-error').hidden).toBe(true);
  });

  it('shows truncated conflict counts', () => {
    const f = fixture();
    const data = base();
    data.can_apply = false;
    data.conflicts = Array.from({ length: 101 }, (_, i) => ({ path: `frame${i}.jpg`, reason: 'size_mismatch', staged_size: 10, staged_sha256: plan, target_size: 11 }));
    data.summary = { ...data.summary, total_staged_files: 101, total_staged_bytes: 1010, exact_match_count: 0, exact_match_bytes: 0,
      identical_mtime_differs_count: 0, to_add_count: 0, to_add_bytes: 0, conflict_count: 101, conflict_bytes: 1010 };
    f.review(data);
    expect(f.root.textContent).toContain('Showing first 100 of 101');
    expect(f.root.querySelectorAll('.c14-conflict-item')).toHaveLength(100);
  });
  it('renders summary-only bindings, handoff and copies through both clipboard paths', async () => {
    const f = fixture(); f.review(base());
    expect(f.q('.c14-merge-banner').dataset.state).toBe('ready');
    expect(f.root.querySelectorAll('.c14-summary-card')).toHaveLength(4);
    expect(f.q('.c14-summary-grid').textContent).toContain('1 with differing mtime');
    expect(f.q('.c14-plan-details').textContent).toContain('b'.repeat(64));
    expect(f.q('.c14-plan-details').textContent).toContain('1'.repeat(32));
    const command = f.q('.c14-cli-command').textContent;
    expect(command).toContain(`--confirm-plan ${plan}`);
    expect(f.q('.c14-handoff-notice').textContent).toMatch(/non-destructive.*UID.*permissions/s);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });
    f.q('.c14-cli-box button').click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(command));
    writeText.mockRejectedValueOnce(new Error('denied'));
    document.execCommand = vi.fn().mockReturnValue(true);
    f.q('.c14-cli-box button').click();
    await vi.waitFor(() => expect(document.execCommand).toHaveBeenCalledWith('copy'));
    expect(f.toast).toHaveBeenLastCalledWith('Offline merge command copied.', 'success');
    delete document.execCommand;
    delete window.navigator.clipboard;
  });

  it('reads conflict JSON from file and groups all reasons without an apply command', async () => {
    const f = fixture(); const data = base();
    data.conflicts = ['size_mismatch', 'sha256_mismatch', 'type_mismatch', 'parent_type_mismatch']
      .map((reason, i) => ({ path: `2024/frame${i}.jpg`, reason, staged_size: 10, staged_sha256: plan,
        ...(i === 0 ? { target_size: 11 } : {}),
        ...(i === 1 ? { target_size: 10, target_sha256: 'b'.repeat(64) } : {}),
        ...(i === 2 ? { target_type: 'dir' } : {}),
        ...(i === 3 ? { blocked_ancestor: '2024' } : {}) }));
    data.can_apply = false;
    data.summary = { ...data.summary, total_staged_files: 4, total_staged_bytes: 40, exact_match_count: 0,
      exact_match_bytes: 0, identical_mtime_differs_count: 0, to_add_count: 0, to_add_bytes: 0, conflict_count: 4, conflict_bytes: 40 };
    const file = { size: 1000, text: vi.fn().mockResolvedValue(JSON.stringify(data)) };
    Object.defineProperty(f.q('#c14-merge-file'), 'files', { value: [file], configurable: true });
    f.q('#c14-merge-file').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(f.q('.c14-merge-banner')?.textContent).toContain('Blocked by conflicts'));
    expect(f.root.querySelectorAll('.c14-reason-card')).toHaveLength(4);
    expect(f.root.querySelectorAll('.c14-conflict-item')).toHaveLength(4);
    expect(f.q('.c14-conflict-list').textContent).toContain('Blocked ancestor: 2024');
    expect(f.q('.c14-cli-command')).toBeNull();
  });

  it.each([
    ['in_progress', plan, 'Resume in progress', true],
    ['completed', plan, 'Already completed', false],
    ['in_progress', 'c'.repeat(64), 'Journal mismatch', false]
  ])('handles journal %s and its plan binding', (status, digest, label, command) => {
    const f = fixture(); f.review({ ...base(), journal_status: status, journal_plan_sha256: digest });
    expect(f.q('.c14-merge-banner').textContent).toContain(label);
    if (command) {
      expect(f.q('.c14-cli-command').textContent).toContain(`--confirm-plan ${plan}`);
    } else {
      expect(f.q('.c14-cli-command')).toBeNull();
    }
  });

  it('rejects oversized files before reading, renders actionable errors, and clears', () => {
    const f = fixture(); const file = { size: 2 * 1024 * 1024 + 1, text: vi.fn() };
    Object.defineProperty(f.q('#c14-merge-file'), 'files', { value: [file], configurable: true });
    f.q('#c14-merge-file').dispatchEvent(new Event('change'));
    expect(file.text).not.toHaveBeenCalled();
    expect(f.q('#c14-merge-error').textContent).toContain('--summary-only');
    f.review({ ok: false, code: 'TARGET_DEST_OVERLAP' });
    expect(f.q('#c14-merge-error').textContent).toContain('target outside the backup repository');
    f.review(base()); f.q('#btn-c14-merge-clear').click();
    expect(f.q('#c14-merge-json').value).toBe('');
    expect(f.q('#c14-merge-result').hidden).toBe(true);
    expect(f.q('#c14-merge-error').hidden).toBe(true);
  });

  it.each(['clear', 'paste', 'file', 'dispose'])('ignores a stale file read after %s', async action => {
    const f = fixture();
    let resolve;
    const pending = new Promise(r => { resolve = r; });
    const input = f.q('#c14-merge-file');
    const select = file => {
      Object.defineProperty(input, 'files', { value: [file], configurable: true });
      input.dispatchEvent(new Event('change'));
    };
    select({ size: 100, text: () => pending });
    const newer = { ...base(), plan_sha256: 'c'.repeat(64) };
    if (action === 'clear') f.q('#btn-c14-merge-clear').click();
    if (action === 'paste') f.review(newer);
    if (action === 'file') {
      select({ size: 100, text: () => Promise.resolve(JSON.stringify(newer)) });
    }
    await Promise.resolve();
    if (action === 'dispose') controller.dispose();
    resolve(JSON.stringify(base()));
    await pending;
    await Promise.resolve();
    if (action === 'paste' || action === 'file') {
      expect(f.q('.c14-cli-command').textContent).toContain(newer.plan_sha256);
    } else {
      expect(f.q('.c14-cli-command')).toBeNull();
      expect(f.q('#c14-merge-result').hidden).toBe(true);
    }
  });
});

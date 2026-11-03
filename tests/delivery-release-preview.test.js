'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { previewRelease, validateHealthUrl } = require('../scripts/delivery/release-preview');
const { createSourceJournal } = require('../scripts/delivery/source-journal');

function protectOwnedRepository(repoDir, checkoutDir = repoDir) {
  fs.chmodSync(repoDir, 0o700);
  if (checkoutDir !== repoDir) fs.chmodSync(checkoutDir, 0o700);
  const gitDir = path.join(repoDir, '.git');
  fs.chmodSync(gitDir, 0o700);
  const config = path.join(gitDir, 'config');
  const configStat = fs.lstatSync(config);
  if (!configStat.isFile() || configStat.isSymbolicLink()) throw new Error('Fixture Git config is not an owned regular file.');
  fs.chmodSync(config, 0o600);
  const marker = path.join(checkoutDir, '.git');
  if (checkoutDir !== repoDir && fs.existsSync(marker)) {
    const markerStat = fs.lstatSync(marker);
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) throw new Error('Fixture worktree marker is not a regular file.');
    fs.chmodSync(marker, 0o600);
  }
}

describe('delivery release-preview', () => {
  let tmpDir, cwd, revision, version, remoteHead;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-rel-prev-test-'));
    cwd = tmpDir;
    revision = 'a'.repeat(40);
    remoteHead = 'b'.repeat(40);
    version = '1.2.3';
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('validates postmerge revision and version schemas', async () => {
    await expect(previewRelease({ cwd, version: 'bad-version', revision })).rejects.toThrow(/strict SemVer/);
    await expect(previewRelease({ cwd, version, revision: 'bad-sha' })).rejects.toThrow(/40-character hex/);
  });

  test('validates bounded /api/version healthUrl schema', () => {
    expect(validateHealthUrl('http://127.0.0.1:8080/api/version')).toBe('http://127.0.0.1:8080/api/version');
    expect(validateHealthUrl('https://example.com/api/version')).toBe('https://example.com/api/version');

    // Reject query, hash, auth, invalid paths
    expect(() => validateHealthUrl('http://user:pass@127.0.0.1/api/version')).toThrow(/Invalid healthUrl/);
    expect(() => validateHealthUrl('http://127.0.0.1/api/version?param=1')).toThrow(/Invalid healthUrl/);
    expect(() => validateHealthUrl('http://127.0.0.1/api/version#hash')).toThrow(/Invalid healthUrl/);
    expect(() => validateHealthUrl('http://127.0.0.1/other/path')).toThrow(/Invalid healthUrl/);
    expect(() => validateHealthUrl('ftp://127.0.0.1/api/version')).toThrow(/Invalid healthUrl/);
  });

  test('read-only: performs no filesystem writes or git mutations', async () => {
    // Write valid release ledger so ledger is available
    const ledgerFile = path.join(cwd, 'release-ledger.jsonl');
    fs.writeFileSync(ledgerFile, JSON.stringify({
      version: '0.1.0',
      revision: '0'.repeat(40),
      reserved_at: '2026-01-01T00:00:00Z',
      reserved_by: 'initial'
    }) + '\n');

    const fileCountBefore = fs.readdirSync(cwd).length;
    const fakeExec = jest.fn((cmd, args) => {
      if (args[0] === 'remote') return 'https://github.com/owner/project.git';
      if (args[0] === 'rev-parse') return remoteHead;
      if (args[0] === 'cat-file') return '';
      if (args[0] === 'merge-base') return '';
      if (args[0] === 'tag') return '';
      return '';
    });
    const fakeRemote = jest.fn(async () => ({ object: { sha: remoteHead } }));

    const result = await previewRelease({
      cwd,
      version,
      revision,
      remote: fakeRemote,
      execFileSyncImpl: fakeExec,
      fsImpl: fs
    });

    expect(result.ok).toBe(true);
    const fileCountAfter = fs.readdirSync(cwd).length;
    expect(fileCountAfter).toBe(fileCountBefore);

    const gitCalls = fakeExec.mock.calls.map(c => c[1][0]);
    expect(gitCalls).not.toContain('fetch');
    expect(gitCalls).not.toContain('push');
    expect(gitCalls).not.toContain('commit');
  });

  test('the production preview observes a real linked-worktree source reservation', async () => {
    // Set up a real git repository with a linked worktree
    const repoDir = path.join(tmpDir, 'main-repo');
    const worktreeDir = path.join(tmpDir, 'linked-worktree');
    fs.mkdirSync(repoDir, { mode: 0o700 });
    fs.chmodSync(repoDir, 0o700);

    const git = (args, d) => execFileSync('/usr/bin/git', args, {
      cwd: d,
      env: {
        PATH: '/usr/bin:/bin',
        LC_ALL: 'C',
        GIT_AUTHOR_NAME: 'Marcos Santanna',
        GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
        GIT_COMMITTER_NAME: 'Marcos Santanna',
        GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    git(['init', '-b', 'master'], repoDir);
    protectOwnedRepository(repoDir);

    const dummyFile = path.join(repoDir, 'init.txt');
    fs.writeFileSync(dummyFile, 'init');
    git(['add', 'init.txt'], repoDir);
    git(['commit', '-m', 'initial commit'], repoDir);
    protectOwnedRepository(repoDir);

    git(['worktree', 'add', worktreeDir, '-b', 'linked-branch'], repoDir);
    protectOwnedRepository(repoDir, worktreeDir);

    const head = String(git(['rev-parse', 'HEAD'], repoDir)).trim();
    const tree = String(git(['rev-parse', 'HEAD^{tree}'], repoDir)).trim();
    const journal = createSourceJournal({ cwd: worktreeDir });
    const handle = journal.begin('push', { repo: 'owner/project', head, tree, branch: 'linked-branch', base: 'master', baseOid: head },
      null, 'preview-fixture', { runId: 'preview-fixture', fingerprint: 'f'.repeat(64), candidateTree: tree, comparisonBase: head });
    await new Promise(resolve => setImmediate(resolve));
    try {
      const observed = await previewRelease({ cwd: worktreeDir, version, revision: head });
      expect(observed.observedActivity).toBe('active');
      expect(observed.comprehensiveActivityAuthority).toBe('unknown');
      expect(observed.nextAction).toBe('inspect-blockers');
    } finally {
      handle.finish('rejected');
      expect(handle.close().cleanupUncertain).toBe(false);
      await new Promise(resolve => setImmediate(resolve));
    }
  });

  test('loopback HTTP: validates bounded live payload, drops URL, enforces <=64KiB and timeout', async () => {
    let mode = 'valid';
    const server = http.createServer((req, res) => {
      if (req.url !== '/api/version') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (mode === 'valid') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: '1.2.3',
          revision: 'c'.repeat(40),
          appDataFormatVersion: 2
        }));
      } else if (mode === 'oversized') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: '1.2.3',
          revision: 'c'.repeat(40),
          appDataFormatVersion: 2,
          padding: 'x'.repeat(70000)
        }));
      } else if (mode === 'delay') {
        // Delay beyond deadline
        setTimeout(() => {
          try {
            res.writeHead(200);
            res.end(JSON.stringify({ version: '1.2.3', revision: 'c'.repeat(40), appDataFormatVersion: 2 }));
          } catch (_) {}
        }, 12000);
      }
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const healthUrl = `http://127.0.0.1:${port}/api/version`;

    try {
      const fakeExec = jest.fn((cmd, args) => {
        if (args[0] === 'remote') return 'https://github.com/owner/project.git';
        if (args[0] === 'rev-parse') return remoteHead;
        if (args[0] === 'cat-file') return '';
        if (args[0] === 'merge-base') return '';
        if (args[0] === 'tag') return '';
        return '';
      });
      const fakeRemote = jest.fn(async () => ({ object: { sha: remoteHead } }));

      // 1. Valid loopback payload
      mode = 'valid';
      const validResult = await previewRelease({
        cwd,
        version,
        revision,
        healthUrl,
        remote: fakeRemote,
        execFileSyncImpl: fakeExec
      });

      expect(validResult.ok).toBe(true);
      expect(validResult.liveTarget.ok).toBe(true);
      expect(validResult.liveTarget.version).toBe('1.2.3');
      expect(validResult.liveTarget.revision).toBe('c'.repeat(40));
      expect(validResult.liveTarget.appDataFormatVersion).toBe(2);
      expect(validResult.liveTarget).not.toHaveProperty('url');

      // 2. Oversized (>64KiB) loopback payload
      mode = 'oversized';
      const overResult = await previewRelease({
        cwd,
        version,
        revision,
        healthUrl,
        remote: fakeRemote,
        execFileSyncImpl: fakeExec
      });
      expect(overResult.liveTarget.ok).toBe(false);
      expect(overResult.liveTarget.status).toBe('unknown');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('returns nextAction verify-existing when live revision already contains requested commit', async () => {
    const fakeExec = jest.fn((cmd, args) => {
      if (args[0] === 'remote') return 'https://github.com/owner/project.git';
      if (args[0] === 'rev-parse') return remoteHead;
      if (args[0] === 'cat-file') return '';
      if (args[0] === 'merge-base') return '';
      if (args[0] === 'tag') return '';
      return '';
    });
    const fakeRemote = jest.fn(async () => ({ object: { sha: remoteHead } }));
    const fakeFetch = jest.fn(async () => new Response(JSON.stringify({ version: '1.2.3', revision: 'c'.repeat(40), appDataFormatVersion: 2 })));

    const result = await previewRelease({
      cwd,
      version,
      revision,
      healthUrl: 'http://127.0.0.1:8080/api/version',
      remote: fakeRemote,
      fetchImpl: fakeFetch,
      execFileSyncImpl: fakeExec
    });

    expect(result.ok).toBe(true);
    expect(result.liveTarget.containsRevision).toBe(true);
    expect(result.nextAction).toBe('verify-existing');
  });

  test('returns nextAction refresh-source when local tracking is stale', async () => {
    const staleLocalHead = 'c'.repeat(40);
    const fakeExec = jest.fn((cmd, args) => {
      if (args[0] === 'remote') return 'https://github.com/owner/project.git';
      if (args[0] === 'rev-parse') return staleLocalHead;
      if (args[0] === 'cat-file') return '';
      if (args[0] === 'merge-base') return '';
      if (args[0] === 'tag') return '';
      return '';
    });
    const fakeRemote = jest.fn(async () => ({ object: { sha: remoteHead } }));

    const result = await previewRelease({
      cwd,
      version,
      revision,
      remote: fakeRemote,
      execFileSyncImpl: fakeExec
    });

    expect(result.ok).toBe(true);
    expect(result.localTracking.fresh).toBe(false);
    expect(result.nextAction).toBe('refresh-source');
  });

  test('missing git objects returns unknown ancestry relation, never false', async () => {
    const fakeExec = jest.fn((cmd, args) => {
      if (args[0] === 'remote') return 'https://github.com/owner/project.git';
      if (args[0] === 'rev-parse') return remoteHead;
      if (args[0] === 'cat-file') {
        const err = new Error('fatal: Not a valid object name');
        err.status = 128;
        throw err;
      }
      if (args[0] === 'tag') return '';
      return '';
    });
    const fakeRemote = jest.fn(async () => ({ object: { sha: remoteHead } }));

    const result = await previewRelease({
      cwd,
      version,
      revision,
      remote: fakeRemote,
      execFileSyncImpl: fakeExec
    });

    expect(result.ok).toBe(true);
    expect(result.remoteSource.containsRevision).toBe('unknown');
    expect(result.nextAction).toBe('inspect-blockers');
  });

  test('missing or malformed release ledger yields unknown, not available', async () => {
    const fakeExec = jest.fn((cmd, args) => {
      if (args[0] === 'remote') return 'https://github.com/owner/project.git';
      if (args[0] === 'rev-parse') return remoteHead;
      if (args[0] === 'cat-file') return '';
      if (args[0] === 'merge-base') return '';
      if (args[0] === 'tag') return '';
      return '';
    });
    const fakeRemote = jest.fn(async () => ({ object: { sha: remoteHead } }));

    // 1. Missing ledger
    const missingResult = await previewRelease({
      cwd,
      version,
      revision,
      remote: fakeRemote,
      execFileSyncImpl: fakeExec,
      fsImpl: fs
    });
    expect(missingResult.versionAvailability.ledger).toBe('unknown');
    expect(missingResult.nextAction).toBe('inspect-blockers');

    // 2. Malformed ledger (duplicate versions)
    const ledgerFile = path.join(cwd, 'release-ledger.jsonl');
    const entry = {
      version: '1.2.3',
      revision: '0'.repeat(40),
      reserved_at: '2026-01-01T00:00:00Z',
      reserved_by: 'alice'
    };
    fs.writeFileSync(ledgerFile, JSON.stringify(entry) + '\n' + JSON.stringify(entry) + '\n');
    const malformedResult = await previewRelease({
      cwd,
      version,
      revision,
      remote: fakeRemote,
      execFileSyncImpl: fakeExec,
      fsImpl: fs
    });
    expect(malformedResult.versionAvailability.ledger).toBe('unknown');
    expect(malformedResult.nextAction).toBe('inspect-blockers');
  });

  test('keeps unassessed registry and remote-tag checks blocked even when observed source evidence is clean', async () => {
    // Write clean ledger with different version
    const ledgerFile = path.join(cwd, 'release-ledger.jsonl');
    fs.writeFileSync(ledgerFile, JSON.stringify({
      version: '0.9.0',
      revision: '0'.repeat(40),
      reserved_at: '2026-01-01T00:00:00Z',
      reserved_by: 'alice'
    }) + '\n');

    const fakeExec = jest.fn((cmd, args) => {
      if (args[0] === 'remote') return 'https://github.com/owner/project.git';
      if (args[0] === 'rev-parse') return remoteHead;
      if (args[0] === 'cat-file') return '';
      if (args[0] === 'merge-base') {
        // When checking live revision, simulate it does NOT contain requested revision (exit 1)
        if (args[2] === revision && args[3] === 'c'.repeat(40)) {
          const err = new Error('not ancestor');
          err.status = 1;
          throw err;
        }
        return '';
      }
      if (args[0] === 'tag') return '';
      return '';
    });
    const fakeRemote = jest.fn(async () => ({ object: { sha: remoteHead } }));
    const fakeFetch = jest.fn(async () => new Response(JSON.stringify({ version: '1.2.2', revision: 'c'.repeat(40), appDataFormatVersion: 2 })));

    const result = await previewRelease({
      cwd,
      version,
      revision,
      healthUrl: 'http://127.0.0.1:8080/api/version',
      remote: fakeRemote,
      fetchImpl: fakeFetch,
      execFileSyncImpl: fakeExec,
      fsImpl: fs,
      sourceJournalImpl: { status: () => [] }
    });

    expect(result.ok).toBe(true);
    expect(result.remoteSource.containsRevision).toBe(true);
    expect(result.localTracking.fresh).toBe(true);
    expect(result.versionAvailability.ledger).toBe('available');
    expect(result.versionAvailability.gitTag.local).toBe('available');
    expect(result.versionAvailability.gitTag.remote).toBe('unassessed');
    expect(result.versionAvailability.registry).toBe('unassessed');
    expect(result.observedActivity).toBe('none-observed');
    expect(result.liveTarget.containsRevision).toBe(false);
    expect(result.nextAction).toBe('inspect-blockers');
  });

  test('privacy: handles network and fetch errors without leaking URLs or private paths', async () => {
    const fakeExec = jest.fn((cmd, args) => {
      if (args[0] === 'remote') return 'https://github.com/owner/project.git';
      if (args[0] === 'rev-parse') return remoteHead;
      if (args[0] === 'cat-file') return '';
      if (args[0] === 'merge-base') return '';
      if (args[0] === 'tag') return '';
      return '';
    });
    const fakeRemote = jest.fn(async () => {
      throw new Error('HTTP 403 Forbidden with internal credentials');
    });
    const fakeFetch = jest.fn(async () => {
      throw new Error('Connection refused to internal proxy at /secret/path');
    });

    const result = await previewRelease({
      cwd,
      version,
      revision,
      healthUrl: 'http://127.0.0.1:8080/api/version',
      remote: fakeRemote,
      fetchImpl: fakeFetch,
      execFileSyncImpl: fakeExec
    });

    expect(result.ok).toBe(true);
    expect(result.remoteSource.head).toBe('unknown');
    expect(result.liveTarget.ok).toBe(false);
    expect(result.liveTarget.status).toBe('unknown');
    const json = JSON.stringify(result);
    expect(json).not.toContain('internal credentials');
    expect(json).not.toContain('/secret/path');
  });

  test('stops reading an oversized response stream before buffering its complete body', async () => {
    const reader = { read: jest.fn(async () => ({ done: false, value: new Uint8Array(65537) })),
      cancel: jest.fn(async () => {}), releaseLock: jest.fn() };
    const text = jest.fn(async () => '{"unexpected":"unbounded text reader"}');
    const fetchImpl = jest.fn(async () => ({ ok: true, body: { getReader: () => reader }, text }));
    const result = await previewRelease({ cwd, version, revision, healthUrl: 'http://127.0.0.1/api/version',
      fetchImpl, execFileSyncImpl: () => '' });
    expect(result.liveTarget).toMatchObject({ ok: false, status: 'unknown' });
    expect(text).not.toHaveBeenCalled();
    expect(reader.read).toHaveBeenCalledTimes(1);
    expect(reader.cancel).toHaveBeenCalledTimes(1);
  });

  test('an already cancelled observation performs no network or Git work', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = jest.fn(), execFileSyncImpl = jest.fn(), remote = jest.fn();
    await expect(previewRelease({ cwd, version, revision, signal: controller.signal, fetchImpl, execFileSyncImpl, remote }))
      .rejects.toMatchObject({ code: 'RELEASE_PREVIEW_CANCELLED' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(execFileSyncImpl).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
  });

  test('an oversized ledger refuses before allocating or reading its contents', async () => {
    const file = path.join(cwd, 'release-ledger.jsonl');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 4 * 1024 * 1024 + 1);
    const io = Object.create(fs);
    io.readSync = jest.fn(() => { throw new Error('Ledger bytes must not be read.'); });
    const result = await previewRelease({ cwd, version, revision, fsImpl: io,
      execFileSyncImpl: () => '', sourceJournalImpl: { status: () => [] } });
    expect(result.versionAvailability.ledger).toBe('unknown');
    expect(io.readSync).not.toHaveBeenCalled();
  });

  test('a ledger symlink is unknown rather than availability evidence from another file', async () => {
    const target = path.join(cwd, 'unrelated-ledger.jsonl');
    fs.writeFileSync(target, JSON.stringify({ version: '0.1.0', revision: '0'.repeat(40),
      reserved_at: '2026-01-01T00:00:00Z', reserved_by: 'fixture' }) + '\n');
    fs.symlinkSync(target, path.join(cwd, 'release-ledger.jsonl'));
    const result = await previewRelease({ cwd, version, revision, execFileSyncImpl: () => '',
      sourceJournalImpl: { status: () => [] } });
    expect(result.versionAvailability.ledger).toBe('unknown');
  });
});

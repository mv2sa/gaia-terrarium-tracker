'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  deriveWorkspaceKey,
  isValidWorkspaceKey,
  sessionWorkspaceRoot,
  provisionSessionWorkspace,
  deleteSessionWorkspace,
  sessionWorkspaceStatus,
  touchWorkspaceActivity,
  assertWorkspaceGeneration,
  directorySizeBytes,
  sweepIdleSessionWorkspaces,
  atomicReplaceDirectory,
  demoWorkspacePaths
} = require('../lib/demo-workspace');
const { buildDemoFixtures } = require('../lib/demo-fixtures');

const ANCHOR = '2026-03-15';
let root;
let notesDir;
let demoNotesDir;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-session-workspace-'));
  notesDir = path.join(root, 'notes');
  demoNotesDir = path.join(root, 'demo');
  fs.mkdirSync(notesDir);
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('session demo workspace lifecycle', () => {
  test('derives deterministic opaque keys and rejects invalid inputs', () => {
    const key = deriveWorkspaceKey('session-a');
    expect(key).toHaveLength(64);
    expect(isValidWorkspaceKey(key)).toBe(true);
    expect(deriveWorkspaceKey('session-a')).toBe(key);
    expect(deriveWorkspaceKey('session-b')).not.toBe(key);
    expect(() => deriveWorkspaceKey('')).toThrow('session id is required');
    expect(() => deriveWorkspaceKey(null)).toThrow('session id is required');
    expect(isValidWorkspaceKey('../escape')).toBe(false);
    expect(isValidWorkspaceKey(null)).toBe(false);
  });

  test('resolves only a derived child and rejects symlink workspaces', () => {
    const key = deriveWorkspaceKey('session-a');
    expect(sessionWorkspaceRoot(demoNotesDir, key)).toBe(path.join(demoNotesDir, key));
    expect(() => sessionWorkspaceRoot(demoNotesDir, '../escape')).toThrow('Invalid demo workspace key');

    fs.mkdirSync(demoNotesDir);
    fs.symlinkSync(notesDir, path.join(demoNotesDir, key));
    expect(() => sessionWorkspaceRoot(demoNotesDir, key)).toThrow('must not be a symlink');
  });

  test('rejects a symlinked Demo root before provision, status, or deletion can touch its target', () => {
    const key = deriveWorkspaceKey('session-root-link');
    const redirected = path.join(root, 'redirected');
    fs.mkdirSync(redirected);
    fs.symlinkSync(redirected, demoNotesDir);
    fs.writeFileSync(path.join(redirected, 'sentinel'), 'keep');

    expect(() => provisionSessionWorkspace({
      demoNotesDir,
      notesDir,
      workspaceKey: key,
      scenario: buildDemoFixtures({ anchorDate: ANCHOR })
    })).toThrow('must not be a symlink');
    expect(() => sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey: key }))
      .toThrow('must not be a symlink');
    expect(() => deleteSessionWorkspace({ demoNotesDir, notesDir, workspaceKey: key }))
      .toThrow('must not be a symlink');
    expect(fs.readFileSync(path.join(redirected, 'sentinel'), 'utf8')).toBe('keep');
  });

  test('rejects a symlinked ancestor of the configured Demo root', () => {
    const key = deriveWorkspaceKey('session-ancestor-link');
    const redirected = path.join(root, 'ancestor-target');
    const linkedParent = path.join(root, 'linked-parent');
    fs.mkdirSync(redirected);
    fs.symlinkSync(redirected, linkedParent);
    const nestedDemoRoot = path.join(linkedParent, 'demo');

    expect(() => sessionWorkspaceRoot(nestedDemoRoot, key)).toThrow('must not be a symlink');
    expect(fs.existsSync(path.join(redirected, 'demo'))).toBe(false);
  });

  test('provisions, reports, touches, and deletes isolated session workspaces', async () => {
    const keyA = deriveWorkspaceKey('session-a');
    const keyB = deriveWorkspaceKey('session-b');
    const scenario = buildDemoFixtures({ anchorDate: ANCHOR });

    const resultA = await provisionSessionWorkspace({
      demoNotesDir,
      notesDir,
      workspaceKey: keyA,
      scenario
    });
    const resultB = await provisionSessionWorkspace({
      demoNotesDir,
      notesDir,
      workspaceKey: keyB,
      scenario
    });

    expect(resultA.workspaceRoot).not.toBe(resultB.workspaceRoot);
    expect(resultA.terrariumId).toBe('demo-arcadia');
    expect(resultA.anchorDate).toBe(ANCHOR);
    expect(resultA.sizeBytes).toBeGreaterThan(0);
    const initialStatus = sessionWorkspaceStatus({
      demoNotesDir,
      notesDir,
      workspaceKey: keyA,
      now: new Date()
    });
    expect(initialStatus).toMatchObject({
      provisioned: true,
      expired: false,
      oversized: false,
      generation: resultA.generation,
      terrariumId: 'demo-arcadia'
    });

    const firstMeta = touchWorkspaceActivity(resultA.workspaceRoot, new Date('2026-03-15T10:00:00Z'));
    const secondMeta = touchWorkspaceActivity(resultA.workspaceRoot, new Date('2026-03-15T11:00:00Z'));
    expect(firstMeta.generation).toBe(resultA.generation);
    expect(secondMeta.generation).toBe(resultA.generation);
    expect(secondMeta.createdAt).toBe(firstMeta.createdAt);
    expect(secondMeta.lastActiveAt).toBe('2026-03-15T11:00:00.000Z');
    const scopedPaths = {
      demo: true,
      workspaceRoot: resultA.workspaceRoot,
      workspaceGeneration: resultA.generation
    };
    expect(assertWorkspaceGeneration(scopedPaths)).toBe(true);
    expect(assertWorkspaceGeneration({ demo: false })).toBe(true);

    const reset = await provisionSessionWorkspace({
      demoNotesDir,
      notesDir,
      workspaceKey: keyA,
      scenario
    });
    expect(reset.generation).not.toBe(resultA.generation);
    expect(() => assertWorkspaceGeneration(scopedPaths)).toThrow(expect.objectContaining({
      code: 'DEMO_WORKSPACE_STALE'
    }));

    expect((await deleteSessionWorkspace({ demoNotesDir, notesDir, workspaceKey: keyA })).deleted).toBe(true);
    expect(() => assertWorkspaceGeneration({
      demo: true,
      workspaceRoot: resultA.workspaceRoot,
      workspaceGeneration: reset.generation
    })).toThrow(expect.objectContaining({ code: 'DEMO_WORKSPACE_STALE' }));
    expect(fs.existsSync(resultA.workspaceRoot)).toBe(false);
    expect(fs.existsSync(resultB.workspaceRoot)).toBe(true);
  });

  test('detects expiry and oversize and removes an over-quota provision', async () => {
    const key = deriveWorkspaceKey('session-a');
    const scenario = buildDemoFixtures({ anchorDate: ANCHOR });
    const result = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey: key, scenario });
    touchWorkspaceActivity(result.workspaceRoot, new Date('2026-03-14T00:00:00Z'));

    expect(sessionWorkspaceStatus({
      demoNotesDir,
      notesDir,
      workspaceKey: key,
      idleTtlMs: 60_000,
      maxBytes: 1,
      now: new Date('2026-03-15T00:00:00Z')
    })).toMatchObject({ expired: true, oversized: true });

    const overQuotaKey = deriveWorkspaceKey('over-quota');
    await expect(provisionSessionWorkspace({
      demoNotesDir,
      notesDir,
      workspaceKey: overQuotaKey,
      scenario,
      maxBytes: 1
    })).rejects.toThrow('exceeds its storage quota');
    expect(fs.existsSync(path.join(demoNotesDir, overQuotaKey))).toBe(false);
  });

  test('sweeps only expired valid workspace directories', async () => {
    const expiredKey = deriveWorkspaceKey('expired');
    const activeKey = deriveWorkspaceKey('active');
    const scenario = buildDemoFixtures({ anchorDate: ANCHOR });
    const expired = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey: expiredKey, scenario });
    const active = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey: activeKey, scenario });
    touchWorkspaceActivity(expired.workspaceRoot, new Date('2026-03-13T00:00:00Z'));
    touchWorkspaceActivity(active.workspaceRoot, new Date('2026-03-15T00:00:00Z'));
    fs.mkdirSync(path.join(demoNotesDir, 'not-a-workspace'));
    fs.writeFileSync(path.join(demoNotesDir, 'plain-file'), 'x');

    const result = await sweepIdleSessionWorkspaces({
      demoNotesDir,
      notesDir,
      idleTtlMs: 60 * 60 * 1000,
      now: new Date('2026-03-15T00:30:00Z')
    });
    expect(result.removed).toEqual([expiredKey]);
    expect(fs.existsSync(expired.workspaceRoot)).toBe(false);
    expect(fs.existsSync(active.workspaceRoot)).toBe(true);
  });

  test('handles missing roots and ignores symlinks when measuring size or sweeping', async () => {
    expect(directorySizeBytes(path.join(root, 'missing'))).toBe(0);
    expect(await sweepIdleSessionWorkspaces({
      demoNotesDir,
      notesDir,
      now: new Date()
    })).toEqual({ removed: [] });

    fs.mkdirSync(demoNotesDir);
    fs.writeFileSync(path.join(notesDir, 'real.txt'), 'real-data');
    fs.symlinkSync(path.join(notesDir, 'real.txt'), path.join(demoNotesDir, 'linked-file'));
    expect(directorySizeBytes(demoNotesDir)).toBe(0);
  });

  test('restores the prior directory if the final atomic rename fails', () => {
    const target = path.join(root, 'atomic');
    atomicReplaceDirectory(target, tmp => fs.writeFileSync(path.join(tmp, 'value'), 'before'));
    const renameSync = fs.renameSync.bind(fs);
    let calls = 0;
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      calls += 1;
      if (calls === 2) throw new Error('swap failed');
      return renameSync(from, to);
    });

    expect(() => atomicReplaceDirectory(target, tmp => {
      fs.writeFileSync(path.join(tmp, 'value'), 'after');
    })).toThrow('swap failed');
    expect(fs.readFileSync(path.join(target, 'value'), 'utf8')).toBe('before');
  });

  test('leaves no directory behind if the final atomic rename fails on a first-ever (never-provisioned) target', () => {
    const target = path.join(root, 'never-provisioned');
    const renameSync = fs.renameSync.bind(fs);
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === target) throw new Error('first rename failed');
      return renameSync(from, to);
    });

    expect(() => atomicReplaceDirectory(target, tmp => {
      fs.writeFileSync(path.join(tmp, 'value'), 'first');
    })).toThrow('first rename failed');
    expect(fs.existsSync(target)).toBe(false);
  });

  test('resolves demoNotesDir relative to the current working directory when it is missing/falsy', () => {
    const key = deriveWorkspaceKey('session-a');
    expect(sessionWorkspaceRoot(undefined, key)).toBe(path.resolve(key));
    expect(sessionWorkspaceRoot('', key)).toBe(path.resolve(key));
  });

  test('provisionSessionWorkspace defaults to a fresh buildDemoFixtures() scenario when none is supplied', async () => {
    const key = deriveWorkspaceKey('session-default-scenario');
    const result = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey: key });
    expect(result.terrariumId).toBe('demo-arcadia');
    expect(result.files.length).toBeGreaterThan(0);
  });

  test('sweepIdleSessionWorkspaces defaults `now` to the real current time when not supplied', async () => {
    expect(await sweepIdleSessionWorkspaces({ demoNotesDir, notesDir })).toEqual({ removed: [] });
  });

  test('sessionWorkspaceStatus reports a null terrariumId when the provisioned registry has no default_terrarium', () => {
    const key = deriveWorkspaceKey('session-no-default-terrarium');
    const workspaceRoot = sessionWorkspaceRoot(demoNotesDir, key);
    const paths = demoWorkspacePaths(workspaceRoot);
    fs.mkdirSync(path.dirname(paths.registryFile), { recursive: true });
    fs.writeFileSync(paths.registryFile, JSON.stringify({ terrariums: [] }), 'utf8');
    fs.writeFileSync(paths.provenanceFile, JSON.stringify({}), 'utf8');

    const status = sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey: key });
    expect(status.provisioned).toBe(true);
    expect(status.terrariumId).toBeNull();
  });
});

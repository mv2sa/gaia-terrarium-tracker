'use strict';

const { resolveGithubCli } = require('../scripts/delivery/source-tools');
const { createSourceDelivery } = require('../scripts/delivery/source-operations');

function fixture() {
  const nodes = new Map();
  let inode = 1;
  const add = (file, type, overrides = {}) => {
    nodes.set(file, { uid: 0, dev: 1, ino: inode++, size: 10, mtimeMs: 1, ctimeMs: 1,
      mode: type === 'link' ? 0o120777 : type === 'dir' ? 0o40755 : 0o100755, type, ...overrides });
  };
  for (const file of ['/', '/usr', '/usr/bin', '/usr/local', '/usr/local/bin', '/snap', '/snap/bin']) add(file, 'dir');
  const io = {
    accessSync() {},
    lstatSync(file) {
      if (!nodes.has(file)) throw Object.assign(new Error('private absent path'), { code: 'ENOENT' });
      const node = nodes.get(file);
      return { ...node, isFile: () => node.type === 'file', isDirectory: () => node.type === 'dir', isSymbolicLink: () => node.type === 'link' };
    },
    readlinkSync(file) { return nodes.get(file).target; }
  };
  return { nodes, add, io };
}

describe('fixed-location trusted GitHub CLI transport', () => {
  test('never searches inherited PATH and fails honestly when absent', () => {
    const f = fixture();
    f.add('/attacker/gh', 'file');
    expect(() => resolveGithubCli({ fsImpl: f.io })).toThrow(expect.objectContaining({ code: 'TOOL_UNAVAILABLE' }));
  });
  test.each(['/usr/bin/gh', '/usr/local/bin/gh'])('resolves root-owned fixed fixture %s', file => {
    const f = fixture(); f.add(file, 'file');
    const tool = resolveGithubCli({ fsImpl: f.io });
    expect(tool.executable).toBe(file);
    expect(tool.verify()).toBe(file);
  });
  test('snap dispatch preserves gh invocation alias rather than canonical snap binary', () => {
    const f = fixture();
    f.add('/snap/bin/gh', 'link', { target: '/usr/bin/snap' });
    f.add('/usr/bin/snap', 'file');
    const tool = resolveGithubCli({ fsImpl: f.io });
    expect(tool.executable).toBe('/snap/bin/gh');
    expect(tool.verify()).toBe('/snap/bin/gh');
  });
  test.each(['owner', 'file-writable', 'ancestor-writable', 'ancestor-owner', 'not-executable', 'not-file', 'link-owner', 'link-target-writable', 'traversal'])
  ('refuses unsafe %s without falling through to another installation', kind => {
    const f = fixture(); f.add('/usr/bin/gh', 'file'); f.add('/usr/local/bin/gh', 'file');
    if (kind === 'owner') f.nodes.get('/usr/bin/gh').uid = 1000;
    if (kind === 'file-writable') f.nodes.get('/usr/bin/gh').mode = 0o100775;
    if (kind === 'ancestor-writable') f.nodes.get('/usr/bin').mode = 0o40777;
    if (kind === 'ancestor-owner') f.nodes.get('/usr/bin').uid = 1000;
    if (kind === 'not-executable') f.nodes.get('/usr/bin/gh').mode = 0o100644;
    if (kind === 'not-file') f.nodes.get('/usr/bin/gh').type = 'dir';
    if (kind.startsWith('link') || kind === 'traversal') {
      f.add('/usr/bin/gh', 'link', { target: kind === 'traversal' ? '/tmp/../usr/bin/snap' : '/usr/bin/snap',
        uid: kind === 'link-owner' ? 1000 : 0 });
      f.add('/usr/bin/snap', 'file', { mode: kind === 'link-target-writable' ? 0o100777 : 0o100755 });
    }
    expect(() => resolveGithubCli({ fsImpl: f.io })).toThrow(expect.objectContaining({ code: 'TOOL_UNTRUSTED' }));
  });
  test.each(['inode', 'mode', 'link', 'ancestor', 'removed'])('replacement or changed %s is rejected before launch', kind => {
    const f = fixture(); f.add('/usr/bin/gh', 'file');
    const tool = resolveGithubCli({ fsImpl: f.io });
    if (kind === 'inode') f.nodes.get('/usr/bin/gh').ino++;
    if (kind === 'mode') f.nodes.get('/usr/bin/gh').mode = 0o100777;
    if (kind === 'link') { f.add('/usr/bin/gh', 'link', { target: '/usr/bin/snap' }); f.add('/usr/bin/snap', 'file'); }
    if (kind === 'ancestor') f.nodes.get('/usr/bin').ino++;
    if (kind === 'removed') f.nodes.delete('/usr/bin/gh');
    expect(() => tool.verify()).toThrow(expect.objectContaining({ code: 'TOOL_CHANGED' }));
  });
  test('inspects intermediate symlink ownership, not merely final file ownership', () => {
    const f = fixture();
    f.add('/usr/local/bin', 'link', { uid: 1000, target: '/usr/bin' });
    expect(() => resolveGithubCli({ fsImpl: f.io })).toThrow(expect.objectContaining({ code: 'TOOL_UNTRUSTED' }));
  });
  test('requires caller execute access without launching the candidate', () => {
    const f = fixture(); f.add('/usr/bin/gh', 'file');
    f.io.accessSync = () => { throw Object.assign(new Error('private inaccessible tool'), { code: 'EACCES' }); };
    expect(() => resolveGithubCli({ fsImpl: f.io })).toThrow(expect.objectContaining({ code: 'TOOL_UNTRUSTED' }));
  });
  test('source default remote adapter executes snap alias with fixed argv and no inherited PATH', async () => {
    const f = fixture(); f.add('/snap/bin/gh', 'link', { target: '/usr/bin/snap' }); f.add('/usr/bin/snap', 'file');
    const head = 'a'.repeat(40), tree = 'b'.repeat(40), base = 'c'.repeat(40);
    const exec = jest.fn((binary, args, options) => {
      expect(options.shell).toBe(false);
      expect(options.env.PATH).toBe('/usr/bin:/bin');
      if (binary === '/usr/bin/git') {
        if (args[0] === 'symbolic-ref') return 'topic';
        if (args[0] === 'check-ref-format') return '';
        if (args[0] === 'remote') return 'https://github.com/owner/repo.git';
        return args[2].includes('tree') ? tree : head;
      }
      expect(binary).toBe('/snap/bin/gh');
      expect(args.slice(0, 5)).toEqual(['api', '--hostname', 'github.com', '--method', 'GET']);
      if (args[5].includes('/git/ref/')) return JSON.stringify({ object: { sha: base } });
      throw new Error('sensitive arbitrary remote error');
    });
    const api = createSourceDelivery({ fsImpl: f.io, execFileSyncImpl: exec,
      captureCandidateImpl: () => { throw new Error('unprepared'); }, env: { HOME: '/fixture', PATH: '/attacker' } });
    const result = await api.inspect();
    expect(result).toMatchObject({ ok: true, pin: { head, tree, baseOid: base }, protection: { state: 'unknown' } });
    expect(JSON.stringify(result)).not.toContain('sensitive');
    expect(exec.mock.calls.filter(([binary]) => binary === '/snap/bin/gh')).toHaveLength(3);
  });
});

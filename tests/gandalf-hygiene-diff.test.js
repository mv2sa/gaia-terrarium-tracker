'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { checkIncremental, checkSource } = require('../scripts/check-test-hygiene');

describe('incremental hygiene uses raw Git baseline blobs and token multisets', () => {
  let root;
  const old = 'test("case", () => { if (ready) expect(value).toBe(1); });\n';
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: {
    ...process.env, GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
    GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
    GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
  } });
  const write = (text, file = 'case.test.js') => fs.writeFileSync(path.join(root, 'tests', file), text);
  const run = () => checkIncremental({ root, env: {} });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-diff-'));
    git(['init', '-q', '--template=']);
    fs.mkdirSync(path.join(root, 'tests'));
    write(old);
    git(['add', '.']); git(['commit', '-qm', 'baseline']);
    git(['update-ref', 'refs/remotes/origin/master', 'HEAD']);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test.each([
    'if (ready) { expect.assertions(1); expect(value).toBe(1); }',
    'for (const item of items) { expect.assertions(1); if (item) expect(item).toBe(1); }',
    'function helper() { expect.assertions(1); } if (ready) expect(value).toBe(1);',
    'if (ready) expect(value).toBe(1); expect.assertions(1);',
    'if (!ready) return; expect.assertions(1); if (ready) expect(value).toBe(1);'
  ])('new conditional-count hazard blocks incrementally: %s', body => {
    write(`test("new case", () => { ${body} });`, 'new-count.test.js');
    const result = run();
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.file === 'tests/new-count.test.js' && v.rule === 'conditional-assertion')).toBe(true);
  });

  test('new direct initial count remains green incrementally', () => {
    write('test("new case", () => { expect.assertions(1); if (ready) expect(value).toBe(1); });', 'new-count.test.js');
    expect(run().ok).toBe(true);
  });

  test('unchanged old findings are disclosed, not blocking', () => {
    expect(run()).toMatchObject({ ok: true, legacyCount: 1, baselineCount: 1, violations: [] });
  });
  test('unchanged missing Jest integration timeout in Git baseline remains blocking', () => {
    write(`
      const request = require('supertest');
      test('real route integration response', async () => {
        const response = await request(app).get('/api/status');
        expect(response.status).toBe(200);
      });
    `, 'http-integration.test.js');
    git(['add', 'tests/http-integration.test.js']);
    git(['commit', '-qm', 'add missing integration budget to baseline']);
    git(['update-ref', 'refs/remotes/origin/master', 'HEAD']);

    const result = run();
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ legacyCount: 1, baselineCount: 1 });
    expect(result.violations).toEqual([
      expect.objectContaining({ file: 'tests/http-integration.test.js', rule: 'jest-test-timeout' })
    ]);
  });
  test('duplicate identical hazard consumes one baseline allowance only', () => {
    write(old + old);
    expect(run()).toMatchObject({ ok: false, legacyCount: 1 });
    expect(run().violations).toHaveLength(1);
  });
  test('line shifts and whitespace/comments preserve AST token identity', () => {
    write('\n// shifted\n' + old.replace('if (ready)', 'if ( /* comment */ ready )'));
    expect(run()).toMatchObject({ ok: true, legacyCount: 1 });
  });
  test('removed old plus changed body on same first line is new', () => {
    write(old.replace('toBe(1)', 'toBe(2)'));
    expect(run()).toMatchObject({ ok: false, legacyCount: 0 });
  });
  test('changed condition is new', () => {
    write(old.replace('ready', 'different'));
    expect(run().ok).toBe(false);
  });
  test('new untracked file hazard is new even with identical snippet', () => {
    write(old, 'new.test.js');
    expect(run().violations.map(v => v.file)).toEqual(['tests/new.test.js']);
  });
  test('staged candidate differs from HEAD and is checked in full snapshot layout', () => {
    write(old + 'delay(10);'); git(['add', '.']);
    expect(run().violations.map(v => v.rule)).toEqual(['fixed-sleep']);
  });
  test('unavailable base fails closed, explicit base convention is honored', () => {
    git(['update-ref', '-d', 'refs/remotes/origin/master']);
    expect(run).toThrow('COMPARISON_BASE_UNAVAILABLE');
    expect(checkIncremental({ root, env: { LOCAL_CI_COMPARISON_BASE: 'HEAD' } }).ok).toBe(true);
    expect(() => checkIncremental({ root, env: { LOCAL_CI_COMPARISON_BASE: 'missing' } })).toThrow('COMPARISON_BASE_UNAVAILABLE');
  });
  test('conditional loop assertions are still strict findings', () => {
    const source = 'test("loop", () => { for (const item of items) { if (item) expect(item).toBe(1); } });';
    expect(checkSource(source, 'tests/loop.test.js').map(v => v.rule)).toContain('conditional-assertion');
    write(source, 'loop.test.js');
    expect(run().ok).toBe(false);
  });
  test('CLI default discloses legacy; --all and explicit files retain full checking', () => {
    const cli = path.resolve(__dirname, '../scripts/check-test-hygiene.js');
    const invoke = args => spawnSync(process.execPath, [cli, '--root', root, ...args], {
      encoding: 'utf8', env: { ...process.env, LOCAL_CI_COMPARISON_BASE: 'origin/master' }
    });
    expect(invoke([]).status).toBe(0);
    expect(invoke([]).stdout).toContain('1 unchanged findings');
    expect(invoke(['--all']).status).toBe(1);
    expect(invoke(['tests/case.test.js']).status).toBe(1);
    git(['update-ref', '-d', 'refs/remotes/origin/master']);
    expect(invoke([]).status).toBe(1);
  });
});

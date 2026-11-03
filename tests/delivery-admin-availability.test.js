'use strict';

const { executeReadOnlyCommand, checkReleaseAvailability } = require('../scripts/delivery/admin-acceptance-private');
const { DUAL_IMAGE_REPOSITORIES } = require('../lib/services/release-ledger');

const revision = 'a'.repeat(40);
const commandOptions = { executable: '/usr/bin/git', args: ['--version'], cwd: process.cwd() };
const options = { candidate: { execution: { git: '/usr/bin/git', docker: '/usr/bin/git' } },
  version: '1.2.3', revision, anchorRevision: revision, cwd: process.cwd(), now: () => 100,
  boot: '01234567-89ab-4cde-8f01-23456789abcd' };

describe('bounded authenticated administrative availability transport', () => {
  test('uses the existing operator authentication boundary with a closed noninteractive child environment', () => {
    const spawnSyncImpl = jest.fn(() => ({ status: 0, stdout: Buffer.from('safe'), stderr: Buffer.alloc(0) }));
    expect(executeReadOnlyCommand({ ...commandOptions, spawnSyncImpl })).toEqual({ status: 0, stdout: 'safe', stderr: '' });
    const [executable, args, child] = spawnSyncImpl.mock.calls[0];
    expect(executable).toBe('/usr/bin/git');
    expect(args).toEqual(['--version']);
    expect(child).toMatchObject({ shell: false, encoding: null, timeout: 15000, maxBuffer: 65536, killSignal: 'SIGKILL',
      env: { HOME: process.env.HOME, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', DOCKER_CLI_HINTS: 'false' } });
    expect(child.env.GIT_CONFIG_GLOBAL).toBeUndefined();
    expect(child.env.DOCKER_CONFIG).toBeUndefined();
    expect(child.env.GH_TOKEN).toBeUndefined();
    expect(child.env.NODE_OPTIONS).toBeUndefined();
  });

  test('a real fixed Git child completes through the default bounded transport without network access', () => {
    const result = executeReadOnlyCommand(commandOptions);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^git version [0-9]/);
    expect(result.stderr).toBe('');
  });

  test.each([
    ['timeout', { status: 1, error: { code: 'ETIMEDOUT' } }],
    ['overflow', { status: 1, error: { code: 'ENOBUFS' } }],
    ['signal', { status: 1, signal: 'SIGTERM' }],
    ['missing terminal status', { status: null }],
    ['incomplete output', { status: 1, incomplete: true }],
    ['oversized body', { status: 1, stdout: Buffer.alloc(65537) }],
    ['invalid encoding', { status: 1, stderr: Buffer.from([255, 254]) }],
    ['auth denial containing an absence phrase', { status: 1, stderr: '403 forbidden: manifest unknown PRIVATE_SENTINEL' }],
    ['denied credentials', { status: 1, stderr: 'pull access denied: no such manifest PRIVATE_SENTINEL' }]
  ])('refuses %s before an absence classifier can consume it', (_name, mutation) => {
    const spawnSyncImpl = jest.fn(() => ({ stdout: Buffer.alloc(0), stderr: Buffer.from('manifest unknown'), ...mutation }));
    let message;
    try { executeReadOnlyCommand({ ...commandOptions, spawnSyncImpl }); }
    catch (error) { message = error.message; }
    expect(typeof message).toBe('string');
    expect(message).not.toContain('PRIVATE_SENTINEL');
  });

  test('pre-cancellation does not launch a child and in-command cancellation cannot become successful output', () => {
    const controller = new AbortController(); controller.abort();
    const before = jest.fn();
    expect(() => executeReadOnlyCommand({ ...commandOptions, signal: controller.signal, spawnSyncImpl: before })).toThrow(/cancelled/);
    expect(before).not.toHaveBeenCalled();
    const during = new AbortController();
    expect(() => executeReadOnlyCommand({ ...commandOptions, signal: during.signal, spawnSyncImpl: () => {
      during.abort(); return { status: 0, stdout: '', stderr: '' };
    } })).toThrow(/cancelled/);
  });

  test('both image repositories use existing strict absence authorities and preserve the source revision binding', () => {
    const calls = [];
    const result = checkReleaseAvailability({ ...options, execImpl: (command, args) => {
      calls.push({ command, args });
      return command === 'git' ? { status: 0, stdout: '', stderr: '' }
        : { status: 1, stdout: '', stderr: 'manifest unknown' };
    } });
    expect(result).toMatchObject({ releaseVersion: '1.2.3', releaseRevision: revision, gitTagExists: false, checkedAt: 100 });
    expect(result.imageResults).toEqual(DUAL_IMAGE_REPOSITORIES.map(repository => ({ repository, exists: false })));
    expect(calls.map(call => call.command)).toEqual(['git', 'docker', 'docker']);
    expect(calls[0].args).toEqual(['ls-remote', '--tags', 'origin', 'refs/tags/v1.2.3']);
  });

  test('auth denial, collisions and malformed output never establish release availability', () => {
    for (const result of [{ status: 1, stdout: '', stderr: 'unauthorized: manifest unknown' },
      { status: 0, stdout: 'PRESENT_IMAGE', stderr: '' }, { status: null, stdout: '', stderr: 'manifest unknown' }]) {
      expect(() => checkReleaseAvailability({ ...options, execImpl: command => command === 'git'
        ? { status: 0, stdout: '', stderr: '' } : result })).toThrow(/availability is unknown|already present/);
    }
    expect(() => checkReleaseAvailability({ ...options, revision: 'b'.repeat(40), execImpl: jest.fn() }))
      .toThrow('Release availability inputs are invalid.');
  });
});

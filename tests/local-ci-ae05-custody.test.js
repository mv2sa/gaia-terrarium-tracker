'use strict';

jest.mock('../scripts/local-ci/ae03/state', () => ({ validateGrant: jest.fn() }));
jest.mock('../scripts/local-ci/ae05/dagu-profile', () => ({
  validateBinary: jest.fn(),
  templates: (dir, options) => ({ config: JSON.stringify({ dir, ...options }), base: '{}', workflow: 'fixed' }),
}));
jest.mock('../scripts/local-ci/candidate-inputs', () => ({
  ...jest.requireActual('../scripts/local-ci/candidate-inputs'), git: jest.fn(),
}));
jest.mock('../scripts/local-ci/delivery-supervision', () => ({
  ...jest.requireActual('../scripts/local-ci/delivery-supervision'),
  identity: jest.fn(pid => jest.requireActual('../scripts/local-ci/delivery-supervision').identity(pid)),
}));
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git } = require('../scripts/local-ci/candidate-inputs');
const { bootId } = require('../scripts/local-ci/gate-receipt');
const { nativeHostView } = require('../scripts/local-ci/ae03/host-binding');
const { identity } = require('../scripts/local-ci/delivery-supervision');
const { assertCoordinatorHost, assertDispatcherHost } = require('../scripts/local-ci/ae05/host-custody');
const { bindDispatcher } = require('../scripts/local-ci/ae05/dispatcher');
const { readGrantPlan } = require('../scripts/local-ci/ae05/window-plan');
const { prepareProfile, loadProfile } = require('../scripts/local-ci/ae05/managed-profile');

let root, plan, filename, coordinatorGitDir, coordinatorDirectory;
const realpath = fs.realpathSync.bind(fs);
const coordinatorSource = path.resolve(__dirname, '..');
const worker = '/some/scripts/local-ci/ae05/cli.js';
function mkdir(name) { const dir = path.join(root, name); fs.mkdirSync(dir, { mode: 0o700 }); return dir; }
function write(file, value) { fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); }

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'custody-'));
  const cwd = mkdir('checkout'), common = mkdir('common'), gitDir = mkdir('gitdir');
  coordinatorDirectory = mkdir('coordinator');
  coordinatorGitDir = mkdir('coordinator-git');
  const coordinatorCommon = mkdir('coordinator-common');
  jest.spyOn(fs, 'realpathSync').mockImplementation((name, ...rest) =>
    name === coordinatorSource ? coordinatorDirectory : realpath(name, ...rest));
  plan = { boot: bootId(), hostView: nativeHostView(), capacity: 1, cgroupParent: '/unused',
    commonDirectory: common, dagu: '/unused/dagu', profileDirectory: mkdir('profile'), profilePort: 19872,
    socketDirectory: mkdir('socket'), stateDirectory: mkdir('state'), inputDirectory: mkdir('input'), serial: false,
    entries: [{ slot: 1, requiredBytes: 1, requiredInodes: 1, requiredRAM: 1,
      request: { id: 'a'.repeat(32), cwd, scratchParent: mkdir('scratch'),
        candidate: { comparisonBase: 'base' }, expiresAt: Date.now() + 60000, runtimeMs: 1000 } }] };
  git.mockImplementation((dir, args) => {
    const coordinator = dir === coordinatorDirectory;
    if (args.includes('--git-common-dir')) return coordinator ? coordinatorCommon : common;
    if (args.includes('--absolute-git-dir')) return coordinator ? coordinatorGitDir : gitDir;
    return dir;
  });
  filename = path.join(plan.inputDirectory, 'grant.json');
  write(filename, plan);
});

test('grant rejects profile in coordinator checkout even when it is not a worker', () => {
  const nested = path.join(coordinatorDirectory, 'nested');
  fs.mkdirSync(nested, { mode: 0o700 });
  write(filename, { ...plan, profileDirectory: nested });
  expect(() => readGrantPlan(filename)).toThrow('AE05_GRANT_DIRECTORIES_OVERLAP');
});

test('grant rejects profile in coordinator Git directory', () => {
  const nested = path.join(coordinatorGitDir, 'nested');
  fs.mkdirSync(nested, { mode: 0o700 });
  write(filename, { ...plan, profileDirectory: nested });
  expect(() => readGrantPlan(filename)).toThrow('AE05_GRANT_DIRECTORIES_OVERLAP');
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

test('coordinator and process custody bind boot, namespace, tmp and start identity', () => {
  const view = nativeHostView(), boot = bootId();
  const owner = { ...identity(process.pid), boot };
  expect(() => assertCoordinatorHost(view, boot)).not.toThrow();
  expect(() => assertDispatcherHost(owner, view, boot)).not.toThrow();
  expect(() => assertCoordinatorHost({ ...view, tmpInode: view.tmpInode + 1 }, boot)).toThrow();
  expect(() => assertCoordinatorHost(view, 'wrong')).toThrow();
  for (const key of ['tmpInode', 'mountInode', 'pidInode', 'uid']) {
    expect(() => assertDispatcherHost(owner, { ...view, [key]: view[key] + 1 }, boot)).toThrow();
  }
  expect(() => assertDispatcherHost({ ...owner, start: '1' }, view, boot)).toThrow();
  expect(() => assertDispatcherHost({ ...owner, pid: 1 }, view, boot)).toThrow();
  expect(() => assertDispatcherHost({ ...owner, boot: 'wrong' }, view, boot)).toThrow();
});

test('grant enforces exact manifest and forbids cwd and git containment before profile writes', () => {
  expect(readGrantPlan(filename)).toEqual(plan);
  write(filename, { ...plan, extra: true });
  expect(() => readGrantPlan(filename)).toThrow('AE05_GRANT_PLAN_INVALID');
  const nested = path.join(plan.entries[0].request.cwd, 'nested');
  fs.mkdirSync(nested, { mode: 0o700 });
  write(filename, { ...plan, profileDirectory: nested });
  expect(() => readGrantPlan(filename)).toThrow('AE05_GRANT_DIRECTORIES_OVERLAP');
  const gitNested = path.join(plan.commonDirectory, 'nested');
  fs.mkdirSync(gitNested, { mode: 0o700 });
  write(filename, { ...plan, profileDirectory: gitNested });
  expect(() => readGrantPlan(filename)).toThrow('AE05_GRANT_DIRECTORIES_OVERLAP');
  expect(fs.readdirSync(nested)).toEqual([]);
});

test('profile detects tampering and grant replay and consumes only once', () => {
  prepareProfile(plan, worker);
  expect(() => loadProfile({ ...plan, profilePort: 19873 }, worker)).toThrow('AE05_PROFILE_AUTH');
  const loaded = loadProfile(plan, worker);
  loaded.consume();
  expect(() => loaded.consume()).toThrow();
  expect(() => loadProfile(plan, worker)).toThrow('AE05_PROFILE_ALREADY_USED');
  fs.unlinkSync(path.join(plan.profileDirectory, 'consumed.json'));
  fs.writeFileSync(path.join(plan.profileDirectory, 'base.yaml'), 'tampered');
  expect(() => loadProfile(plan, worker)).toThrow('AE05_PROFILE_CHANGED');
});

test('dispatcher rejects manifest shape, mismatched binary and changed namespace', () => {
  const proc = identity(process.pid);
  const file = path.join(plan.inputDirectory, 'dispatcher.json');
  write(file, { boot: plan.boot, pid: proc.pid, start: proc.start, extra: 1 });
  expect(() => bindDispatcher(plan)).toThrow('AE05_DAGU_OWNER_UNKNOWN');
  write(file, { boot: plan.boot, pid: proc.pid, start: proc.start });
  expect(() => bindDispatcher(plan)).toThrow('AE05_DAGU_OWNER_UNKNOWN');
  expect(() => assertDispatcherHost({ ...proc, boot: plan.boot },
    { ...plan.hostView, mountInode: plan.hostView.mountInode + 1 }, plan.boot)).toThrow();
});

test('bindDispatcher accepts only the captured process and rechecks its host view', () => {
  const proc = identity(process.pid);
  identity.mockImplementation(pid => ({ ...jest.requireActual('../scripts/local-ci/delivery-supervision').identity(pid), group: pid }));
  const readFile = fs.readFileSync.bind(fs);
  const exe = `/proc/${proc.pid}/exe`;
  const cmdline = `/proc/${proc.pid}/cmdline`;
  const config = path.join(plan.profileDirectory, 'config.yaml');
  fs.realpathSync.mockImplementation((name, ...rest) => {
    if (name === exe) return plan.dagu;
    if (name === coordinatorSource) return coordinatorDirectory;
    return realpath(name, ...rest);
  });
  jest.spyOn(fs, 'readFileSync').mockImplementation((name, ...rest) => name === cmdline ?
    [plan.dagu, 'start-all', '--config', config, '--context', 'local', ''].join('\0') : readFile(name, ...rest));
  write(path.join(plan.inputDirectory, 'dispatcher.json'), { boot: plan.boot, pid: proc.pid, start: proc.start });
  const bound = bindDispatcher(plan);
  expect(bound).toMatchObject({ pid: proc.pid, start: proc.start, boot: plan.boot });
  expect(() => bindDispatcher({ ...plan, hostView: { ...plan.hostView, tmpInode: plan.hostView.tmpInode + 1 } })).toThrow();
  identity.mockImplementation(pid => jest.requireActual('../scripts/local-ci/delivery-supervision').identity(pid));
});

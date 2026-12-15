'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const {
  createAdminStore,
  contentHash,
  canonicalJsonString,
  MAX_RECORD_BYTES,
  MAX_RECORDS
} = require('../scripts/delivery/admin-store');
const { adminProfileCommandTokens } = require('../scripts/local-ci/admin-profile');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function setupRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-store-test-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { mode: 0o700 });
  execFileSync('/usr/bin/git', ['init', '-b', 'master'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  execFileSync('/usr/bin/git', ['add', 'base.txt'], { cwd: repo, stdio: 'ignore' });
  execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'base'], {
    cwd: repo, stdio: 'ignore'
  });
  const commonDir = execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: repo, encoding: 'utf8'
  }).trim();
  const gitDir = execFileSync('/usr/bin/git', ['rev-parse', '--absolute-git-dir'], {
    cwd: repo, encoding: 'utf8'
  }).trim();
  fs.chmodSync(gitDir, 0o700);
  return { root, repo, gitDir, commonDir };
}

function makeAnchor(context, createdAt = 3000, commands = ALL_STAGE_COMMANDS.map(commandIdentity)) {
  const runId = crypto.randomUUID();
  const bootId = crypto.randomUUID();
  const head = '1'.repeat(40);
  const tree = '2'.repeat(40);
  const baseOid = '3'.repeat(40);
  const sourceCommit = '4'.repeat(40);
  const fingerprint = digest(`fingerprint-${runId}`);
  const components = {
    sourceDigest: digest('source'),
    policyDigest: digest('policy'),
    dependencyDigest: digest('deps'),
    toolchainDigest: digest('toolchain'),
    environmentDigest: digest('environment')
  };
  const receipt = {
    version: 1,
    status: 'passed',
    runId,
    fingerprint,
    candidateTree: tree,
    ...components,
    comparisonBase: baseOid,
    startedAt: 1000,
    endedAt: 2000,
    bootId,
    commands: commands.map(id => ({ id, status: 'pass' }))
  };
  const reviewer = {
    version: 1,
    policy: 'local-independent-v1',
    status: 'terminal',
    disposition: 'approve',
    report: 'Private review report with specific accepted evidence.',
    repo: 'owner/repo',
    head,
    tree,
    baseOid,
    fingerprint,
    runId,
    reviewerIdentity: 'reviewer-user',
    reviewerSession: 'reviewer-session',
    operatorIdentity: 'operator-user',
    operatorSession: 'operator-session',
    authorIdentity: 'author-user',
    authorSession: 'author-session'
  };
  const artifactContents = JSON.stringify(reviewer);
  const body = {
    version: 1,
    kind: 'delivery-admin-anchor',
    mergeOperationId: 'a'.repeat(32),
    sourceCommit,
    sourceTree: tree,
    baseOid,
    repo: 'owner/repo',
    branch: 'feature',
    base: 'master',
    rootReceipt: {
      receiptSha256: digest(JSON.stringify(receipt)),
      rawReceipt: JSON.stringify(receipt),
      startedAt: receipt.startedAt,
      endedAt: receipt.endedAt,
      runId,
      bootId,
      fingerprint,
      head,
      candidateTree: tree,
      comparisonBase: baseOid,
      ...components
    },
    sourceAcceptance: { runId, fingerprint, candidateTree: tree, comparisonBase: baseOid },
    review: {
      artifactSha256: digest(artifactContents),
      artifactContents,
      reviewerIdentity: reviewer.reviewerIdentity,
      reviewerSession: reviewer.reviewerSession,
      operatorIdentity: reviewer.operatorIdentity,
      operatorSession: reviewer.operatorSession,
      authorIdentity: reviewer.authorIdentity,
      authorSession: reviewer.authorSession
    },
    proof: {
      repo: 'owner/repo', head, tree, branch: 'feature', base: 'master', baseOid,
      number: 42, mergedCommit: sourceCommit, mergedTree: tree, parent: baseOid
    },
    originContext: {
      cwd: context.repo,
      gitDir: context.gitDir,
      commonDir: context.commonDir,
      bootId,
      createdAt
    }
  };
  return { anchorId: contentHash(body), ...body };
}

function markerFor(recordKind, record) {
  const id = record.anchorId || record.evidenceId;
  const bytes = Buffer.from(canonicalJsonString(record));
  const body = {
    version: 1,
    kind: 'delivery-admin-completion',
    recordKind,
    recordId: id,
    recordSha256: digest(bytes)
  };
  return canonicalJsonString({ ...body, markerSha256: digest(canonicalJsonString(body)) });
}

function prepopulateAnchors(store, first, count) {
  fs.mkdirSync(store.registryDir, { mode: 0o700 });
  fs.mkdirSync(store.anchorsDir, { mode: 0o700 });
  for (let index = 0; index < count; index++) {
    const body = { ...first, originContext: { ...first.originContext, createdAt: first.originContext.createdAt + index } };
    delete body.anchorId;
    const record = { anchorId: contentHash(body), ...body };
    const json = canonicalJsonString(record);
    const file = path.join(store.anchorsDir, `${record.anchorId}.json`);
    fs.writeFileSync(file, json, { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(path.join(store.anchorsDir, `${record.anchorId}.complete`), markerFor('anchor', record), {
      mode: 0o600, flag: 'wx'
    });
  }
}

function previousCommands(generation = 'serial-visual') {
  const beforeSentry = generation === 'pre-sentry';
  const oldBrowser = generation === 'pre-sentry' || generation === 'serial-browser';
  return ALL_STAGE_COMMANDS.filter(command => !beforeSentry || command.id !== 'check-vendor-sentry').map(command => {
    if (command.stage === 'browser' && oldBrowser) {
      const args = [...command.run.args.slice(0, 3), command.id === 'test-smoke' ? '--workers=4' : '--workers=1'];
      return commandIdentity({ ...command, run: { cmd: 'npm', args } });
    }
    if (command.stage === 'visual') {
      const args = command.run.args.filter(arg => !arg.startsWith('--output='));
      return commandIdentity({ ...command, run: { cmd: command.run.cmd, args } });
    }
    return commandIdentity(command);
  });
}

const previousManifest = 'ece157d7f24ee55ce2d7f8f09637d19467e21957';
function manifestEntry(blob = previousManifest) {
  return `100644 blob ${blob}   16045\tscripts/local-ci/command-manifest.js\0`;
}

describe('delivery-admin-store', () => {
  let context;
  let store;
  beforeEach(() => {
    context = setupRepo();
    store = createAdminStore({ commonDir: context.commonDir });
  });
  afterEach(() => fs.rmSync(context.root, { recursive: true, force: true }));

  test.each([
    [previousManifest, 'serial-visual'],
    ['b16bbe0aa12bd3a973d317f27bad4807452a8fa8', 'serial-browser'],
    ['d6e059696b1bab4a286283a0efa3d835f1cf284f', 'serial-browser'],
    ['300828539f591a803fa248e74fc7685aae11053d', 'pre-sentry']
  ])('existing complete history at manifest %s coexists with a new anchor without conferring current acceptance', (blob, generation) => {
    const prior = makeAnchor(context, 3000, previousCommands(generation));
    prepopulateAnchors(store, prior, 1);
    const gitImpl = jest.fn(() => manifestEntry(blob));
    const mixed = createAdminStore({ commonDir: context.commonDir, gitImpl });
    const oldPath = path.join(store.anchorsDir, `${prior.anchorId}.json`);
    const before = fs.statSync(oldPath);
    const current = makeAnchor(context);
    expect(mixed.writeAnchor(current)).toEqual({ id: current.anchorId, existing: false });
    expect(mixed.listAnchors().sort()).toEqual([prior.anchorId, current.anchorId].sort());
    expect(mixed.readHistoricalAnchor(prior.anchorId)).toEqual(prior);
    expect(mixed.readAnchor(current.anchorId)).toEqual(current);
    expect(gitImpl).toHaveBeenCalledWith('/usr/bin/git',
      ['--no-replace-objects', '--git-dir', context.commonDir, 'ls-tree', '-lz', prior.sourceTree, '--', 'scripts/local-ci/command-manifest.js'],
      expect.objectContaining({ env: expect.objectContaining({ GIT_NO_LAZY_FETCH: '1' }) }));
    expect(() => mixed.readAnchor(prior.anchorId)).toThrow(/current canonical/);
    expect(() => mixed.writeAnchor(prior)).toThrow(/current canonical/);
    expect(() => mixed.validateAnchorSchema(prior)).toThrow(/current canonical/);
    expect(fs.readFileSync(oldPath, 'utf8')).toBe(canonicalJsonString(prior));
    expect(fs.statSync(oldPath)).toMatchObject({ ino: before.ino, mtimeMs: before.mtimeMs });
    expect(fs.existsSync(path.join(store.registryDir, 'publisher.lock'))).toBe(false);
  });

  test.each([
    ['unknown manifest', manifestEntry('0'.repeat(40))],
    ['current parallel visual manifest', manifestEntry('f1d74e28950bf4d7386505fef069cbd8559fc266')],
    ['wrong command generation', manifestEntry('300828539f591a803fa248e74fc7685aae11053d')],
    ['previous browser generation', manifestEntry('b16bbe0aa12bd3a973d317f27bad4807452a8fa8')],
    ['symlink', manifestEntry().replace('100644', '120000')],
    ['missing object', manifestEntry().replace('16045', 'missing')],
    ['absent path', '']
  ])('refuses historical receipts with %s', (_label, entry) => {
    const prior = makeAnchor(context, 3000, previousCommands());
    prepopulateAnchors(store, prior, 1);
    const mixed = createAdminStore({ commonDir: context.commonDir, gitImpl: () => entry });
    expect(() => mixed.listAnchors()).toThrow(/Historical full-gate/);
    expect(() => mixed.readHistoricalAnchor(prior.anchorId)).toThrow(/Historical full-gate/);
  });

  test.each([
    ['a missing command', commands => commands.pop()],
    ['reordered commands', commands => commands.reverse()],
    ['a failed outcome', commands => { commands[0].status = 'fail'; }]
  ])('rehashed history with %s fails closed even with the right historical manifest', (_label, change) => {
    const prior = makeAnchor(context, 3000, previousCommands());
    const receipt = JSON.parse(prior.rootReceipt.rawReceipt);
    change(receipt.commands);
    prior.rootReceipt.rawReceipt = JSON.stringify(receipt);
    prior.rootReceipt.receiptSha256 = digest(prior.rootReceipt.rawReceipt);
    prepopulateAnchors(store, prior, 1);
    const mixed = createAdminStore({ commonDir: context.commonDir, gitImpl: () => manifestEntry() });
    expect(() => mixed.writeAnchor(makeAnchor(context))).toThrow(/Historical full-gate/);
    expect(fs.existsSync(path.join(store.registryDir, 'publisher.lock'))).toBe(true);
    expect(() => mixed.listAnchors()).toThrow(/publisher/);
  });

  test('validates input before creating storage and writes private records with marker last', () => {
    expect(fs.existsSync(store.registryDir)).toBe(false);
    expect(() => store.writeAnchor({})).toThrow(/field set|anchor identity/i);
    expect(fs.existsSync(store.registryDir)).toBe(false);

    const events = [];
    const tracedFs = new Proxy(fs, {
      get(target, key) {
        if (key === 'openSync') return (file, flags, mode) => {
          if (flags & fs.constants.O_CREAT) events.push(path.basename(file));
          return fs.openSync(file, flags, mode);
        };
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const tracedStore = createAdminStore({ commonDir: context.commonDir, fsImpl: tracedFs });
    const anchor = makeAnchor(context);
    expect(tracedStore.writeAnchor(anchor)).toEqual({ id: anchor.anchorId, existing: false });
    const markerIndex = events.indexOf(`${anchor.anchorId}.complete`);
    const recordIndex = events.indexOf(`${anchor.anchorId}.json`);
    expect(recordIndex).toBeGreaterThan(-1);
    expect(markerIndex).toBeGreaterThan(recordIndex);
    expect(tracedStore.listAnchors()).toEqual([anchor.anchorId]);
    expect(fs.statSync(path.join(store.anchorsDir, `${anchor.anchorId}.json`)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(store.anchorsDir).mode & 0o777).toBe(0o700);
  });

  test('recognizes an identical complete record without overwriting it', () => {
    const anchor = makeAnchor(context);
    store.writeAnchor(anchor);
    const file = path.join(store.anchorsDir, `${anchor.anchorId}.json`);
    const before = fs.statSync(file);
    expect(store.writeAnchor(anchor)).toEqual({ id: anchor.anchorId, existing: true });
    const after = fs.statSync(file);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  test('rejects altered markers, invalid filenames, and incomplete records without repair', () => {
    const anchor = makeAnchor(context);
    store.writeAnchor(anchor);
    const marker = path.join(store.anchorsDir, `${anchor.anchorId}.complete`);
    fs.writeFileSync(marker, '{}', { mode: 0o600 });
    expect(() => store.readAnchor(anchor.anchorId)).toThrow(/canonical|marker|field set/);

    fs.writeFileSync(marker, markerFor('anchor', anchor), { mode: 0o600 });
    fs.unlinkSync(marker);
    expect(() => store.readAnchor(anchor.anchorId)).toThrow();
    const another = makeAnchor(context, 3100);
    expect(() => store.writeAnchor(another)).toThrow(/incomplete record/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('binds the internal record ID to both stored filenames', () => {
    const anchor = makeAnchor(context);
    store.writeAnchor(anchor);
    const replacementId = 'f'.repeat(64);
    fs.renameSync(path.join(store.anchorsDir, `${anchor.anchorId}.json`),
      path.join(store.anchorsDir, `${replacementId}.json`));
    fs.renameSync(path.join(store.anchorsDir, `${anchor.anchorId}.complete`),
      path.join(store.anchorsDir, `${replacementId}.complete`));
    expect(() => store.readAnchor(replacementId)).toThrow(/marker binding mismatch|Filename and internal record ID/);
  });

  test.each(['symlink', 'hardlink'])('rejects unsafe record inode: %s', kind => {
    const anchor = makeAnchor(context);
    store.writeAnchor(anchor);
    const file = path.join(store.anchorsDir, `${anchor.anchorId}.json`);
    if (kind === 'symlink') {
      const saved = `${file}.saved`;
      fs.renameSync(file, saved);
      fs.symlinkSync(saved, file);
    } else {
      fs.linkSync(file, `${file}.extra`);
    }
    expect(() => store.readAnchor(anchor.anchorId)).toThrow(/private single-link|unsafe|changed/i);
  });

  test('rejects unsafe common-directory ancestry and unsafe output parent without permission repair', () => {
    const unsafe = path.join(context.root, 'unsafe');
    fs.mkdirSync(unsafe, { mode: 0o777 });
    fs.chmodSync(unsafe, 0o777);
    expect(() => createAdminStore({ commonDir: unsafe })).toThrow(/Untrusted|writable/i);
    expect(fs.statSync(unsafe).mode & 0o777).toBe(0o777);
    const link = path.join(context.root, 'common-link');
    fs.symlinkSync(context.commonDir, link);
    expect(() => createAdminStore({ commonDir: link })).toThrow(/Untrusted|symlink/i);
    const publicOutput = path.join(context.root, 'public-output');
    fs.mkdirSync(publicOutput, { mode: 0o755 });
    fs.chmodSync(publicOutput, 0o755);
    expect(() => store.assertExclusiveTarget(path.join(publicOutput, 'anchor.json'))).toThrow(/0700/);
    expect(fs.statSync(publicOutput).mode & 0o777).toBe(0o755);
  });

  test('blocks an existing or interrupted publisher lock instead of reclaiming it', () => {
    fs.mkdirSync(store.registryDir, { mode: 0o700 });
    const lock = path.join(store.registryDir, 'publisher.lock');
    fs.mkdirSync(lock, { mode: 0o700 });
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(lock, 'owner.json'), canonicalJsonString({ version: 1, token }), { mode: 0o600 });
    const anchor = makeAnchor(context);
    expect(() => store.writeAnchor(anchor)).toThrow(/EEXIST|file already exists|already exists/i);
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.existsSync(path.join(store.anchorsDir, `${anchor.anchorId}.json`))).toBe(false);
  });

  test('enforces bounded record size and persistent record-count capacity', () => {
    const anchor = makeAnchor(context);
    store.writeAnchor(anchor);
    const recordFile = path.join(store.anchorsDir, `${anchor.anchorId}.json`);
    fs.writeFileSync(recordFile, 'x'.repeat(MAX_RECORD_BYTES + 1), { mode: 0o600 });
    expect(() => store.readAnchor(anchor.anchorId)).toThrow(/bounded|byte limit/i);

    fs.rmSync(store.registryDir, { recursive: true, force: true });
    const cleanStore = createAdminStore({ commonDir: context.commonDir });
    const first = makeAnchor(context);
    prepopulateAnchors(cleanStore, first, MAX_RECORDS);
    const last = makeAnchor(context, first.originContext.createdAt + MAX_RECORDS + 2);
    expect(() => cleanStore.writeAnchor(last)).toThrow(/capacity exceeded/);
    expect(fs.existsSync(path.join(cleanStore.anchorsDir, `${last.anchorId}.json`))).toBe(false);
    expect(fs.existsSync(path.join(cleanStore.registryDir, 'publisher.lock'))).toBe(false);
  });

  test('writes and reads exact versioned administrative evidence bound to a local anchor', () => {
    const anchor = makeAnchor(context);
    store.writeAnchor(anchor);
    const body = {
      version: 1,
      kind: 'administrative-acceptance',
      validationRunId: crypto.randomUUID(),
      anchorId: anchor.anchorId,
      acceptanceClass: 'project-closeout-v1',
      predecessorOperationId: null,
      predecessorEvidenceId: null,
      predecessorProof: null,
      head: anchor.rootReceipt.head,
      tree: anchor.sourceTree,
      comparisonBase: anchor.sourceCommit,
      fingerprint: anchor.rootReceipt.fingerprint,
      componentDigests: {
        sourceDigest: anchor.rootReceipt.sourceDigest,
        policyDigest: anchor.rootReceipt.policyDigest,
        dependencyDigest: anchor.rootReceipt.dependencyDigest,
        toolchainDigest: anchor.rootReceipt.toolchainDigest,
        environmentDigest: anchor.rootReceipt.environmentDigest
      },
      classification: {
        version: 1,
        acceptanceClass: 'project-closeout-v1',
        baseTree: '5'.repeat(40),
        candidateTree: anchor.sourceTree,
        changedPaths: ['docs/projects/project-test.md']
      },
      commands: adminProfileCommandTokens('project-closeout-v1'),
      outcomes: adminProfileCommandTokens('project-closeout-v1').map(id => ({
        id, status: 'pass', exitCode: 0, signal: null, durationMs: 10
      })),
      availability: null,
      status: 'passed',
      times: { startedAt: 3001, endedAt: 3011, durationMs: 10, expiresAt: 3600000 },
      boot: anchor.originContext.bootId
    };
    const evidence = { evidenceId: contentHash(body), ...body };
    store.writeEvidence(evidence);
    expect(store.readEvidence(evidence.evidenceId)).toEqual(evidence);
    expect(store.listEvidence()).toEqual([evidence.evidenceId]);
  });
});

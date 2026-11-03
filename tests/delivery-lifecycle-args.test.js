'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { HELP, parseDeliveryArgs, prepareInputs } = require('../scripts/delivery/cli-args');
const input = require('../scripts/delivery/cli-inputs');

const id = '0123456789abcdef'.repeat(2);
// Ordinary argument-routing fixtures are isolated from the outer gate's design
// assertion; assertion-specific tests provide their explicit environment below.
const parse = (args, deps = {}) => prepareInputs(parseDeliveryArgs(args), { env: {}, ...deps });

describe('delivery lifecycle argument boundary', () => {
  let dir, pin, pinFile, titleFile, bodyFile;
  const file = (directory, name, value) => {
    const target = path.join(directory, name);
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    return target;
  };
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-lifecycle-args-')));
    fs.chmodSync(dir, 0o700);
    pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'feature/test', base: 'master', baseOid: 'c'.repeat(40) };
    pinFile = file(dir, 'pin', pin);
    titleFile = file(dir, 'title', 'Literal title');
    bodyFile = file(dir, 'body', 'Literal $(not-executed) body');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['preflight', []], ['preflight', ['--scratch-parent']],
    ['source status', []], ['source status', ['--state-dir']],
    ['source reconcile', []], ['source reconcile', ['--state-dir']]
  ])('prepares exact observational/diagnostic shape: %s %j', (action, optional) => {
    const args = [...action.split(' '), '--cwd', dir];
    const options = { cwd: dir };
    if (action === 'source reconcile') { args.push('--operation-id', id); options.operationId = id; }
    if (optional.length) {
      args.push(optional[0], dir);
      options[optional[0] === '--scratch-parent' ? 'scratchParent' : 'stateDir'] = dir;
    }
    expect(parse(args)).toEqual({ action, options });
  });

  it.each(['source status', 'source reconcile'])('%s reads no pin, receipt or current candidate and never writes', action => {
    const reads = jest.spyOn(input, 'readPrivate');
    const writes = ['mkdirSync', 'writeFileSync', 'appendFileSync', 'chmodSync', 'renameSync', 'unlinkSync', 'openSync']
      .map(name => jest.spyOn(fs, name));
    const args = [...action.split(' '), '--cwd', dir, '--state-dir', dir];
    if (action.endsWith('reconcile')) args.push('--operation-id', id);
    parse(args);
    expect(reads).not.toHaveBeenCalled();
    for (const spy of writes) expect(spy).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir).sort()).toEqual(['body', 'pin', 'title']);
  });

  it.each(['preflight', 'source status', 'source reconcile'])('supports non-operational help for %s', action => {
    expect(parse([...action.split(' '), '--help'])).toEqual({ help: true });
  });

  it('documents diagnostic and successor authority boundaries', () => {
    expect(HELP).toContain('diagnostic; never grants acceptance');
    expect(HELP).toContain('Source status/reconcile never write, replay, unlock or grant acceptance/authorization.');
    expect(HELP).toContain('fresh authorization and exact historical merge-only proof');
    expect(HELP).toContain('existing canonical caller-owned mode-0700 directory');
  });

  it.each([
    ['preflight', '--force'], ['preflight', '--tests', 'x'], ['preflight', '--exec', 'sh'],
    ['preflight', '--scratch-parent'], ['preflight', '--scratch-parent=/tmp'],
    ['preflight', '--scratch-parent', '/tmp', '--scratch-parent', '/tmp'],
    ['preflight', '--help', '--cwd', '/tmp'], ['source', 'reconcile'],
    ['source', 'status', '--pin', '/unused'], ['source', 'status', '--operation-id', id],
    ['source', 'status', '--after-operation', id], ['source', 'reconcile', '--operation-id'],
    ['source', 'reconcile', '--operation-id', id, '--operation-id', id],
    ['source', 'reconcile', '--operation-id', id, '--pin', '/unused'],
    ['source', 'reconcile', '--operation-id', id, '--after-operation', id],
    ['source', 'status', '--state-dir', '/tmp', '--state-dir', '/tmp'],
    ['source', 'status', '--state-dir', 'bad\0path'], ['source', 'status', '--state-dir'],
    ['source', 'push', '--pin', '/unused', '--after-operation', id, '--after-operation', id],
    ['source', 'pr', '--pin', '/unused', '--title-file', '/unused', '--body-file', '/unused', '--operation-id', id],
    ['source', 'merge', '--pin', '/unused', '--number', '1', '--operation-id', id],
    ['source', 'push', '--pin', '/unused', '--operation-id', id]
  ])('rejects unknown, malformed, duplicate or unauthorized flags: %j', (...args) => {
    expect(() => parseDeliveryArgs(args)).toThrow('DELIVERY_INPUT');
  });

  it.each(['source inspect', 'validate', 'deploy plan', 'deploy approve', 'deploy apply', 'deploy verify', 'deploy recover', 'gate status', 'deploy readiness', 'change impact', 'artifact scaffold'])
  ('rejects lifecycle flags on %s', action => {
    for (const flag of ['--state-dir', '--operation-id', '--after-operation']) {
      expect(() => parseDeliveryArgs([...action.split(' '), flag, id])).toThrow('DELIVERY_INPUT');
    }
  });

  it('prepares gate status arguments', () => {
    expect(parse(['gate', 'status', '--cwd', dir])).toEqual({
      action: 'gate status',
      options: { cwd: dir }
    });
  });

  it('prepares deploy readiness arguments with private request file', () => {
    const reqFile = file(dir, 'request.json', {
      installation: dir,
      stateDir: dir,
      context: 'default',
      projectName: 'terrarium',
      composeFiles: ['docker-compose.yml', 'docker-compose.internal.yml'],
      healthUrl: 'http://127.0.0.1/api/version',
      target: {
        ref: 'ghcr.io/owner/repo@sha256:' + 'a'.repeat(64),
        platform: 'linux/amd64',
        version: '1.0.0',
        revision: 'b'.repeat(40),
        dataFormat: 2
      }
    });
    const parsed = parse(['deploy', 'readiness', '--request', reqFile, '--cwd', dir]);
    expect(parsed.action).toBe('deploy readiness');
    expect(parsed.options.request.installation).toBe(dir);
  });

  it('prepares change impact arguments with base and commit refs', () => {
    const parsed = parse(['change', 'impact', '--base', 'master', '--commit', 'feature', '--cwd', dir]);
    expect(parsed).toEqual({
      action: 'change impact',
      options: { cwd: dir, base: 'master', commit: 'feature' }
    });
  });

  it('prepares artifact scaffold arguments with valid workspace directory', () => {
    const wsDir = path.join(dir, 'workspace');
    const parsed = parse(['artifact', 'scaffold', '--workspace', wsDir, '--cwd', dir]);
    expect(parsed).toEqual({
      action: 'artifact scaffold',
      options: { cwd: dir, workspace: wsDir }
    });
  });

  it.each(['', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), 'g'.repeat(32), ` ${id}`, `${id}\n`, '../operation', '0'.repeat(40), 'a\0b'])
  ('rejects malformed operation IDs before reading private inputs: %j', value => {
    const read = jest.spyOn(input, 'readPrivate');
    expect(() => parse(['source', 'reconcile', '--operation-id', value])).toThrow();
    for (const action of ['push', 'pr', 'merge']) {
      const args = ['source', action, '--pin', '/unused'];
      if (action === 'pr') args.push('--title-file', '/unused', '--body-file', '/unused');
      if (action === 'merge') args.push('--number', '1');
      expect(() => parse([...args, '--after-operation', value])).toThrow();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['relative', 'unnormalized', 'trailing-slash', 'missing', 'file', 'public', 'special-mode', 'symlink', 'symlink-parent', 'unsafe-parent', 'wrong-owner', 'foreign-parent'])
  ('refuses unsafe external state directory: %s', kind => {
    let target = dir;
    if (kind === 'relative') target = 'relative';
    if (kind === 'unnormalized') target = `${dir}/../${path.basename(dir)}`;
    if (kind === 'trailing-slash') target = `${dir}/`;
    if (kind === 'missing') target = path.join(dir, 'missing');
    if (kind === 'file') target = pinFile;
    if (kind === 'public') fs.chmodSync(dir, 0o755);
    if (kind === 'special-mode') fs.chmodSync(dir, 0o1700);
    if (kind === 'symlink' || kind === 'symlink-parent') {
      const alias = path.join(dir, 'alias');
      fs.symlinkSync(dir, alias);
      target = kind === 'symlink' ? alias : path.join(alias, 'child');
      if (kind === 'symlink-parent') fs.mkdirSync(path.join(dir, 'child'), { mode: 0o700 });
    }
    if (kind === 'unsafe-parent') {
      target = path.join(dir, 'child'); fs.mkdirSync(target, { mode: 0o700 }); fs.chmodSync(dir, 0o777);
    }
    if (kind === 'wrong-owner' || kind === 'foreign-parent') {
      if (kind === 'foreign-parent') { target = path.join(dir, 'child'); fs.mkdirSync(target, { mode: 0o700 }); }
      const original = fs.lstatSync;
      jest.spyOn(fs, 'lstatSync').mockImplementation(name => {
        const stat = original(name);
        if (name === dir) stat.uid = process.getuid() + 1;
        return stat;
      });
    }
    const mkdir = jest.spyOn(fs, 'mkdirSync');
    for (const action of ['status', 'reconcile']) {
      const args = ['source', action, '--cwd', dir, '--state-dir', target];
      if (action === 'reconcile') args.push('--operation-id', id);
      expect(() => parse(args)).toThrow();
    }
    expect(mkdir).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, 'missing'))).toBe(false);
  });

  it.each(['push', 'pr', 'merge'])('preserves every existing %s option combination with independent lifecycle flags', action => {
    const ack = { repo: pin.repo, head: pin.head, tree: pin.tree, base: pin.base, baseOid: pin.baseOid,
      owner: 'operator', acknowledged: true, requiredChecks: [], session: 'operator-session', authorSession: 'author-session' };
    const ackFile = file(dir, 'ack', ack);
    const artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve', report: 'Independent approved review',
      repo: pin.repo, head: pin.head, tree: pin.tree, baseOid: pin.baseOid, fingerprint: 'd'.repeat(64), runId: 'run-1',
      reviewerIdentity: 'reviewer', reviewerSession: 'review-session', operatorIdentity: 'operator', operatorSession: ack.session,
      authorIdentity: 'author', authorSession: ack.authorSession };
    const raw = JSON.stringify(artifact);
    const review = { artifactPath: file(dir, 'artifact', raw), artifactSha256: crypto.createHash('sha256').update(raw).digest('hex'),
      reviewerIdentity: artifact.reviewerIdentity, reviewerSession: artifact.reviewerSession, operatorSession: ack.session, authorSession: ack.authorSession };
    const reviewFile = file(dir, 'review', review);
    for (const mergeMode of action === 'merge' ? ['default', 'ack', 'local'] : ['default']) {
      for (const state of [false, true]) for (const after of [false, true]) {
        const args = ['source', action, '--cwd', dir, '--pin', pinFile];
        const options = { cwd: dir, pin };
        if (action === 'pr') { args.push('--title-file', titleFile, '--body-file', bodyFile); Object.assign(options, { title: 'Literal title', body: 'Literal $(not-executed) body' }); }
        if (action === 'merge') { args.push('--number', '42'); options.number = 42; }
        if (mergeMode !== 'default') { args.push('--owner-ack', ackFile); options['owner-ack'] = ack; }
        if (mergeMode === 'local') {
          args.push('--review-policy', 'local-independent-v1', '--local-review', reviewFile);
          Object.assign(options, { reviewPolicy: 'local-independent-v1', 'local-review': review });
        }
        if (state) { args.push('--state-dir', dir); options.stateDir = dir; }
        if (after) { args.push('--after-operation', id); options.afterOperationId = id; }
        expect(parse(args)).toEqual({ action: `source ${action}`, options });
      }
    }
  });

  it('parses checkout prepare, release preview and artifact review-package hierarchy exactly', () => {
    expect(parse(['checkout', 'prepare', '--cwd', dir])).toEqual({ action: 'checkout prepare', options: { cwd: dir } });
    const request = file(dir, 'preview-request.json', { version: '1.2.3', revision: 'd'.repeat(40), healthUrl: 'https://example.test/api/version' });
    expect(parse(['release', 'preview', '--request', request, '--cwd', dir])).toEqual({ action: 'release preview',
      options: { cwd: dir, request: { version: '1.2.3', revision: 'd'.repeat(40), healthUrl: 'https://example.test/api/version' } } });
    const identities = { reviewerIdentity: 'reviewer', reviewerSession: 'review-session', operatorIdentity: 'operator',
      operatorSession: 'operator-session', authorIdentity: 'author', authorSession: 'author-session' };
    const identitiesFile = file(dir, 'identities.json', identities);
    const message = file(dir, 'message.json', { version: 1 }, true);
    const workspace = path.join(dir, 'review-workspace');
    expect(parse(['artifact', 'review-package', '--workspace', workspace, '--message', message, '--pin', pinFile,
      '--identities', identitiesFile, '--cwd', dir])).toEqual({ action: 'artifact review-package', options: {
      cwd: dir, workspace, terminalMessageFile: message, pin, identities
    } });
  });

  it('normalizes one trailing title newline and validates issue disposition without altering body', () => {
    const titleWithLF = file(dir, 'title-lf', 'Delivery\n');
    const body = 'Fixes #123, but preserve this exact body.\n';
    const bodyPath = file(dir, 'body-valid', body);
    const dispositionPath = file(dir, 'disposition', { close: ['123'], keepOpen: [] });
    const prepared = parse(['source', 'pr', '--pin', pinFile, '--title-file', titleWithLF, '--body-file', bodyPath,
      '--issue-disposition', dispositionPath, '--cwd', dir]);
    expect(prepared.options.title).toBe('Delivery');
    expect(prepared.options.body).toBe(body);
    expect(prepared.options.issueDisposition).toEqual({ close: ['123'], keepOpen: [] });
    const titleWithCRLF = file(dir, 'title-crlf', 'Delivery\r\n');
    expect(parse(['source', 'pr', '--pin', pinFile, '--title-file', titleWithCRLF, '--body-file', bodyPath,
      '--issue-disposition', dispositionPath, '--cwd', dir]).options.title)
      .toBe('Delivery');
  });

  it('rejects invalid PR issue directives and strict release-preview schemas', () => {
    const title = file(dir, 'title-negated', 'Do not close this\n');
    const body = file(dir, 'body-negated', 'Do not close #123 because it remains open.');
    expect(() => parse(['source', 'pr', '--pin', pinFile, '--title-file', title, '--body-file', body, '--cwd', dir])).toThrow();
    for (const [index, bad] of [
      { version: '1.2.3', revision: 'a'.repeat(40), extra: true },
      { version: '1.2.3', revision: 'short' },
      { version: 'v1.2.3', revision: 'a'.repeat(40) },
      { version: '1.2.3', revision: 'a'.repeat(40), healthUrl: 'https://example.test/api/version?secret=x' }
    ].entries()) {
      const request = file(dir, `bad-request-${index}.json`, bad);
      expect(() => parse(['release', 'preview', '--request', request, '--cwd', dir])).toThrow();
    }
  });

  it('prepares strict administrative commands and explicit evidence selectors', () => {
    const evidence = 'a'.repeat(64), anchor = 'b'.repeat(64);
    expect(parse(['source', 'inspect', '--cwd', dir, '--admin-evidence', evidence])).toEqual({ action: 'source inspect',
      options: { cwd: dir, adminEvidence: evidence } });
    const artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve', report: 'Independent review.',
      repo: pin.repo, head: pin.head, tree: pin.tree, baseOid: pin.baseOid, fingerprint: 'd'.repeat(64), runId: 'review-run',
      reviewerIdentity: 'reviewer', reviewerSession: 'review-session', operatorIdentity: 'operator', operatorSession: 'operator-session',
      authorIdentity: 'author', authorSession: 'author-session' };
    const artifactRaw = JSON.stringify(artifact);
    const artifactPath = file(dir, 'admin-review-artifact.json', artifactRaw);
    const localReview = file(dir, 'admin-local-review.json', { artifactPath,
      artifactSha256: require('crypto').createHash('sha256').update(artifactRaw).digest('hex'), reviewerIdentity: 'reviewer',
      reviewerSession: 'review-session', operatorSession: 'operator-session', authorSession: 'author-session' });
    const exportArgs = ['admin', 'anchor-export', '--cwd', dir, '--operation-id', id, '--local-review', localReview,
      '--output', path.join(dir, 'anchor-export.json')];
    const exported = parse(exportArgs);
    expect(exported.action).toBe('admin anchor-export');
    expect(exported.options).toMatchObject({ cwd: dir, operationId: id, output: path.join(dir, 'anchor-export.json') });
    expect(exported.options.localReview).toHaveProperty('artifactPath');
    const imported = file(dir, 'anchor-import.json', '{}');
    expect(parse(['admin', 'anchor-import', '--cwd', dir, '--input', imported])).toEqual({ action: 'admin anchor-import',
      options: { cwd: dir, input: imported } });
    expect(parse(['admin', 'validate', '--cwd', dir, '--class', 'release-reservation-v1', '--anchor', anchor,
      '--predecessor-operation', id, '--scratch-parent', dir])).toEqual({ action: 'admin validate', options: {
      cwd: dir, acceptanceClass: 'release-reservation-v1', anchorId: anchor, predecessorOperationId: id, scratchParent: dir
    } });
  });

  it('rejects malformed or out-of-scope admin-evidence selectors and administrative IDs', () => {
    for (const args of [
      ['source', 'inspect', '--admin-evidence', 'short'],
      ['source', 'status', '--admin-evidence', 'a'.repeat(64)],
      ['source', 'push', '--pin', pinFile, '--admin-evidence', 'A'.repeat(64)],
      ['admin', 'validate', '--class', 'unknown', '--anchor', 'a'.repeat(64)],
      ['admin', 'validate', '--class', 'release-reservation-v1', '--anchor', 'short'],
      ['admin', 'validate', '--class', 'project-closeout-v1', '--anchor', 'a'.repeat(64), '--predecessor-operation', 'b'.repeat(64)],
      ['admin', 'anchor-import', '--input', '/unused', '--json', '/arbitrary.json']
    ]) expect(() => parse(args)).toThrow('DELIVERY_INPUT');
  });

  it.each([
    ['--review-policy', 'local-independent-v1'], ['--local-review', '/unused'],
    ['--review-policy', 'local-independent-v1', '--local-review', '/unused'],
    ['--owner-ack', '/unused', '--review-policy', 'bypass', '--local-review', '/unused']
  ])('preserves local-review pairing/acknowledgment requirements: %j', (...extra) => {
    expect(() => parseDeliveryArgs(['source', 'merge', '--pin', '/unused', '--number', '1', '--after-operation', id, ...extra])).toThrow();
  });

  describe('review assertion normalization (F01)', () => {
    it('normalizes EXACT caller DESIGN_REVIEWED=1 into typed review assertion', () => {
      const parsed = prepareInputs(parseDeliveryArgs(['preflight', '--cwd', dir]), { env: { DESIGN_REVIEWED: '1' } });
      expect(parsed.options.reviewAssertions).toEqual({ designReviewed: true });
    });

    it.each(['0', 'true', 'yes', '', '2', 'DESIGN_REVIEWED'])(
      'grants NO authority for absent or non-exact value %j',
      val => {
        const parsed = prepareInputs(parseDeliveryArgs(['preflight', '--cwd', dir]), { env: { DESIGN_REVIEWED: val } });
        expect(parsed.options.reviewAssertions).toBeUndefined();
      }
    );

    it('accepts explicitly provided valid typed review assertion object', () => {
      const parsed = prepareInputs(parseDeliveryArgs(['preflight', '--cwd', dir]), {
        reviewAssertions: { designReviewed: true }
      });
      expect(parsed.options.reviewAssertions).toEqual({ designReviewed: true });
    });

    it.each([
      { designReviewed: '1' },
      { designReviewed: 'true' },
      { designReviewed: 1 },
      { otherKey: true },
      { designReviewed: true, extra: false },
      'invalid',
      [true]
    ])('refuses bad typed review assertion payload %j', invalidPayload => {
      expect(() =>
        prepareInputs(parseDeliveryArgs(['preflight', '--cwd', dir]), {
          reviewAssertions: invalidPayload
        })
      ).toThrow();
    });
  });
});

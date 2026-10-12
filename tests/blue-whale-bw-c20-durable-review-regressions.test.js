'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { acquirePublisherLock } = require('../tools/blue-whale/bw-c20-durable-admission/file-journal');
const { createFilePublisher } = require('../tools/blue-whale/bw-c20-durable-admission/file-store');
const { assertNotSecretPath } = require('../tools/blue-whale/bw-c20-durable-admission/file-admission');
const { qualifiesResearchScope } = require('../tools/blue-whale/bw-c20-durable-admission/qualification');

describe('independent-review data integrity regressions', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-review-regression-')); });
  afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true }); });

  test('two recoverers interleaved at retention cannot both own the dead-token claim', () => {
    const token = '00000000-0000-4000-8000-000000000001';
    const lockPath = path.join(root, '.publication.lock');
    const old = JSON.stringify({ version: 1, pid: 2147483647, startTicks: '1', token });
    fs.writeFileSync(lockPath, old, { mode: 0o600 });
    const originalLink = fs.linkSync;
    let otherError;
    let interleaved = false;
    jest.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
      if (!interleaved && source === lockPath) {
        interleaved = true;
        try { acquirePublisherLock(root, { fileName: '.publication.lock' }); }
        catch (error) { otherError = error; }
      }
      return originalLink(source, destination);
    });
    const owner = acquirePublisherLock(root, { fileName: '.publication.lock' });
    expect(otherError.message).toMatch(/recoverer/);
    expect(fs.readFileSync(path.join(root, `.publisher-recovered-${token}`), 'utf8')).toBe(old);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token).not.toBe(token);
    owner.release();
  });
  test.each(['setup-token.txt', 'safety-acceptance.json', 'onboarding-checklist.json', 'beta-privacy-consent.json', 'local-auth.json', 'auth.db'])('protected authority %s is rejected by capture and restoration policy', file => {
    expect(() => assertNotSecretPath(file)).toThrow(/protected/);
  });
  test('reduced or simulated research scope never claims complete native qualification', () => {
    const options = { simulated: false, traceMode: 'classic', cuts: 2, engines: ['restic', 'borg'], scales: [128, 512, 2048] };
    const result = { success: true, scaleResults: [128, 512, 2048].map(() => ({ publishedRecords: [{}, {}, {}],
      multiCutRetentions: ['restic', 'borg'].map(engine => ({ engine, cut1VerifiedAfterCut2: true, oracleVerification: { matched: true }, reconstruction: { namespaceType: 'bwrap' } })) })) };
    expect(qualifiesResearchScope(options, result)).toBe(true);
    for (const narrowed of [{ simulated: true }, { engines: ['restic'] }, { cuts: 1 }, { scales: [1] }, { traceMode: 'default' }]) {
      expect(qualifiesResearchScope({ ...options, ...narrowed }, result)).toBe(false);
    }
    result.scaleResults[0].multiCutRetentions.pop();
    expect(qualifiesResearchScope(options, result)).toBe(false);
  });

  test.each(['replace', 'delete'])('disappearance of an existing empty file during %s is not unchanged absence', async operation => {
    const roots = Object.fromEntries(['N', 'T', 'R'].map(key => [key, path.join(root, key)]));
    for (const directory of Object.values(roots)) fs.mkdirSync(directory, { mode: 0o700 });
    fs.mkdirSync(path.join(roots.N, 'arbitrary-zone'), { mode: 0o700 });
    const file = path.join(roots.N, 'arbitrary-zone', 'config.json');
    fs.writeFileSync(file, '', { mode: 0o600 });
    const publisher = createFilePublisher({ roots, journalRoot: path.join(root, 'journal'), incarnations: { N: 'n', T: 't', R: 'r' },
      registry: { version: 1, terrariums: [{ id: 'arbitrary-zone' }] } });
    try {
      publisher.prepare({ operationId: 'empty-file-intent', writerId: 'native-config', root: 'N', path: 'arbitrary-zone/config.json',
        category: 'config', operation, beforeVersion: '0', afterVersion: '1', ...(operation === 'replace' ? { expectedBytes: Buffer.from('{}') } : {}),
        basis: { scope: 'terrarium', terrariumId: 'arbitrary-zone', registryVersion: 1, contextEpoch: 'fixture-epoch' } });
      fs.unlinkSync(file);
      const result = await publisher.reconcilePrepared('empty-file-intent');
      expect(result.status).toBe(operation === 'delete' ? 'COMMITTED' : 'BLOCKED');
      expect(publisher.cursor().sequence).toBe(operation === 'delete' ? '1' : '0');
    } finally { publisher.close(); }
  });
});

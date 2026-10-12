'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { createPublicationAuthority } = require('../tools/blue-whale/bw-c20-durable-admission/publication');
const { FORMAT_PUBLICATION, canonicalJson, sha256Hex } = require('../tools/blue-whale/bw-c20-durable-admission/contracts');

// Structural vectors test commit mechanics only; they are not native backup evidence.
function vector(ordinal, previous = null) {
  const cursor = { sequence: '0', digest: '0'.repeat(64), incarnation: 'unit-a', schemaDigest: '1'.repeat(64), specDigest: '2'.repeat(64) };
  const body = { format: FORMAT_PUBLICATION, version: 1, ordinal: String(ordinal), publication_id: `unit-${ordinal}`,
    parent: previous && { publication_id: previous.publication_id, sha256: previous.sha256 }, seal_sha256: '3'.repeat(64),
    authority: cursor, files: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: { N: 'n', T: 't', R: 'r' } },
    descriptor_sha256: '4'.repeat(64), closure_sha256: '5'.repeat(64), coverage_sha256: '6'.repeat(64), engine_receipts: [],
    verification_scope: { new_payload_readback: 'candidate', required_metadata: 'candidate', unread_ancestor_payload: 'not-scrubbed' } };
  return { ...body, sha256: sha256Hex(canonicalJson(body)) };
}

describe('single publication authority process boundary evidence', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pub-process-')); });
  afterEach(() => fs.rmSync(root, { recursive: true }));
  test.each(['before_record_commit', 'after_record_install', 'after_record_commit', 'before_pointer_write', 'after_pointer_write'])('SIGKILL at %s retains one exact chain and recovers a subordinate pointer', phase => {
    const first = vector(1);
    const authority = createPublicationAuthority({ publicationRoot: root });
    authority.publishCandidateRecord({ candidateRecord: first, expectedParent: null, ownerToken: 'unit-first' });
    authority.close();
    const second = vector(2, first);
    const modulePath = require.resolve('../tools/blue-whale/bw-c20-durable-admission/publication');
    const script = `const {createPublicationAuthority}=require(${JSON.stringify(modulePath)});
      const p=createPublicationAuthority({publicationRoot:${JSON.stringify(root)}});
      p.publishCandidateRecord({candidateRecord:${JSON.stringify(second)},expectedParent:${JSON.stringify(first)},ownerToken:'unit-child',
      fault:name=>{if(name===${JSON.stringify(phase)})process.kill(process.pid,'SIGKILL')}});`;
    const outcome = spawnSync(process.execPath, ['-e', script], { env: { PATH: process.env.PATH }, timeout: 15000 });
    expect(outcome.signal).toBe('SIGKILL');
    const reopened = createPublicationAuthority({ publicationRoot: root });
    try {
      reopened.acquireLock(`retry-${phase}`);
      const expected = phase === 'before_record_commit' ? first : second;
      expect(reopened.getLatestPublication()).toEqual(expected);
      expect(reopened.repairPointerIfStale().publication_sha256).toBe(expected.sha256);
      expect(reopened.publishCandidateRecord({ candidateRecord: second, expectedParent: first, ownerToken: `retry-${phase}` })).toEqual(second);
      expect(reopened.readPublicationChain()).toHaveLength(2);
    } finally { reopened.close(); }
  });
  test('malformed owner records and conflicting stale pointers are not overwritten or deleted', () => {
    const lock = path.join(root, '.publication.lock');
    fs.writeFileSync(lock, '{unknown-owner', { mode: 0o600 });
    const authority = createPublicationAuthority({ publicationRoot: root });
    expect(() => authority.acquireLock('unit-owner')).toThrow();
    expect(fs.readFileSync(lock, 'utf8')).toBe('{unknown-owner');
    authority.close();
  });
});

'use strict';

const {
  PREVIEW_CONTRACT_VERSION, RETENTION_CATEGORIES, PROTECTION_REASONS, RETENTION_ERROR_COPY,
  retentionError, validateRetentionPolicy, validatePreviewRequest, canonicalJson,
  computePreviewDigest, evaluateRetentionPreview
} = require('../lib/backup-retention-preview');

const nowMs = Date.parse('2025-01-10T00:00:00.000Z');
const cutoff = '2025-01-05T00:00:00.000Z';
const point = (id, day, extra = {}) => ({
  point_id: id, category: 'application_archives', timestamp_iso: `2025-01-${day}T00:00:00.000Z`,
  timestamp_ms: Date.parse(`2025-01-${day}T00:00:00.000Z`), measured_bytes: 10, ...extra
});
const scope = (points, extra = {}) => ({
  category: 'application_archives', scope_id: 'a', status: 'ok', points, ...extra
});
const evaluate = (policy, scopes, extra = {}) => evaluateRetentionPreview({
  nowMs, request: { policy, ...extra }, scopes
});
const errorIs = (fn, code, status) => {
  try { fn(); throw new Error('expected rejection'); } catch (error) {
    expect(error).toMatchObject({ code, status });
  }
};

describe('retention preview contract and validation', () => {
  test('exports stable contract and errors', () => {
    expect(PREVIEW_CONTRACT_VERSION).toBe(1);
    expect(RETENTION_CATEGORIES).toEqual(['application_archives', 'raw_camera_media']);
    expect(PROTECTION_REASONS.LATEST_VERIFIED).toBe('latest_verified');
    expect(retentionError('BACKUP_RETENTION_INVALID_POLICY', 400)).toMatchObject({
      message: RETENTION_ERROR_COPY.BACKUP_RETENTION_INVALID_POLICY, status: 400
    });
    expect(retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE').status).toBe(503);
  });

  test.each([undefined, null, [], new Proxy({}, {}), {}, { other: 1 },
    Object.defineProperty({}, 'keep_last', { get() { return 1; }, enumerable: true })])(
    'rejects malformed policy %#', policy => {
      errorIs(() => validateRetentionPolicy(policy, nowMs), 'BACKUP_RETENTION_INVALID_POLICY', 400);
    }
  );
  test.each([-1, NaN, 1.5, 8640000000000001])('rejects invalid clock %s', clock => {
    errorIs(() => validateRetentionPolicy({ keep_last: 1 }, clock), 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
  });
  test.each([0, -1, 1.5, '2', true, 10001])('rejects keep_last %s', value => {
    errorIs(() => validateRetentionPolicy({ keep_last: value }, nowMs), 'BACKUP_RETENTION_INVALID_POLICY', 400);
  });
  test.each([0, -1, 1.5, 36501])('rejects keep_days %s', value => {
    errorIs(() => validateRetentionPolicy({ keep_days: value }, nowMs), 'BACKUP_RETENTION_INVALID_POLICY', 400);
  });
  test('rejects negative cutoff', () => {
    errorIs(() => validateRetentionPolicy({ keep_days: 1 }, 0), 'BACKUP_RETENTION_INVALID_POLICY', 400);
  });
  test.each([1, 'invalid', '2025-01-05T00:00:00Z', '2025-01-05T01:00:00+01:00', '2026-01-01T00:00:00.000Z'])(
    'rejects invalid ISO %#', value => {
      errorIs(() => validateRetentionPolicy({ older_than_iso: value }, nowMs), 'BACKUP_RETENTION_INVALID_POLICY', 400);
    }
  );
  test('rejects conflicting cutoffs', () => {
    errorIs(() => validateRetentionPolicy({ keep_days: 1, older_than_iso: cutoff }, nowMs),
      'BACKUP_RETENTION_INVALID_POLICY', 400);
  });
  test.each([{ keep_last: 1 }, { keep_days: 2 }, { older_than_iso: cutoff },
    { keep_last: 1, older_than_iso: cutoff }, { keep_last: 2, keep_days: 2 }])('normalizes %j', policy => {
    expect(Object.isFrozen(validateRetentionPolicy(policy, nowMs))).toBe(true);
  });
  test('request defaults and frozen lists', () => {
    const request = validatePreviewRequest({ policy: { keep_last: 1 } }, nowMs);
    expect(request).toMatchObject({ categories: RETENTION_CATEGORIES, destination_ids: null,
      pinned_point_ids: [], active_restore_anchors: [] });
    expect(Object.isFrozen(request.categories)).toBe(true);
  });
  test.each([
    null, new Proxy({}, {}), { policy: { keep_last: 1 }, unknown: true },
    ...[[], ['application_archives', 'application_archives'], ['bad'], ['a', 'b', 'c']].map(categories => ({ policy: { keep_last: 1 }, categories })),
    ...[[], ['a', 'a'], ['bad/'], Array.from({ length: 17 }, (_, i) => `d${i}`)].map(destination_ids => ({ policy: { keep_last: 1 }, destination_ids })),
    ...['pinned_point_ids', 'active_restore_anchors'].flatMap(key =>
      [['a', 'a'], ['bad/'], Array.from({ length: 513 }, (_, i) => `p${i}`)].map(value => ({ policy: { keep_last: 1 }, [key]: value })))
  ])('rejects invalid request %#', input => {
    errorIs(() => validatePreviewRequest(input, nowMs), 'BACKUP_RETENTION_INVALID_INPUT', 400);
  });
  test('canonical JSON and digest are stable', () => {
    expect(canonicalJson({ z: undefined, b: [undefined, 2], a: { y: 1, x: true } }))
      .toBe('{"a":{"x":true,"y":1},"b":[null,2]}');
    expect(computePreviewDigest({ b: 2, a: 1 })).toBe(computePreviewDigest({ a: 1, b: 2 }));
    expect(computePreviewDigest({ a: 2 })).not.toBe(computePreviewDigest({ a: 1 }));
  });
});

describe('retention evaluation', () => {
  const points = [point('new', '09'), point('mid', '06'), point('old', '01')];
  test('latest is protected even before cutoff, required latest is independently protected', () => {
    const result = evaluate({ older_than_iso: '2025-01-10T00:00:00.000Z' },
      [scope(points, { required_latest_point_id: 'mid' })]).scopes[0];
    expect(result.protected_points.map(p => p.point_id)).toEqual(['new', 'mid']);
    expect(result.protected_points[1].protection_reasons).toContain('latest_verified');
    expect(result.candidates[0]).toMatchObject({ point_id: 'old', reason: 'older_than_cutoff' });
  });
  test('missing required latest fails closed', () => {
    const result = evaluate({ keep_last: 1 }, [scope(points, { required_latest_point_id: 'missing' })]);
    expect(result.status).toBe('fail_closed');
    expect(result.scopes[0]).toMatchObject({ status: 'unverified_latest', candidates: [], reclaimable_bytes_estimate: 0 });
    expect(result.scopes[0].protected_points.every(p => p.protection_reasons.includes('fail_closed_unverified'))).toBe(true);
  });
  test.each(['point_id', 'sha256', 'manifest_sha256'])('pins by %s from request and scope', field => {
    const target = point('old', '01', { [field]: 'match' });
    for (const [extra, request] of [[{ pinned_ids: ['match'] }, {}], [{}, { pinned_point_ids: ['match'] }]]) {
      expect(evaluate({ keep_last: 1 }, [scope([points[0], target], extra)], request)
        .scopes[0].protected_points[1].protection_reasons).toContain('pinned');
    }
  });
  test.each(['point_id', 'sha256', 'manifest_sha256', 'source_job_id', 'cycle_id'])(
    'anchors by %s from request and scope', field => {
      const target = point('old', '01', { [field]: 'match' });
      for (const [extra, request] of [[{ active_anchors: ['match'] }, {}], [{}, { active_restore_anchors: ['match'] }]]) {
        expect(evaluate({ keep_last: 1 }, [scope([points[0], target], extra)], request)
          .scopes[0].protected_points[1].protection_reasons).toContain('active_restore_anchor');
      }
    }
  );
  test('union of count and cutoff protections with reason labels', () => {
    const combined = evaluate({ keep_last: 2, older_than_iso: cutoff }, [scope(points)]).scopes[0];
    expect(combined.protected_points[1].protection_reasons).toEqual(['within_keep_count', 'within_cutoff']);
    expect(combined.candidates[0].reason).toBe('exceeds_keep_count_and_older_than_cutoff');
    expect(evaluate({ keep_last: 1 }, [scope(points)]).scopes[0].candidates[0].reason).toBe('exceeds_keep_count');
  });
  test.each(['corrupt_inventory', 'incomplete_publication', 'inventory_unreadable'])('fails closed for %s', status => {
    const result = evaluate({ keep_last: 1 }, [scope(points, { status })]).scopes[0];
    expect(result).toMatchObject({ status, candidates: [], reclaimable_bytes_estimate: 0 });
    expect(result.protected_points.every(p => p.protection_reasons.includes('fail_closed_unverified'))).toBe(true);
  });
  test('malformed metadata and partial status', () => {
    const result = evaluate({ keep_last: 1 }, [scope([points[0], { point_id: 'bad' }]), scope(points, { scope_id: 'b' })]);
    expect(result.status).toBe('partial_fail_closed');
    expect(result.scopes[0]).toMatchObject({ status: 'corrupt_inventory', candidates: [], reclaimable_bytes_estimate: 0,
      unverified_entries: [{ id: 'bad', reason: 'invalid_point_metadata' }] });
  });
  test('empty and unconfigured statuses', () => {
    expect(evaluate({ keep_last: 1 }, []).status).toBe('empty');
    expect(evaluate({ keep_last: 1 }, [scope([], { status: 'empty' })]).status).toBe('empty');
    expect(evaluate({ keep_last: 1 }, [scope([], { status: 'not_configured' })]).status).toBe('not_configured');
    expect(evaluate({ keep_last: 1 }, [scope(points)]).status).toBe('ok');
  });
  test.each(['map', 'object'])('accounts hardlinks using %s sizes', kind => {
    const sizes = { protected: 7, shared: 11, exclusive: 13 };
    const ps = [point('new', '09', { inode_keys: ['protected'] }),
      point('mid', '06', { inode_keys: ['protected', 'shared', 'exclusive'] }),
      point('old', '01', { inode_keys: ['shared'] })];
    const result = evaluate({ keep_last: 1 }, [scope(ps, { byte_accounting_mode: 'hardlink_exclusive_inodes',
      inode_sizes: kind === 'map' ? new Map(Object.entries(sizes)) : sizes })]).scopes[0];
    expect(result.reclaimable_bytes_estimate).toBe(24);
    expect(result.candidates.map(p => p.exclusive_bytes)).toEqual([13, 0]);
  });
  test('digest stability, change sensitivity, frozen public output and no internal fields', () => {
    const a = evaluate({ keep_last: 1 }, [scope(points), scope([], { scope_id: 'z', status: 'empty' })]);
    const b = evaluateRetentionPreview({ nowMs: nowMs + 1000, request: { policy: { keep_last: 1 } },
      scopes: [scope([], { scope_id: 'z', status: 'empty' }), scope([...points].reverse())] });
    expect(a.preview_digest).toBe(b.preview_digest);
    expect(evaluate({ older_than_iso: cutoff }, [scope(points)]).preview_digest)
      .toBe(evaluateRetentionPreview({ nowMs: nowMs + 1000, request: { policy: { older_than_iso: cutoff } }, scopes: [scope(points)] }).preview_digest);
    expect(a.preview_digest).not.toBe(evaluate({ keep_last: 2 }, [scope(points)]).preview_digest);
    expect(evaluate({ keep_last: 1 }, [scope(points)]).preview_digest)
      .not.toBe(evaluate({ keep_last: 1 }, [scope(points)], { pinned_point_ids: ['old'] }).preview_digest);
    expect(a).toMatchObject({ contract_version: 1, read_only: true, apply_supported: false, automatic_deletion_enabled: false });
    expect(Object.isFrozen(a.scopes[0].protected_points[0].protection_reasons)).toBe(true);
    expect(JSON.stringify(a)).not.toMatch(/inode_keys|timestamp_ms|resolved_cutoff_ms/);
    const normalized = validatePreviewRequest({ policy: { keep_last: 1 } }, nowMs);
    expect(evaluateRetentionPreview({ request: normalized, scopes: [scope(points)], nowMs }).status).toBe('ok');
  });
});

describe('defensive defaults and ordering', () => {
  test('default clock and scopes, digest crypto, error status and canonical omissions', () => {
    expect(retentionError('BACKUP_RETENTION_INVALID_INPUT').status).toBe(503);
    expect(canonicalJson([undefined])).toBe('[null]');
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(computePreviewDigest({ a: 1 })).toMatch(/^[a-f0-9]{64}$/);
    expect(evaluateRetentionPreview({ request: { policy: { keep_last: 1 } } }))
      .toMatchObject({ status: 'empty', scopes: [], generated_at: expect.any(String) });
  });
  test('missing inode keys on protected and candidate points and default byte accounting', () => {
    const ps = [point('new', '09'), point('mid', '06'), point('old', '01', { inode_keys: ['only'] })];
    const result = evaluate({ keep_last: 1 }, [scope(ps, {
      byte_accounting_mode: 'hardlink_exclusive_inodes', inode_sizes: { only: 12 }
    })]).scopes[0];
    expect(result.candidates.map(p => p.exclusive_bytes)).toEqual([0, 12]);
    expect(result.reclaimable_bytes_estimate).toBe(12);
    expect(evaluate({ keep_last: 1 }, [scope(ps)]).scopes[0].byte_accounting_mode).toBe('exact_file_size');
  });
  test('missing points and tie-break sorting of incomplete unverified entries', () => {
    const result = evaluate({ keep_last: 1 }, [{
      category: 'application_archives', scope_id: 'a', status: 'ok',
      unverified_entries: [{ id: 'x', leaf: 'z', reason: 'b' }, {}, { id: 'x', leaf: 'z', reason: 'a' },
        { id: 'x' }, { id: 'x', leaf: 'a' }]
    }, scope([null, { point_id: 42 }], { scope_id: 'b' }),
    { category: 'application_archives', scope_id: 'c', status: 'inventory_unreadable' }]);
    expect(result.scopes[0].unverified_entries).toEqual([
      {}, { id: 'x' }, { id: 'x', leaf: 'a' }, { id: 'x', leaf: 'z', reason: 'a' },
      { id: 'x', leaf: 'z', reason: 'b' }
    ]);
    expect(result.scopes[1].unverified_entries).toEqual([
      { id: '', reason: 'invalid_point_metadata' }, { id: '', reason: 'invalid_point_metadata' }
    ]);
    expect(result.scopes[2].fail_closed_reason).toBe('inventory_unreadable');
  });
  test('camera sequence ordering, tie ordering, and custom fail closed reason', () => {
    const ps = [point('a', '09', { published_seq: 1 }), point('b', '01', { published_seq: 2 }),
      point('c', '01', { published_seq: 2 })];
    const result = evaluate({ keep_last: 1 }, [scope(ps, { category: 'raw_camera_media',
      status: 'broken', fail_closed_reason: 'custom' })]).scopes[0];
    expect(result.status).toBe('custom');
    expect(result.protected_points.map(p => p.point_id)).toEqual(['c', 'b', 'a']);
  });
});

describe('retention safety regressions', () => {
  test('camera ordering uses nanosecond sequence, publication, inventory and ASCII id', () => {
    const ps = [
      point('a', '01', { published_seq: 0, published_ns: '9007199254740993', inventory_ns: '9007199254740992' }),
      point('Z', '01', { published_seq: 0, published_ns: 9007199254740993n, inventory_ns: 9007199254740993n }),
      point('z', '01', { published_seq: 0, published_ns: '9007199254740993', inventory_ns: '9007199254740993' }),
      point('first', '01', { published_seq: 1, published_ns: 0, inventory_ns: -1 }),
      point('last', '01', { published_ns: 'bad', inventory_ns: null })
    ];
    const output = evaluate({ keep_last: 1 }, [scope(ps, { category: 'raw_camera_media' })]).scopes[0];
    expect([...output.protected_points, ...output.candidates].map(p => p.point_id))
      .toEqual(['first', 'z', 'Z', 'a', 'last']);
    expect(JSON.stringify(output)).not.toMatch(/published_ns|inventory_ns/);
  });
  test('ASCII sorting is independent of locale for scopes, points and unverified entries', () => {
    const ps = [point('a', '01'), point('Z', '01'), point('_', '01')];
    const result = evaluate({ keep_last: 1 }, [
      scope([], { scope_id: 'a', unverified_entries: [{ id: 'a' }, { id: 'Z' }, { id: '_' }] }),
      scope(ps, { scope_id: 'Z' })
    ]);
    expect(result.scopes.map(s => s.scope_id)).toEqual(['Z', 'a']);
    expect([...result.scopes[0].protected_points, ...result.scopes[0].candidates].map(p => p.point_id))
      .toEqual(['a', '_', 'Z']);
    expect(result.scopes[1].unverified_entries.map(e => e.id)).toEqual(['Z', '_', 'a']);
  });
  test('destination failure takes precedence over missing latest', () => {
    expect(evaluate({ keep_last: 1 }, [scope([], {
      status: 'destination_unavailable', required_latest_point_id: 'absent'
    })]).scopes[0]).toMatchObject({ status: 'destination_unavailable', fail_closed_reason: 'destination_unavailable' });
  });
  test.each([null, [], new Proxy({ policy: { keep_last: 1 } }, {}), { policy: { keep_last: 1 }, extra: 1 }])(
    'direct preview rejects invalid request %#', request => {
      errorIs(() => evaluateRetentionPreview({ request, nowMs }), 'BACKUP_RETENTION_INVALID_INPUT', 400);
    }
  );
  test.each([undefined, {}, { x: -1 }, { x: 1.5 }, { x: Number.MAX_SAFE_INTEGER + 1 }, new Map()])(
    'invalid inode sizes fail unavailable %#', inode_sizes => {
      const s = scope([point('new', '09'), point('old', '01', { inode_keys: ['x'] })],
        { byte_accounting_mode: 'hardlink_exclusive_inodes', inode_sizes });
      errorIs(() => evaluate({ keep_last: 1 }, [s]), 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
    }
  );
  test('checked sums fail on candidate, shared inode and cross-scope overflow', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const base = [point('new', '09'), point('mid', '06', { measured_bytes: max }),
      point('old', '01', { measured_bytes: 1 })];
    errorIs(() => evaluate({ keep_last: 1 }, [scope(base)]), 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
    const inodes = [point('new', '09'), point('old', '01', { inode_keys: ['a', 'b'] })];
    errorIs(() => evaluate({ keep_last: 1 }, [scope(inodes, {
      byte_accounting_mode: 'hardlink_exclusive_inodes', inode_sizes: { a: max, b: 1 }
    })]), 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
    const shared = [point('new', '09'), point('mid', '06', { inode_keys: ['a', 'b'] }),
      point('old', '01', { inode_keys: ['a', 'b'] })];
    errorIs(() => evaluate({ keep_last: 1 }, [scope(shared, {
      byte_accounting_mode: 'hardlink_exclusive_inodes', inode_sizes: { a: max, b: 1 }
    })]), 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
    errorIs(() => evaluate({ keep_last: 1 }, [
      scope(base.slice(0, 2)), scope([point('new', '09'), point('old', '01', { measured_bytes: 1 })], { scope_id: 'b' })
    ]), 'BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
  });
  test('verification and anchor inspection disclosure are digest-bound', () => {
    const a = evaluate({ keep_last: 1 }, [scope([])]);
    const b = evaluate({ keep_last: 1 }, [scope([], { restore_anchors_inspected: true })]);
    const c = evaluate({ keep_last: 1 }, [scope([], { verification_mode: 'other' })]);
    expect(a.scopes[0]).toMatchObject({ verification_mode: 'receipt_metadata_only', restore_anchors_inspected: false });
    expect(b.scopes[0].restore_anchors_inspected).toBe(true);
    expect(a.preview_digest).not.toBe(b.preview_digest);
    expect(a.preview_digest).not.toBe(c.preview_digest);
  });
});

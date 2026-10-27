'use strict';

const { createResidentContextReader, residentContextError, hasResidentId } = require('../lib/resident-context-read');

test('resident context reader preserves disabled mode and explicit current/evidence timestamps', () => {
  const snapshot = jest.fn(() => ({ outcome: 'active' }));
  const disabled = createResidentContextReader({ snapshot });
  expect(disabled.current({ baselineJsonFile: 'x' })).toEqual({ outcome: 'disabled' });
  expect(disabled.at({}, '2026-01-01T00:00:00Z')).toEqual({ outcome: 'disabled' });
  expect(snapshot).not.toHaveBeenCalled();
  const reader = createResidentContextReader({ capabilities: { resident_context_runtime: true }, snapshot, now: () => new Date('2026-08-11T00:00:00Z') });
  reader.current({ baselineJsonFile: 'baseline' }); reader.at({ baselineJsonFile: 'baseline' }, '2026-01-01T00:00:00Z');
  expect(snapshot.mock.calls).toEqual([
    [{ baselineJsonFile: 'baseline', timestamp: '2026-08-11T00:00:00.000Z' }],
    [{ baselineJsonFile: 'baseline', timestamp: '2026-01-01T00:00:00Z' }]
  ]);
  const defaulted = createResidentContextReader({ capabilities: { resident_context_runtime: true }, snapshot });
  expect(defaulted.enabled).toBe(true); defaulted.current(); defaulted.at();
  expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ baselineJsonFile: undefined, timestamp: undefined }));
  expect(createResidentContextReader().enabled).toBe(false);
});

test('resident context errors are typed and healthy outcomes pass through', () => {
  expect(residentContextError({ outcome: 'active' })).toBeNull();
  expect(residentContextError({ outcome: 'unavailable', reason: 'bad' })).toEqual({ status: 503, body: { outcome: 'unavailable', data: null, code: 'RESIDENT_CONTEXT_UNAVAILABLE', reason: 'bad' } });
  expect(residentContextError({ outcome: 'unavailable' }).body.reason).toBe('authority_unavailable');
  expect(residentContextError({ outcome: 'ambiguous' })).toEqual({ status: 503, body: { outcome: 'ambiguous', data: null, code: 'RESIDENT_CONTEXT_AMBIGUOUS', reason: 'overlapping_occupancy' } });
});

test('resident IDs require nonblank strings', () => {
  expect(hasResidentId('resident-1')).toBe(true);
  for (const value of ['', '   ', 42, {}, null, undefined]) expect(hasResidentId(value)).toBe(false);
});

test('resident context projection handles invalid, active, metadata, provenance, and bounded reasons', () => {
  const project = createResidentContextReader().project;
  expect(project()).toEqual({ outcome: 'unavailable', reason: 'invalid_context' });
  expect(project({ outcome: 'active', reason: 'x'.repeat(200), context_epoch: 'e', resident_id: 42,
    resident: { id: 'r', name: 'R', species: 'fern', ignored: 'x' },
    provenance: { source: 's', boundary: 'b', migration_instant: 'm', ignored: 'x' } })).toEqual({
    outcome: 'active', reason: 'x'.repeat(120), context_epoch: 'e', resident_id: '42',
    resident: { id: 'r', name: 'R', species: 'fern' }, provenance: { source: 's', boundary: 'b', migration_instant: 'm' }
  });
  expect(project({ outcome: 'active', resident: { id: null, name: null, species: null }, provenance: {} })).toEqual({ outcome: 'active', resident: {} });
  expect(project({ outcome: 'not_applicable', reason: 'reason' })).toEqual({ outcome: 'not_applicable', reason: 'reason' });
  expect(project({ outcome: 'unavailable', reason: 3, provenance: { ignored: true } })).toEqual({ outcome: 'unavailable' });
  expect(project({ outcome: 'active', resident: 'not-an-object' })).toEqual({ outcome: 'active' });
  expect(residentContextError({ outcome: 'ambiguous', reason: '' }).body.reason).toBe('overlapping_occupancy');
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import {
  applyLifecycleAuthority,
  archiveResident,
  createResident,
  init,
  lifecycleErrorCopy,
  reactivateResident,
  succeedResident
} from '../../public/app/features/residents/lifecycle.js';

// Evergreen EV-01B: `public/app/features/residents/lifecycle.js` is the single frontend seam that
// speaks the durable lifecycle contract (`lib/services/resident-lifecycle.js` /
// `routes/resident-lifecycle.js`) -- every request carries a fresh `operation_id` and the
// `expected_context_epoch` the browser last saw, and every typed error code maps to grounded copy.
// These tests mock `fetch` directly rather than booting the whole app, mirroring
// `settings-baseline-resident-context.vitest.js`'s lightweight init(...) pattern.
const EPOCH = 'a'.repeat(64);

function jsonResponse(status, body) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
}

function receipt(_url, options) {
  return jsonResponse(200, { ok: true, operation_id: JSON.parse(options.body).operation_id,
    authority: { residents: [], primary_resident_id: null, context_epoch: 'b'.repeat(64) } });
}

describe('resident lifecycle API orchestration (Evergreen EV-01B)', () => {
  let fetchMock;

  beforeEach(() => {
    appState.activeTerrarium = 'gaia';
    appState.currentBaseline = { context_epoch: EPOCH };
    fetchMock = vi.fn();
    global.fetch = fetchMock;
    init({ deps: { apiPathForTerrarium: (path) => `${path}?terrarium=gaia` } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['creation', scope => createResident({ resident: { id: 'new' }, scope })],
    ['archive', scope => archiveResident('former', { reason: 'rehomed', scope })],
    ['reactivation', scope => reactivateResident('former', { scope })],
    ['succession', scope => succeedResident({ outgoingResidentId: 'former', resident: { id: 'next' }, reason: 'rehomed', scope })]
  ])('retains the exact %s operation through a lost response, lock and repair hold', async (_, send) => {
    const scope = { terrarium: 'gaia', revision: EPOCH, current: () => true };
    fetchMock.mockReturnValueOnce(jsonResponse(503, { code: 'LIFECYCLE_AUTHORITY_UNAVAILABLE' }))
      .mockRejectedValueOnce(new Error('reply lost'))
      .mockReturnValueOnce(jsonResponse(409, { code: 'LIFECYCLE_LOCK_BUSY' }))
      .mockReturnValueOnce(jsonResponse(503, { code: 'LIFECYCLE_REPAIR_PENDING' }))
      .mockReturnValueOnce(jsonResponse(200, { operation_id: 'other', authority: {} }))
      .mockImplementationOnce(receipt);
    for (const code of ['LIFECYCLE_AUTHORITY_UNAVAILABLE', 'LIFECYCLE_UNAVAILABLE', 'LIFECYCLE_LOCK_BUSY', 'LIFECYCLE_REPAIR_PENDING', 'LIFECYCLE_UNAVAILABLE']) {
      await expect(send(scope)).rejects.toMatchObject({ code, uncertain: true });
    }
    await send(scope);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    const [first, ...retries] = fetchMock.mock.calls;
    expect(JSON.parse(first[1].body).operation_id).toBeTruthy();
    expect(retries).toEqual(Array(5).fill(first));
  });

  it('keeps a mismatched postcommit response uncertain but releases a definitive revision conflict', async () => {
    const scope = { terrarium: 'gaia', revision: EPOCH, current: () => true };
    fetchMock.mockReturnValueOnce(jsonResponse(503, { committed: true, response: { authority: {}, operation_id: 'other' } }))
      .mockReturnValueOnce(jsonResponse(409, { code: 'LIFECYCLE_EPOCH_CONFLICT' })).mockImplementationOnce(receipt);
    const send = () => archiveResident('fern', { reason: 'other', scope });
    await expect(send()).rejects.toMatchObject({ uncertain: true });
    await expect(send()).rejects.toMatchObject({ code: 'LIFECYCLE_EPOCH_CONFLICT' });
    await send();
    const ids = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).operation_id);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('sends create with a fresh operation id, the expected epoch, and only the requested optional fields', async () => {
    fetchMock.mockImplementationOnce(receipt);
    await createResident({ resident: { id: 'gaia', name: 'Gaia', species: 'Abronia graminea' }, arrivalDate: '2026-01-01', primary: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/residents?terrarium=gaia');
    expect(options.method).toBe('POST');
    const body = JSON.parse(options.body);
    expect(body).toMatchObject({
      expected_context_epoch: EPOCH,
      resident: { id: 'gaia', name: 'Gaia', species: 'Abronia graminea' },
      arrival_date: '2026-01-01',
      primary: true
    });
    expect(body.operation_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('omits primary/replacement/correction fields entirely rather than sending them false', async () => {
    fetchMock.mockImplementationOnce(receipt);
    await archiveResident('gaia', { reason: 'rehomed', departureDate: null, replacementPrimaryId: null });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toEqual({
      operation_id: expect.any(String),
      expected_context_epoch: EPOCH,
      reason: 'rehomed',
      departure_date: null
    });
    expect(body).not.toHaveProperty('replacement_primary_id');
  });

  it('builds the exact reactivate and succession request bodies', async () => {
    fetchMock.mockImplementation(receipt);
    await reactivateResident('mango', { arrivalDate: null, primary: true, correctionConfirmation: true });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      arrival_date: null,
      primary: true,
      correction_confirmation: true
    });

    await succeedResident({ outgoingResidentId: 'gaia', resident: { id: 'nova', name: 'Nova', species: 'Abronia graminea' }, reason: 'deceased', departureDate: '2026-01-10', arrivalDate: null });
    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe('/api/residents/succession?terrarium=gaia');
    expect(JSON.parse(options.body)).toMatchObject({
      outgoing_resident_id: 'gaia',
      resident: { id: 'nova', name: 'Nova', species: 'Abronia graminea' },
      reason: 'deceased',
      departure_date: '2026-01-10',
      arrival_date: null
    });
  });

  it('URL-encodes the resident id for archive/reactivate paths', async () => {
    fetchMock.mockImplementation(receipt);
    await archiveResident('a resident/weird id', { reason: 'other' });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/residents/a%20resident%2Fweird%20id/archive?terrarium=gaia');
  });

  it('orchestrates archiveResident with a valid operation_id and calls fetch when crypto has getRandomValues but no randomUUID', async () => {
    const getRandomValues = vi.fn((buf) => {
      for (let i = 0; i < buf.length; i++) buf[i] = (i * 17 + 5) & 0xff;
      return buf;
    });
    vi.stubGlobal('crypto', { getRandomValues });
    try {
      fetchMock.mockImplementationOnce(receipt);
      await archiveResident('gaia', { reason: 'rehomed' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(getRandomValues).toHaveBeenCalledTimes(1);
      const [url, options] = fetchMock.mock.calls[0];
      expect(url).toBe('/api/residents/gaia/archive?terrarium=gaia');
      expect(options.method).toBe('POST');
      const body = JSON.parse(options.body);
      expect(body).toMatchObject({
        expected_context_epoch: EPOCH,
        reason: 'rehomed'
      });
      expect(body.operation_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fails closed with a typed error when there is no known context epoch to send', async () => {
    appState.currentBaseline = {};
    await expect(archiveResident('gaia', { reason: 'other' })).rejects.toMatchObject({ code: 'LIFECYCLE_AUTHORITY_UNAVAILABLE' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps a typed 409/503 error response onto a thrown error with grounded copy, retryable flag, and any postcommit envelope', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse(409, { code: 'LIFECYCLE_EPOCH_CONFLICT', error: 'stale' }));
    await expect(archiveResident('gaia', { reason: 'other' })).rejects.toMatchObject({
      code: 'LIFECYCLE_EPOCH_CONFLICT',
      retryable: true,
      message: expect.stringContaining('Reload')
    });

    const response = { ok: true, authority: { residents: [] } };
    fetchMock.mockImplementationOnce((_, options) => jsonResponse(503, {
      code: 'LIFECYCLE_DURABLE_STATE_CORRUPT',
      error: 'repair required',
      committed: true,
      response: { ...response, operation_id: JSON.parse(options.body).operation_id },
      repair_status: 'required'
    }));
    try {
      await archiveResident('gaia', { reason: 'other' });
      throw new Error('expected rejection');
    } catch (err) {
      expect(err.committed).toBe(true);
      expect(err.response).toEqual({ ...response, operation_id: JSON.parse(fetchMock.mock.calls[1][1].body).operation_id });
      expect(err.repairStatus).toBe('required');
    }
  });

  it('falls back to a grounded default message for an unmapped error code', () => {
    expect(lifecycleErrorCopy('SOMETHING_NEW')).toMatchObject({ retryable: false });
    expect(lifecycleErrorCopy('SOMETHING_NEW').message).toBeTruthy();
  });

  it('merges only resident-related keys from a successful authority into appState.currentBaseline, preserving unrelated unsaved edits', () => {
    appState.currentBaseline = {
      context_epoch: EPOCH,
      enclosure: { dimensions: 'unsaved edit in progress' },
      residents: [{ id: 'gaia', active: true }]
    };
    applyLifecycleAuthority({
      residents: [{ id: 'gaia', active: false }, { id: 'nova', active: true }],
      primary_resident_id: 'nova',
      context_epoch: 'c'.repeat(64)
    });
    expect(appState.currentBaseline.enclosure).toEqual({ dimensions: 'unsaved edit in progress' });
    expect(appState.currentBaseline.primary_resident_id).toBe('nova');
    expect(appState.currentBaseline.resident).toMatchObject({ id: 'nova' });
    expect(appState.currentBaseline.context_epoch).toBe('c'.repeat(64));
  });

  it('does nothing when applied with no authority', () => {
    const before = appState.currentBaseline;
    applyLifecycleAuthority(null);
    expect(appState.currentBaseline).toBe(before);
  });
});

'use strict';
const express = require('express');
const request = require('supertest');
const { createBaselineRouter } = require('../routes/baseline');
const { decide } = require('../lib/authorization');
const revision = 'a'.repeat(64);
function setup({ role = 'keeper', tPaths = { terrariumId: 'arbitrary' }, mutation = async () => ({ ok: true }) } = {}) {
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { const decision = decide({ role, method: req.method, path: req.path }); if (!decision.allowed) return res.status(decision.status).json(decision.payload); req.tPaths = tPaths; next(); });
  const mutateCareProfile = jest.fn(mutation);
  app.use(createBaselineRouter({ baselineService: { mutateCareProfile } }));
  return { client: request(app), mutateCareProfile };
}
test.each(['keeper', 'owner'])('%s may delete unused profiles and detach assignments through existing baseline rights', async role => {
  const { client, mutateCareProfile } = setup({ role });
  expect((await client.delete('/api/care-profiles/Shared_42?terrarium=arbitrary').set('X-Baseline-Revision', revision).send({ confirmed: true })).status).toBe(200);
  expect(mutateCareProfile).toHaveBeenLastCalledWith({ terrariumId: 'arbitrary' }, { operation: 'delete', id: 'Shared_42', body: { confirmed: true }, revision });
  expect((await client.delete('/api/residents/r/care-profile?terrarium=arbitrary').set('X-Baseline-Revision', revision).send({ confirmed: true, profile_id: 'p' })).status).toBe(200);
  expect(mutateCareProfile).toHaveBeenLastCalledWith({ terrariumId: 'arbitrary' }, { operation: 'detach', id: 'r', body: { confirmed: true, profile_id: 'p' }, revision });
});
test.each([['care-profiles/p', {}], ['residents/r/care-profile', { profile_id: 'p' }]])(
  'unversioned %s requests cannot change an assignment or profile', async (endpoint, fields) => {
    const { client, mutateCareProfile } = setup();
    const response = await client.delete(`/api/${endpoint}?terrarium=arbitrary`).send({ confirmed: true, ...fields });
    expect(response.status).toBe(428);
    expect(response.body.code).toBe('BASELINE_REVISION_REQUIRED');
    expect(mutateCareProfile).not.toHaveBeenCalled();
  });
test('explicit valid matching scope is mandatory, including unknown default fallback', async () => {
  const { client, mutateCareProfile } = setup();
  for (const query of ['', '?terrarium=', '?terrarium=../bad', '?terrarium=a&terrarium=b']) expect((await client.delete('/api/care-profiles/p' + query).send({ confirmed: true })).status).toBe(400);
  expect((await client.delete('/api/care-profiles/p?terrarium=unknown').send({ confirmed: true })).status).toBe(404);
  expect((await setup({ tPaths: null }).client.delete('/api/care-profiles/p?terrarium=arbitrary').send({ confirmed: true })).status).toBe(404);
  expect(mutateCareProfile).not.toHaveBeenCalled();
});
test('unauthorized role cannot reach either mutation', async () => {
  const { client, mutateCareProfile } = setup({ role: 'invalid-role' });
  expect((await client.delete('/api/care-profiles/p?terrarium=arbitrary').send({ confirmed: true })).status).toBe(403);
  expect(mutateCareProfile).not.toHaveBeenCalled();
  expect(decide({ role: 'owner', method: 'DELETE', path: '/api/care-profiles/p', isDemoScope: true }).allowed).toBe(true);
  expect(decide({ role: 'owner', method: 'DELETE', path: '/api/residents/r/care-profile', isDemoScope: true }).allowed).toBe(true);
});
test.each([
  ['CARE_PROFILE_IN_USE', 409, 409], ['CARE_PROFILE_BODY_INVALID', 400, 400], ['BASELINE_EPOCH_CONFLICT', undefined, 409],
  ['LIFECYCLE_REPAIR_PENDING', undefined, 409], ['DEMO_WORKSPACE_STALE', undefined, 409], ['ENOENT', undefined, 404],
  ['EIO', undefined, 503], ['RESIDENT_CONTEXT_UNAVAILABLE', undefined, 503], [undefined, undefined, 503]
])('maps mutation failure %s safely', async (code, status, expected) => {
  const error = Object.assign(new Error('/private/data'), { code, status, ...(code === 'CARE_PROFILE_IN_USE' ? { fields: { resident_ids: ['r'], reference_count: 1 } } : {}) });
  const { client } = setup({ mutation: async () => { throw error; } });
  const response = await client.delete('/api/care-profiles/p?terrarium=arbitrary').set('X-Baseline-Revision', revision).send({ confirmed: true });
  expect(response.status).toBe(expected); expect(JSON.stringify(response.body)).not.toContain('/private');
  if (code === 'CARE_PROFILE_IN_USE') expect(response.body.resident_ids).toEqual(['r']);
});

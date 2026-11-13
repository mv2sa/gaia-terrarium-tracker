'use strict';

const { decide } = require('../lib/authorization');

describe('exact C07 Owner route policy', () => {
  test.each([
    ['GET', '/api/backup/keys/status'],
    ['POST', '/api/backup/keys/confirm'],
    ['POST', '/api/backup/keys/operations'],
    ['POST', '/api/backup/keys/exports/04674a69-e99f-4eb9-af90-2e552e8f2130/download']
  ])('%s %s is Owner-only and refuses active Demo scope', (method, path) => {
    expect(decide({ role: 'owner', method, path }).allowed).toBe(true);
    for (const role of ['keeper', 'demo', 'corrupt']) {
      expect(decide({ role, method, path }).allowed).toBe(false);
    }
    expect(decide({ role: 'owner', method, path, isDemoScope: true }).allowed).toBe(false);
  });

  test('no broad prefix or incorrect method exemption exists', () => {
    for (const [method, path] of [['GET', '/api/backup/keys/operations'],
      ['POST', '/api/backup/keys/status'], ['GET', '/api/backup/keys/exports/id/download'],
      ['POST', '/api/backup/keys/exports/id/download/extra'], ['POST', '/api/backup/keys/unclassified']]) {
      expect(decide({ role: 'owner', method, path }).allowed).toBe(false);
    }
  });
});

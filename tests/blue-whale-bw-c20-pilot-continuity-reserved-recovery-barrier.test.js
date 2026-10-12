'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createReservedPublicationFixture, makeContinuityTestEvent } = require('./helpers/bw-reserved-publication-fixture');
const { writePreparedIntent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');
const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

describe('Owned reservations retain the unrelated-intent recovery barrier', () => {
  let root, fixture;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-reserved-intent-'));
    fs.chmodSync(root, 0o700);
    fixture = await createReservedPublicationFixture({ tmpDir: root });
  });
  afterEach(() => { fixture?.cleanup(); if (root) fs.rmSync(root, { recursive: true }); });

  function readOptional(file) { return fs.existsSync(file) ? fs.readFileSync(file) : null; }
  function snapshot() {
    const journal = fixture.fix.fileContext.journalRoot;
    return { cursor: fixture.cohort.cursor(), pending: auth.getPendingReservation(fixture.authority),
      ticket: auth.getActiveReservationTicket(fixture.authority),
      events: readOptional(path.join(fixture.roots.N, 'keeper-continuity/events.json')),
      sidecar: readOptional(path.join(fixture.roots.N, 'keeper-continuity/reservations.json')),
      intents: fs.readdirSync(path.join(journal, 'intents')).map(name => [name, fs.readFileSync(path.join(journal, 'intents', name))]),
      publications: fs.readFileSync(path.join(journal, 'publications/publications.jsonl')) };
  }

  test.each(['reserve', 'publish'])('an unrelated profile intent blocks %s without any state change', async phase => {
    const request = { installationContext: fixture.installCtx, transactionId: 'owned-reservation', event: makeContinuityTestEvent(501) };
    const ticket = phase === 'publish' ? await fixture.cohort.reserveContinuity(request) : null;
    writePreparedIntent(path.join(fixture.fix.fileContext.journalRoot, 'intents'), 'unrecovered-profile', {
      transactionId: 'unrecovered-profile', kind: 'profile_put', state: 'PREPARED', root: 'R', path: 'forest-1/resident-fixture.json'
    });
    const before = snapshot();
    if (phase === 'reserve') await expect(fixture.cohort.reserveContinuity(request)).rejects.toThrow(/Pending intent.*recovery/i);
    else await expect(fixture.cohort.publishReservedContinuity({ installationContext: fixture.installCtx, ticket })).rejects.toThrow(/Pending intent.*recovery/i);
    expect(snapshot()).toEqual(before);
  });
});

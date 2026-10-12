'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createReservedPublicationFixture, createPostC1ReservedFixture, makeContinuityTestEvent } = require('./helpers/bw-reserved-publication-fixture');
const auth = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

describe('Owned reservation identity and terminal integrity', () => {
  let root, fixture;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-reserved-integrity-'));
    fs.chmodSync(root, 0o700);
  });
  afterEach(() => { fixture?.cleanup(); fixture = null; fs.rmSync(root, { recursive: true }); });

  test('public roots and incarnation inputs cannot redirect a genuine native operation', async () => {
    fixture = await createReservedPublicationFixture({ tmpDir: root });
    const alternate = path.join(root, 'alternate');
    fs.mkdirSync(alternate, { mode: 0o700 });
    expect(Object.isFrozen(fixture.cohort.roots)).toBe(true);
    expect(() => { fixture.cohort.roots.N = alternate; }).toThrow(TypeError);
    const request = { installationContext: fixture.installCtx, transactionId: 'fixed-source', event: makeContinuityTestEvent(701) };
    await fixture.cohort.reserveContinuity(request);
    expect(fs.existsSync(path.join(fixture.roots.N, 'keeper-continuity/reservations.json'))).toBe(true);
    expect(fs.readdirSync(alternate)).toEqual([]);
  });

  test('the complete request is captured before asynchronous execution', async () => {
    fixture = await createReservedPublicationFixture({ tmpDir: root });
    const request = { installationContext: fixture.installCtx, transactionId: 'captured-id', event: makeContinuityTestEvent(702) };
    const pending = fixture.cohort.reserveContinuity(request);
    request.transactionId = '../invalid-id';
    request.installationContext = {};
    request.event.subject_label = 'wrong-keeper';
    const ticket = await pending;
    expect(ticket.transactionId).toBe('captured-id');
    const publish = { installationContext: fixture.installCtx, ticket };
    const publication = fixture.cohort.publishReservedContinuity(publish);
    publish.ticket = {};
    publish.installationContext = {};
    expect((await publication).status).toBe('COMMITTED');
    const events = JSON.parse(fs.readFileSync(path.join(fixture.roots.N, 'keeper-continuity/events.json'))).events;
    expect(events[0].subject_label).toBe('keeper_alpha');
    expect(auth.getPendingReservation(fixture.authority)).toBeNull();
  });

  test.each(['eventsHash', 'category', 'root', 'path', 'presence'])('corrupt checkpoint %s retains protected uncertainty', async field => {
    let armed = false;
    fixture = await createPostC1ReservedFixture({ tmpDir: root, faultCallback: point => {
      if (!armed || point !== 'pendingclear') return;
      const file = path.join(fixture.fix.fileContext.journalRoot, 'state', `N_${Buffer.from('keeper-continuity/events.json').toString('hex')}.json`);
      const checkpoint = JSON.parse(fs.readFileSync(file));
      checkpoint[field] = field === 'presence' ? false : 'invalid';
      fs.writeFileSync(file, JSON.stringify(checkpoint), { mode: 0o600 });
    } });
    const ticket = await fixture.cohort.reserveContinuity({ installationContext: fixture.installCtx,
      transactionId: 'checkpoint-guard', event: makeContinuityTestEvent(703) });
    armed = true;
    await expect(fixture.cohort.publishReservedContinuity({ installationContext: fixture.installCtx, ticket }))
      .rejects.toThrow(/completion lacks exact/i);
    expect(auth.getPendingReservation(fixture.authority).phase).toBe('NATIVE_VERIFIED');
    expect(auth.getActiveReservationTicket(fixture.authority)).not.toBeNull();
  });

  test.each(['clone', 'missing'])('completed replay refuses a %s of the current events allocation', async mode => {
    fixture = await createPostC1ReservedFixture({ tmpDir: root });
    const request = { installationContext: fixture.installCtx, transactionId: 'completed-replay-integrity', event: makeContinuityTestEvent(704) };
    const ticket = await fixture.cohort.reserveContinuity(request);
    await fixture.cohort.publishReservedContinuity({ installationContext: fixture.installCtx, ticket });
    const file = path.join(fixture.roots.N, 'keeper-continuity/events.json');
    const bytes = fs.readFileSync(file);
    if (mode === 'clone') {
      const copy = path.join(root, 'copy');
      fs.writeFileSync(copy, bytes, { mode: 0o600 });
      fs.renameSync(copy, file);
    } else fs.unlinkSync(file);
    const cursor = fixture.cohort.cursor();
    await expect(fixture.cohort.reserveContinuity(request)).rejects.toThrow();
    await expect(fixture.cohort.publishReservedContinuity({ installationContext: fixture.installCtx, ticket })).rejects.toThrow();
    expect(fixture.cohort.cursor()).toEqual(cursor);
    expect(auth.getPendingReservation(fixture.authority)).toBeNull();
  });
});

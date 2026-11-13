'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { startWeightFixture } = require('./smoke/ex04-fixture');

function expectPrivateFixtureRoot(root) {
  expect(typeof root).toBe('string');
  expect(path.isAbsolute(root)).toBe(true);
  expect(path.basename(root)).toMatch(/^ex04-browser-/);
  const stat = fs.lstatSync(root);
  expect(stat.isDirectory()).toBe(true);
  expect(stat.isSymbolicLink()).toBe(false);
  expect(stat.uid).toBe(process.getuid());
  expect(stat.mode & 0o777).toBe(0o700);
  expect(fs.realpathSync(root)).toBe(root);
}

async function preserveAfterUnexpectedTestFailure(fixture) {
  if (!fixture) return;
  try { await fixture.stop({ preserveRoot: true }); }
  catch (_) { /* A failed child remains private evidence at its generated root. */ }
}

test('default successful stop drains runtime resources before removing its generated root', async () => {
  let fixture;
  let outcome;
  try {
    fixture = await startWeightFixture();
    const root = fixture.fixtureRoot;
    expectPrivateFixtureRoot(root);
    expect(fs.existsSync(path.join(root, 'notes', 'terrariums.json'))).toBe(true);

    outcome = await fixture.stop();
    expect(outcome).toMatchObject({ lifecycleStatus: 'drained', rootRemoved: true,
      rootPreserved: false, failureCode: null });
    expect(fs.existsSync(root)).toBe(false);
    console.log(`EX04_RETENTION_EVIDENCE success root=${root} lifecycle=${outcome.lifecycleStatus} removed=${outcome.rootRemoved}`);
  } finally { if (!outcome) await preserveAfterUnexpectedTestFailure(fixture); }
});

test('explicit retention leaves the private generated source fixture intact after a successful drain', async () => {
  let fixture;
  let outcome;
  try {
    fixture = await startWeightFixture();
    const root = fixture.fixtureRoot;
    expectPrivateFixtureRoot(root);
    const sourceFile = path.join(root, 'notes', 'terrariums.json');
    const before = fs.readFileSync(sourceFile);

    const firstStop = fixture.stop();
    const repeatedStop = fixture.stop({ preserveRoot: true });
    [outcome] = await Promise.all([firstStop, repeatedStop]);
    expect(outcome).toMatchObject({ lifecycleStatus: 'drained', rootRemoved: false,
      rootPreserved: true, failureCode: null });
    expectPrivateFixtureRoot(root);
    expect(fs.readFileSync(sourceFile)).toEqual(before);
    console.log(`EX04_RETENTION_EVIDENCE retained root=${root} lifecycle=${outcome.lifecycleStatus} preserved=${outcome.rootPreserved}`);

    // The test itself may remove this verified, drained fixture after asserting stop() retained it.
    fs.rmSync(root, { recursive: true, force: false });
  } finally { if (!outcome) await preserveAfterUnexpectedTestFailure(fixture); }
});

test('preserve predicate observes a status change immediately before the finalization acknowledgement', async () => {
  let fixture;
  let outcome;
  let status = 'passed';
  let predicateCalls = 0;
  try {
    fixture = await startWeightFixture();
    const root = fixture.fixtureRoot;
    const stopping = fixture.stop({ preserveRootIf: () => {
      predicateCalls++;
      return status === 'timedOut';
    } });
    expect(predicateCalls).toBe(0);
    status = 'timedOut';
    outcome = await stopping;
    expect(predicateCalls).toBe(1);
    expect(outcome).toMatchObject({ lifecycleStatus: 'drained', rootRemoved: false,
      rootPreserved: true, failureCode: null });
    expectPrivateFixtureRoot(root);
    console.log(`EX04_RETENTION_EVIDENCE late-ack root=${root} status=${status} preserved=${outcome.rootPreserved}`);
  } finally { if (!outcome) await preserveAfterUnexpectedTestFailure(fixture); }
});

test('an explicit false preserve predicate authorizes removal only after a successful drain', async () => {
  let fixture;
  let outcome;
  let predicateCalls = 0;
  try {
    fixture = await startWeightFixture();
    const root = fixture.fixtureRoot;
    outcome = await fixture.stop({ preserveRootIf: () => { predicateCalls++; return false; } });
    expect(predicateCalls).toBe(1);
    expect(outcome).toMatchObject({ lifecycleStatus: 'drained', rootRemoved: true,
      rootPreserved: false, failureCode: null });
    expect(fs.existsSync(root)).toBe(false);
    console.log(`EX04_RETENTION_EVIDENCE predicate-clear root=${root} lifecycle=${outcome.lifecycleStatus} removed=${outcome.rootRemoved}`);
  } finally { if (!outcome) await preserveAfterUnexpectedTestFailure(fixture); }
});

test.each([
  ['nonboolean undefined', () => undefined],
  ['unknown value', () => 'unknown'],
  ['throwing predicate', () => { throw new Error('EX04_TEST_PREDICATE_THROW'); }]
])('%s preserve predicate retains on uncertainty', async (_label, predicate) => {
  let fixture;
  let outcome;
  try {
    fixture = await startWeightFixture();
    const root = fixture.fixtureRoot;
    outcome = await fixture.stop({ preserveRootIf: predicate });
    expect(outcome).toMatchObject({ lifecycleStatus: 'drained', rootRemoved: false,
      rootPreserved: true, failureCode: null });
    expectPrivateFixtureRoot(root);
    console.log(`EX04_RETENTION_EVIDENCE predicate-uncertain root=${root} lifecycle=${outcome.lifecycleStatus} preserved=${outcome.rootPreserved}`);
  } finally { if (!outcome) await preserveAfterUnexpectedTestFailure(fixture); }
});

test.each([
  ['failed', 'failed', 'EX04_RUNTIME_SHUTDOWN_FAILED'],
  ['unknown', 'unknown', 'EX04_RUNTIME_SHUTDOWN_UNKNOWN']
])('%s lifecycle settlement retains its generated root and reports failure truthfully', async (control, status, code) => {
  let fixture;
  let root;
  let stopError;
  try {
    fixture = await startWeightFixture({ shutdownControl: control });
    root = fixture.fixtureRoot;
    expectPrivateFixtureRoot(root);
    try { await fixture.stop(); }
    catch (error) { stopError = error; }

    expect(stopError).toMatchObject({ code });
    expect(stopError.stopOutcome).toMatchObject({ lifecycleStatus: status, rootRemoved: false,
      rootPreserved: true, failureCode: code });
    expect(fs.existsSync(root)).toBe(true);
    expect(fs.existsSync(path.join(root, 'notes', 'terrariums.json'))).toBe(true);
    console.log(`EX04_RETENTION_EVIDENCE retained-failure root=${root} lifecycle=${status} code=${code}`);
  } finally { if (!stopError) await preserveAfterUnexpectedTestFailure(fixture); }
});

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { runPhase1 } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker');
const { bootstrapContinuityComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const { getActiveContinuityOperation } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');

describe('Continuity current native-version custody', () => {
  let root, config, pin, opened;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-continuity-custody-'));
    fs.chmodSync(root, 0o700);
    config = { authorityRoot: path.join(root, 'authority'), dbDir: path.join(root, 'db'),
      filesRoot: path.join(root, 'files'), stagingRoot: path.join(root, 'staging'),
      terrariumId: 'forest-1', continuity: true };
    pin = (await runPhase1(config)).trustedPin;
  });
  afterEach(() => {
    opened?.close();
    opened = null;
    fs.rmSync(root, { recursive: true });
  });

  async function boot() {
    opened = await bootstrapContinuityComponent({ authorityRoot: config.authorityRoot,
      trustedPin: pin, expectedTerrariumId: config.terrariumId });
    return opened;
  }

  function event(id) {
    return { event_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
      timestamp: '2026-10-01T09:03:00.000Z', transition: 'owner_promoted',
      actor_label: 'fixture_owner', subject_label: 'fixture_keeper' };
  }

  test('a byte-identical clone before cold reopening cannot acquire source custody', async () => {
    const file = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json');
    const bytes = fs.readFileSync(file);
    const replacement = path.join(root, 'replacement');
    fs.writeFileSync(replacement, bytes, { mode: 0o600 });
    fs.renameSync(replacement, file);
    await expect(boot()).rejects.toThrow(/cloned|replaced|allocation|custody/i);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  test.each(['replace', 'remove'])('unknown predecessor %s refuses before native PREPARE', async mode => {
    const b = await boot();
    const file = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json');
    const before = fs.readFileSync(file);
    if (mode === 'replace') {
      const replacement = path.join(root, 'replacement');
      fs.writeFileSync(replacement, before, { mode: 0o600 });
      fs.renameSync(replacement, file);
    } else fs.unlinkSync(file);
    const cursor = b.source.fileCohort.cursor();
    await expect(b.source.fileCohort.mergeContinuity({ installationContext: b.installationContext,
      transactionId: 'must-not-launder', events: [event(104)] })).rejects.toThrow();
    expect(b.source.fileCohort.cursor()).toEqual(cursor);
    expect(fs.readdirSync(path.join(config.filesRoot, 'pilot-journal', 'intents'))).toEqual([]);
    expect(fs.existsSync(file)).toBe(mode === 'replace');
  });

  test('native replacement retains the new allocation and preserves historical anchors', async () => {
    const b = await boot();
    const file = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json');
    const original = fs.lstatSync(file, { bigint: true });
    const beforeLinks = fs.readdirSync(path.join(config.authorityRoot, 'allocations')).filter(name => name.startsWith('continuity-'));
    await b.source.fileCohort.mergeContinuity({ installationContext: b.installationContext,
      transactionId: 'legitimate-native-version', events: [event(104)] });
    const now = fs.lstatSync(file, { bigint: true });
    expect(now.ino).not.toBe(original.ino);
    expect(now.nlink).toBe(2n);
    for (const name of beforeLinks) expect(fs.lstatSync(path.join(config.authorityRoot, 'allocations', name)).nlink).toBe(1);
  });

  test('a NOOP operation ID cannot be reused with different input', async () => {
    const b = await boot();
    const original = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'))).events[0];
    const cursor = b.source.fileCohort.cursor();
    const noop = await b.source.fileCohort.mergeContinuity({ installationContext: b.installationContext,
      transactionId: 'noop-identity', events: [original] });
    expect(noop.status).toBe('NOOP');
    expect(b.source.fileCohort.cursor()).toEqual(cursor);
    await expect(b.source.fileCohort.mergeContinuity({ installationContext: b.installationContext,
      transactionId: 'noop-identity', events: [event(105)] })).rejects.toThrow(/conflict/i);
    expect(b.source.fileCohort.cursor()).toEqual(cursor);
  });

  test('caller mutation cannot change the event committed under the captured request identity', async () => {
    const b = await boot();
    const incoming = [event(106)];
    const original = JSON.parse(JSON.stringify(incoming[0]));
    const pending = b.source.fileCohort.mergeContinuity({ installationContext: b.installationContext,
      transactionId: 'immutable-request', events: incoming });
    incoming[0].subject_label = 'not_the_captured_keeper';
    incoming.push(event(107));
    await pending;
    const document = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json')));
    expect(document.events.find(item => item.event_id === original.event_id)).toEqual(original);
    expect(document.events.some(item => item.event_id === event(107).event_id)).toBe(false);
    expect((await b.source.fileCohort.mergeContinuity({ installationContext: b.installationContext,
      transactionId: 'immutable-request', events: [original] })).replayed).toBe(true);
  });

  test('a continuity NOOP reserves its operation identity against observation and profile writes', async () => {
    const b = await boot();
    const original = JSON.parse(fs.readFileSync(path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json'))).events[0];
    const cursor = b.source.fileCohort.cursor();
    await b.source.fileCohort.mergeContinuity({ installationContext: b.installationContext,
      transactionId: 'shared-noop-id', events: [original] });
    await expect(b.source.fileCohort.appendObservation({ transactionId: 'shared-noop-id',
      terrariumId: 'forest-1', record: { timestamp: '2026-10-01T10:00:00.000Z', resident_notes: 'must not append' } }))
      .rejects.toThrow(/identity|NOOP/i);
    await expect(b.source.fileCohort.putProfile({ transactionId: 'shared-noop-id',
      terrariumId: 'forest-1', residentId: 'resident-forest-1-archived', profile: { story: 'must not replace' } }))
      .rejects.toThrow(/identity|NOOP/i);
    expect(b.source.fileCohort.cursor()).toEqual(cursor);
  });

  test('a fabricated operation cannot authorize retained allocations', () => {
    expect(() => getActiveContinuityOperation({ kind: 'native-continuity-operation' })).toThrow();
    expect(() => require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority')
      .advanceNativeContinuityCustody({ kind: 'native-continuity-operation' })).toThrow();
  });

  test('source-owned NOOP JSON cannot suppress a never-performed event', async () => {
    const { openPinnedFixtureAuthority, readAuthenticatedProof } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const authority = openPinnedFixtureAuthority({ authorityRoot: config.authorityRoot, trustedPin: pin });
    let proof;
    try { proof = readAuthenticatedProof({ authority, expectedTerrariumId: 'forest-1' }); }
    finally { authority.close(); }
    const scope = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity').installationScopeSha256({
      roots: proof.signedEnrollment.payload.roots, terrariumId: 'forest-1', incarnation: proof.signedEnrollment.payload.rootIncarnations.N
    });
    const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
    const requestDigest = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-cut').sha256Hex(
      canonicalJson({ kind: 'continuity_merge', installationScopeSha256: scope, events: [event(999)] }));
    const file = path.join(config.filesRoot, 'pilot-journal', 'continuity-noops.jsonl');
    fs.writeFileSync(file, JSON.stringify({ transactionId: 'forged-noop', kind: 'continuity_merge', disposition: 'NOOP', requestDigest,
      result: { transactionId: 'forged-noop', status: 'NOOP', sequence: '0', digest: '0'.repeat(64), added: 0, noOps: 1 } }) + '\n', { mode: 0o600 });
    await expect(boot()).rejects.toThrow(/NOOP.*protected|protected.*NOOP/i);
  });

  test.each(['canonical', 'trailing', 'dot', 'parent'])('a different journal cannot borrow protected installation via %s spelling', async spelling => {
    const b = await boot();
    const foreignJournal = path.join(root, 'foreign-journal');
    fs.cpSync(b.state.journalRoot, foreignJournal, { recursive: true });
    fs.unlinkSync(path.join(foreignJournal, '.publisher.lock'));
    function privatize(directory) {
      fs.chmodSync(directory, 0o700);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) privatize(file); else fs.chmodSync(file, 0o600);
      }
    }
    privatize(foreignJournal);
    const alias = spelling === 'trailing' ? `${b.state.roots.N}/` : spelling === 'dot' ? `${b.state.roots.N}/.` :
      spelling === 'parent' ? `${b.state.roots.N}/forest-1/..` : b.state.roots.N;
    const foreignRoots = { ...b.state.roots, N: alias };
    const foreign = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort').reopenPilotFileCohort({
      roots: foreignRoots, journalRoot: foreignJournal, terrariumId: 'forest-1', registry: JSON.parse(JSON.stringify(b.fileContext.registry)),
      incarnations: b.fileContext.incarnations, continuityEnabled: true
    });
    try {
      const context = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context').mintPilotFileContext({
        cohort: foreign, roots: foreignRoots, journalRoot: foreignJournal, registry: foreign.registry, incarnations: b.fileContext.incarnations
      });
      const installationContext = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity').createInstallationContext({
        fileContext: context, cohort: foreign, roots: foreignRoots, registry: foreign.registry, terrariumId: 'forest-1', incarnation: b.fileContext.incarnations.N
      });
      const file = path.join(config.filesRoot, 'N', 'keeper-continuity', 'events.json');
      const bytes = fs.readFileSync(file);
      await expect(foreign.mergeContinuity({ installationContext, transactionId: 'foreign-install-write', events: [event(998)] }))
        .rejects.toThrow(/protected installation|custody/i);
      expect(fs.readFileSync(file)).toEqual(bytes);
    } finally { foreign.close(); }
  });

  test.each(['sealed', 'cloned-root'])('genesis custody refuses %s mutation before source effects', async mode => {
    const extra = path.join(root, 'genesis-source');
    const { createPilotDbFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
    const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
    const { mintPilotDbContext, mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
    const { provisionFixtureAuthority } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
    const cadence = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
    const db = createPilotDbFixture({ scratchRoot: path.join(extra, 'db'), terrariumId: 'forest-1', scale: 4 });
    const files = createPilotFileFixture({ root: path.join(extra, 'files'), terrariumId: 'forest-1', historyRows: 3, continuityEnabled: true });
    const { authority } = provisionFixtureAuthority({ authorityRoot: path.join(extra, 'authority') });
    try {
      const source = { dbLedger: db.ledger, fileCohort: files.cohort };
      const dc = mintPilotDbContext({ ledger: db.ledger, dbPath: db.dbPath, epoch: db.epoch, registry: db.registry });
      const fc = mintPilotFileContext({ cohort: files.cohort, roots: files.roots, registry: files.registry,
        journalRoot: files.journalRoot, incarnations: files.incarnations });
      const capture = await cadence.captureContinuitySeed({ db: db.db, dbContext: dc, fileContext: fc, source,
        stagingRoot: path.join(extra, 'seed') });
      const enrollment = await cadence.enrollContinuitySources({ authority, dbContext: dc, fileContext: fc, source, seedRef: capture.seedRef });
      const scope = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-security')
        .admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });
      try {
        const context = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity')
          .createInstallationContext({ fileContext: fc, cohort: files.cohort, roots: files.roots, registry: files.registry,
            terrariumId: 'forest-1', incarnation: files.incarnations.N });
        if (mode === 'cloned-root') {
          const copy = path.join(extra, 'cloned-N');
          fs.cpSync(files.roots.N, copy, { recursive: true });
          function privatize(directory) {
            fs.chmodSync(directory, 0o700);
            for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
              const item = path.join(directory, entry.name);
              if (entry.isDirectory()) privatize(item); else fs.chmodSync(item, 0o600);
            }
          }
          privatize(copy);
          fs.rmSync(files.roots.N, { recursive: true });
          fs.renameSync(copy, files.roots.N);
          const cursor = files.cohort.cursor();
          await expect(files.cohort.mergeContinuity({ installationContext: context,
            transactionId: 'cloned-genesis', events: [event(201)] })).rejects.toMatchObject({ code: 'ALLOCATION_VALIDATION_FAILED' });
          expect(files.cohort.cursor()).toEqual(cursor);
          expect(fs.existsSync(path.join(files.roots.N, 'keeper-continuity', 'events.json'))).toBe(false);
          expect(fs.readdirSync(path.join(files.journalRoot, 'intents'))).toEqual([]);
          return;
        }
        await files.cohort.mergeContinuity({ installationContext: context, transactionId: 'genesis-first', events: [event(201)] });
        const staging = path.join(extra, 'cut');
        const candidate = await cadence.stageContinuityDelta({ dbContext: dc, fileContext: fc, source,
          verifiedSeed: capture.seedRef, ownedStagingRoot: staging });
        const verified = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify')
          .verifyComponentDelta({ candidate, stagingRoot: staging });
        await cadence.commitContinuityHandoff({ authority, enrollment, verifiedCut: verified, source,
          stagingRoot: staging, expectedHead: null });
        const file = path.join(files.roots.N, 'keeper-continuity', 'events.json');
        const before = fs.readFileSync(file);
        const cursor = files.cohort.cursor();
        await expect(files.cohort.mergeContinuity({ installationContext: context, transactionId: 'stale-genesis',
          events: [event(202)] })).rejects.toMatchObject({ code: 'STALE_SESSION_FENCE' });
        expect(fs.readFileSync(file)).toEqual(before);
        expect(files.cohort.cursor()).toEqual(cursor);
        expect(fs.readdirSync(path.join(files.journalRoot, 'intents'))).toEqual([]);
      } finally { scope.release(); }
    } finally { authority.close(); db.close(); files.cleanup(); }
  });
});

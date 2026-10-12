'use strict';

// BW-C20:F test-only subprocess fixture launcher.
//
// This helper exists solely so the continuity interruption test can prove that a
// protected NOOP operation identity is durable across a real process boundary
// (not an in-memory WeakMap). It builds genuine public fixtures through the
// canonical APIs, performs the positive C1 seal plus a NOOP, and on a second
// process re-bootstraps the same authority and attempts to reuse the NOOP
// transaction id with conflicting input.
//
// It emits only a trusted pin and bounded outcome flags on stdout; it never
// prints private keys or authority internals. It is not production code and is
// never required by the server.

const fs = require('fs');
const path = require('path');

const { createPilotDbFixture } = require('./pilot-db-fixtures');
const { createPilotFileFixture } = require('./pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('./pilot-context');
const { provisionFixtureAuthority } = require('./pilot-component-authority');
const cadence = require('./pilot-component-bootstrap-continuity');
const { admitAuthorityAllocationScope } = require('./pilot-file-security');
const { createInstallationContext } = require('./pilot-file-continuity');
const { verifyComponentDelta } = require('./pilot-component-verify');
const { openAuthorityDatabase } = require('./pilot-component-authority-store');

const NOOP_TX = 'noop-p1';

function event(id, subjectLabel) {
  return {
    event_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    timestamp: '2026-10-01T09:03:00.000Z',
    transition: 'owner_promoted',
    actor_label: 'fixture_owner',
    subject_label: subjectLabel || 'fixture_keeper'
  };
}

function eventsPath(config) {
  return path.join(path.resolve(config.filesRoot), 'N', 'keeper-continuity', 'events.json');
}

function intentsList(config) {
  return fs.readdirSync(path.join(path.resolve(config.filesRoot), 'pilot-journal', 'intents')).sort();
}

function custodySnapshot(config) {
  const { db } = openAuthorityDatabase(path.resolve(config.authorityRoot));
  try {
    const rows = Object.fromEntries(
      db.prepare('SELECT key, value FROM authority_meta').all().map(row => [row.key, row.value])
    );
    return {
      current: rows['continuity-current-v1'] || null,
      pending: rows['continuity-pending-v1'] || null
    };
  } finally {
    db.close();
  }
}

async function phase1(config) {
  const authorityRoot = path.resolve(config.authorityRoot);
  const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });
  const db = createPilotDbFixture({ scratchRoot: config.dbDir, scale: 4, terrariumId: config.terrariumId });
  const files = createPilotFileFixture({
    root: config.filesRoot,
    terrariumId: config.terrariumId,
    historyRows: 3,
    continuityEnabled: true
  });
  const source = { dbLedger: db.ledger, fileCohort: files.cohort };
  const dbContext = mintPilotDbContext({
    ledger: db.ledger, dbPath: db.dbPath, epoch: db.epoch, registry: db.registry
  });
  const fileContext = mintPilotFileContext({
    cohort: files.cohort, roots: files.roots, registry: files.registry,
    journalRoot: files.journalRoot, incarnations: files.incarnations
  });
  const capture = await cadence.captureContinuitySeed({
    db: db.db, dbContext, fileContext, source, stagingRoot: path.join(config.stagingRoot, 'seed')
  });
  const enrollment = await cadence.enrollContinuitySources({
    authority, dbContext, fileContext, source, seedRef: capture.seedRef
  });
  const allocScope = admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });
  try {
    const installationContext = createInstallationContext({
      fileContext, cohort: files.cohort, roots: files.roots, registry: files.registry,
      terrariumId: config.terrariumId, incarnation: files.incarnations.N
    });
    const first = event(501);
    const committed = await files.cohort.mergeContinuity({
      installationContext, transactionId: 'c1', events: [first]
    });
    if (committed.status !== 'COMMITTED') throw new Error(`C1 did not commit: ${committed.status}`);
    const noop = await files.cohort.mergeContinuity({
      installationContext, transactionId: NOOP_TX, events: [first]
    });
    if (noop.status !== 'NOOP') throw new Error(`Expected NOOP, got ${noop.status}`);
    const sourceAllocationLinks = Number(fs.lstatSync(eventsPath(config), { bigint: true }).nlink);

    const stagingRoot = path.join(config.stagingRoot, 'cut-1');
    const candidate = await cadence.stageContinuityDelta({
      dbContext, fileContext, source, verifiedSeed: capture.seedRef, ownedStagingRoot: stagingRoot
    });
    const verifiedCut = verifyComponentDelta({ candidate, stagingRoot });
    const head = await cadence.commitContinuityHandoff({
      authority, enrollment, verifiedCut, source, stagingRoot, expectedHead: null
    });
    return {
      trustedPin,
      headSha256: head.headSha256,
      c1EventId: first.event_id,
      c1Event: first,
      noopTransactionId: NOOP_TX,
      eventsExists: fs.existsSync(eventsPath(config)),
      sourceAllocationLinks
    };
  } finally {
    allocScope.release();
    try { files.cohort.close(); } catch (_) {}
    try { db.close(); } catch (_) {}
    try { authority.close(); } catch (_) {}
  }
}

async function phase2(config) {
  const { bootstrapContinuityComponent } = require('./pilot-component-bootstrap-continuity');
  const opened = await bootstrapContinuityComponent({
    authorityRoot: path.resolve(config.authorityRoot),
    trustedPin: config.trustedPin,
    expectedTerrariumId: config.terrariumId
  });
  try {
    const file = eventsPath(config);
    const beforeBytes = fs.readFileSync(file);
    const cursorBefore = opened.source.fileCohort.cursor();
    const intentsBefore = intentsList(config);
    const custodyBefore = custodySnapshot(config);

    // 1) The exact same NOOP input replays the durable NOOP record across the
    //    process boundary (not an in-memory WeakMap).
    const same = await opened.source.fileCohort.mergeContinuity({
      installationContext: opened.installationContext,
      transactionId: NOOP_TX,
      events: [config.c1Event]
    });

    // 2) Different input reusing the NOOP transaction id is refused.
    let differentRefused = false;
    let differentMessage = null;
    try {
      await opened.source.fileCohort.mergeContinuity({
        installationContext: opened.installationContext,
        transactionId: NOOP_TX,
        events: [event(502, 'conflicting_keeper')]
      });
    } catch (err) {
      differentRefused = true;
      differentMessage = err.message;
    }

    // 3) Reusing the committed transaction id with different input is refused.
    let committedRefused = false;
    let committedMessage = null;
    try {
      await opened.source.fileCohort.mergeContinuity({
        installationContext: opened.installationContext,
        transactionId: 'c1',
        events: [event(503, 'committed_conflict')]
      });
    } catch (err) {
      committedRefused = true;
      committedMessage = err.message;
    }

    return {
      sameReplayStatus: same.status,
      sameReplayReplayed: same.replayed,
      sameReplaySequence: same.sequence,
      differentRefused,
      differentMessage,
      committedRefused,
      committedMessage,
      cursorUnchanged: JSON.stringify(opened.source.fileCohort.cursor()) === JSON.stringify(cursorBefore),
      bytesUnchanged: fs.readFileSync(file).equals(beforeBytes),
      intentsUnchanged: JSON.stringify(intentsList(config)) === JSON.stringify(intentsBefore),
      custodyUnchanged: JSON.stringify(custodySnapshot(config)) === JSON.stringify(custodyBefore),
      headSha256: opened.state.headSha256
    };
  } finally {
    try { opened.close(); } catch (_) {}
  }
}

if (require.main === module) {
  const [, , phase, configFile] = process.argv;
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const run = phase === 'p1' ? phase1 : phase === 'p2' ? phase2 : null;
  if (!run) {
    process.stderr.write(`Unknown phase: ${phase}\n`);
    process.exit(1);
  }
  run(config)
    .then(result => {
      process.stdout.write(JSON.stringify(result || {}) + '\n');
      process.exit(0);
    })
    .catch(err => {
      process.stderr.write(String(err.stack || err.message) + '\n');
      process.exit(1);
    });
}

module.exports = { phase1, phase2, event, eventsPath };

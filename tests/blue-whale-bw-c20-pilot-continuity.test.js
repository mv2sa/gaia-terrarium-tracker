'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createPilotFileCohort
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
const { mintPilotFileContext } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const {
  createInstallationContext,
  assertInstallationContext,
  isContinuityEnabledCohort,
  continuityAuthorityPath,
  reservationsPath,
  readAuthorityPresence,
  CONTINUITY_KIND
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const { validateAuthorityDocument, AUTHORITY_FORMAT } = require('../lib/keeper-continuity-schema');
const { RESERVATIONS_FORMAT } = require('../tools/blue-whale/bw-c20-durable-admission/file-native-contracts');
const { BlockedStateError } = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

const TID = 'forest-1';

function event(cut, overrides = {}) {
  return {
    event_id: `00000000-0000-4000-8000-${String(cut).padStart(12, '0')}`,
    timestamp: `2026-10-01T${String(10 + (cut % 12)).padStart(2, '0')}:00:00.000Z`,
    transition: 'owner_promoted',
    actor_label: 'system_bootstrap',
    subject_label: `keeper_${cut}`,
    ...overrides
  };
}

function buildFixture({ continuityEnabled = true, historyRows = 2, fault } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-continuity-'));
  fs.chmodSync(root, 0o700);
  const roots = {
    N: path.join(root, 'N'),
    T: path.join(root, 'T'),
    R: path.join(root, 'R')
  };
  const journalRoot = path.join(root, 'pilot-journal');
  const registry = {
    version: 1,
    terrariums: [{ id: TID, name: `Generated ${TID}`, has_camera: false, has_sensors: false }],
    contexts: {}
  };
  const incarnations = { N: 'inc-n-pilot-1', T: 'inc-t-pilot-1', R: 'inc-r-pilot-1' };

  const cohort = createPilotFileCohort({
    root,
    terrariumId: TID,
    historyRows,
    roots,
    journalRoot,
    registry,
    incarnations,
    continuityEnabled,
    fault
  });

  const fileContext = mintPilotFileContext({
    cohort,
    roots,
    registry,
    journalRoot,
    incarnations
  });

  function cleanup() {
    try { cohort.close(); } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  }

  return { root, roots, journalRoot, registry, incarnations, cohort, fileContext, cleanup };
}

describe('BW-C20:F keeper-continuity bounded vertical slice', () => {
  let fixture;

  afterEach(() => {
    if (fixture) fixture.cleanup();
    fixture = null;
  });

  test('non-continuity-enabled cohort rejects continuity_merge and does not register the method', async () => {
    fixture = buildFixture({ continuityEnabled: false });
    expect(isContinuityEnabledCohort(fixture.cohort)).toBe(false);
    await expect(fixture.cohort.mergeContinuity({
      installationContext: {},
      transactionId: 'tx-cont-off',
      events: [event(1)]
    })).rejects.toThrow(BlockedStateError);
  });

  test('installation context is minted from a genuine cohort/fileContext and reissued on assertion', () => {
    fixture = buildFixture();
    expect(isContinuityEnabledCohort(fixture.cohort)).toBe(true);
    const ctx = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    expect(ctx.kind).toBe('pilot-installation-context');
    const binding = assertInstallationContext(ctx, { cohort: fixture.cohort });
    expect(binding.installationPath).toBe(path.resolve(fixture.roots.N));
    expect(binding.terrariumId).toBe(TID);
  });

  test('wrong terrarium id, missing context, and wrong-kind context refuse before any IO', () => {
    fixture = buildFixture();
    expect(() => createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: 'other-terrarium',
      incarnation: fixture.incarnations.N
    })).toThrow(/terrarium scope mismatch/);

    expect(() => createInstallationContext({
      fileContext: null,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    })).toThrow(/file context required/);

    expect(() => assertInstallationContext({ kind: 'pilot-installation-context' }, { cohort: fixture.cohort }))
      .toThrow(/Valid installation context required/);

    // The authority file must not have been touched by a refused context.
    expect(fs.existsSync(continuityAuthorityPath(fixture.roots))).toBe(false);
  });

  test('copied context bound to another cohort refuses', () => {
    fixture = buildFixture();
    const other = buildFixture();
    try {
      const ctx = createInstallationContext({
        fileContext: fixture.fileContext,
        cohort: fixture.cohort,
        roots: fixture.roots,
        registry: fixture.registry,
        terrariumId: TID,
        incarnation: fixture.incarnations.N
      });
      expect(() => assertInstallationContext(ctx, { cohort: other.cohort })).toThrow(/another cohort/);
    } finally {
      other.cleanup();
    }
  });

  test('a live holder of the ACTUAL native events.json.mutation-lock blocks the merge', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });

    const { continuityLockPath } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
    const lockDir = continuityLockPath(fixture.roots);
    fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 });
    fs.mkdirSync(lockDir, { mode: 0o700 });
    const startTicks = fs.readFileSync(`/proc/${process.pid}/stat`, 'ascii').trim().split(' ')[21];
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: process.pid,
      start_ticks: startTicks,
      token: 'live-owner-token',
      createdAt: new Date().toISOString(),
      leaseUntil: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    }), { mode: 0o600 });

    await expect(fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-locked', events: [event(1)]
    })).rejects.toThrow(/lock|busy|held/i);

    // No authority write occurred while the lock was held.
    expect(fs.existsSync(continuityAuthorityPath(fixture.roots))).toBe(false);
    expect(fixture.cohort.cursor().sequence).toBe('0');
  });

  test('normal unreserved native merge commits a continuity_merge witness and advances the cursor', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });

    expect(fixture.cohort.cursor().sequence).toBe('0');
    const res = await fixture.cohort.mergeContinuity({
      installationContext,
      transactionId: 'tx-cont-1',
      events: [event(1), event(2)]
    });
    expect(res.status).toBe('COMMITTED');
    expect(res.added).toBe(2);
    expect(res.sequence).toBe('1');
    expect(fixture.cohort.cursor().sequence).toBe('1');

    // The real native authority file now holds the merged document.
    const doc = JSON.parse(fs.readFileSync(continuityAuthorityPath(fixture.roots), 'utf8'));
    validateAuthorityDocument(doc);
    expect(doc.events.map(e => e.event_id)).toEqual([event(1).event_id, event(2).event_id]);

    const range = fixture.cohort.readRange({
      after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: fixture.incarnations },
      through: fixture.cohort.cursor()
    });
    expect(range).toHaveLength(1);
    expect(range[0].kind).toBe(CONTINUITY_KIND);
    expect(range[0].root).toBe('N');
    expect(range[0].path).toBe('keeper-continuity/events.json');
    expect(range[0].sourceRange).toBeNull();
  });

  test('exact replay returns the previous result without a second witness advance', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    const first = await fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-replay', events: [event(1)]
    });
    const second = await fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-replay', events: [event(1)]
    });
    expect(second.replayed).toBe(true);
    expect(second.sequence).toBe(first.sequence);
    expect(second.digest).toBe(first.digest);
    expect(fixture.cohort.cursor().sequence).toBe('1');
  });

  test('conflicting reuse of the same transaction id rejects', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    await fixture.cohort.mergeContinuity({ installationContext, transactionId: 'tx-cont-conflict', events: [event(1)] });
    await expect(fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-conflict', events: [event(3)]
    })).rejects.toThrow(/conflicting input/);
  });

  test('native no-op does not advance the witness cursor', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    await fixture.cohort.mergeContinuity({ installationContext, transactionId: 'tx-cont-seed', events: [event(1)] });
    expect(fixture.cohort.cursor().sequence).toBe('1');

    const noop = await fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-noop', events: [event(1)]
    });
    expect(noop.status).toBe('NOOP');
    expect(noop.added).toBe(0);
    expect(fixture.cohort.cursor().sequence).toBe('1');
  });

  test('nonempty reservations block PREPARE and leave source + cursor unchanged', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });

    const resDoc = {
      format: RESERVATIONS_FORMAT,
      version: 1,
      reservations: [event(9)]
    };
    fs.mkdirSync(path.dirname(reservationsPath(fixture.roots)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(reservationsPath(fixture.roots), JSON.stringify(resDoc), { mode: 0o600 });

    await expect(fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-reserved', events: [event(1)]
    })).rejects.toThrow(/reservation/);

    // Reservations are preserved verbatim; authority file and cursor are untouched.
    expect(fs.readFileSync(reservationsPath(fixture.roots), 'utf8')).toBe(JSON.stringify(resDoc));
    expect(fs.existsSync(continuityAuthorityPath(fixture.roots))).toBe(false);
    expect(fixture.cohort.cursor().sequence).toBe('0');
  });

  test('seed inventory includes continuity events.json presence/poststate and excludes reservations', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    await fixture.cohort.mergeContinuity({ installationContext, transactionId: 'tx-cont-seed', events: [event(1)] });

    const reservations = {
      format: RESERVATIONS_FORMAT,
      version: 1,
      reservations: []
    };
    fs.writeFileSync(reservationsPath(fixture.roots), JSON.stringify(reservations), { mode: 0o600 });

    const { validateSeedFiles } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed-files');
    const files = await require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity')
      .captureContinuityInventory({ fileContext: fixture.fileContext, cohort: fixture.cohort });

    const cont = files.find(f => f.root === 'N' && f.path === 'keeper-continuity/events.json');
    expect(cont).toBeDefined();
    expect(cont.category).toBe('continuity');
    expect(cont.presence).toBe(true);
    expect(cont.projection).toBeNull();
    expect(cont.continuity_encoding).toEqual({ indent: null, newline: false });
    expect(files.some(f => f.path === 'keeper-continuity/reservations.json')).toBe(false);
    expect(() => validateSeedFiles(files)).not.toThrow();
  });

  test('strict schema rejects malformed or unsupported incoming events', async () => {    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    await expect(fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-bad', events: [{ event_id: 'nope' }]
    })).rejects.toThrow(/event_id|keys/);
    expect(fs.existsSync(continuityAuthorityPath(fixture.roots))).toBe(false);
  });

  test('malformed on-disk authority (invalid UTF-8) blocks the merge without rewriting it', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    const authPath = continuityAuthorityPath(fixture.roots);
    fs.mkdirSync(path.dirname(authPath), { recursive: true, mode: 0o700 });
    const bad = Buffer.from([0x80, 0xff, 0xfe]);
    fs.writeFileSync(authPath, bad, { mode: 0o600 });

    await expect(fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-badbytes', events: [event(1)]
    })).rejects.toThrow(/valid for encoding|UTF-8|strict JSON/);
    expect(fs.readFileSync(authPath).equals(bad)).toBe(true);
  });

  test('control-wire conversion + core-file-fold reconstruct the continuity authority bytes', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    await fixture.cohort.mergeContinuity({ installationContext, transactionId: 'tx-cont-fold', events: [event(1), event(2)] });

    const range = fixture.cohort.readRange({
      after: { sequence: '0', digest: '0'.repeat(64), rootIncarnations: fixture.incarnations },
      through: fixture.cohort.cursor()
    });
    const pub = range[0];
    expect(pub.kind).toBe(CONTINUITY_KIND);

    const { convertNativeFilePubToLegacy, validateNativeFilePub } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-wire');
    const { foldFiles } = require('../tools/blue-whale/bw-c20-durable-admission/core-file-fold');
    expect(() => validateNativeFilePub(pub, pub.sequence, pub.parentDigest)).not.toThrow();

    const fileState = new Map();
    const payloadMap = new Map();
    const { legacyRow, payloadBuffers } = convertNativeFilePubToLegacy(pub, fileState, 'seal', '1', '0'.repeat(64));
    for (const pb of payloadBuffers) payloadMap.set(pb.path, pb.bytes);

    const folded = foldFiles({
      artifacts: { get: (ns, p) => payloadMap.get(p) },
      publications: [legacyRow]
    });
    const foldedFile = folded.get('N:keeper-continuity/events.json');
    const current = readAuthorityPresence(fixture.roots);
    expect(foldedFile).toBeDefined();
    expect(foldedFile.bytes.equals(current.bytes)).toBe(true);
  });

  test('failure before PREPARE leaves the source untouched, no intent, no cursor advance', async () => {
    let fired = false;
    fixture = buildFixture({
      fault: (point) => { if (point === 'before-native' && !fired) { fired = true; throw new Error('injected-before-native'); } }
    });
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    await expect(fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-fault-before', events: [event(1)]
    })).rejects.toThrow(/injected-before-native/);
    expect(fs.existsSync(continuityAuthorityPath(fixture.roots))).toBe(false);
    expect(fixture.cohort.cursor().sequence).toBe('0');
    const intentsDir = path.join(fixture.journalRoot, 'intents');
    expect(fs.readdirSync(intentsDir).filter(f => f.endsWith('.json'))).toHaveLength(0);
  });

  test('failure after flush before COMMITTED preserves the source + intent and keeps the cursor at 0', async () => {
    let fired = false;
    fixture = buildFixture({
      fault: (point) => { if (point === 'after-flush-before-committed' && !fired) { fired = true; throw new Error('injected-after-flush'); } }
    });
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    await expect(fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-fault-after', events: [event(1)]
    })).rejects.toThrow(/injected-after-flush/);

    // Native authority bytes were written, but no publication was committed and the
    // cursor did not advance; the PREPARE intent is preserved (not auto-healed).
    expect(fs.existsSync(continuityAuthorityPath(fixture.roots))).toBe(true);
    expect(fixture.cohort.cursor().sequence).toBe('0');
    const intentsDir = path.join(fixture.journalRoot, 'intents');
    expect(fs.readdirSync(intentsDir)).toContain('tx-cont-fault-after.json');
  });

  test('a closed cohort refuses continuity_merge before any IO', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    fixture.cohort.close();
    await expect(fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-closed', events: [event(1)]
    })).rejects.toThrow(/closed/);
    expect(fs.existsSync(continuityAuthorityPath(fixture.roots))).toBe(false);
  });

  test('duplicate incoming event ids are rejected before native mutation', async () => {
    fixture = buildFixture();
    const installationContext = createInstallationContext({
      fileContext: fixture.fileContext,
      cohort: fixture.cohort,
      roots: fixture.roots,
      registry: fixture.registry,
      terrariumId: TID,
      incarnation: fixture.incarnations.N
    });
    await expect(fixture.cohort.mergeContinuity({
      installationContext, transactionId: 'tx-cont-dup', events: [event(1), event(1)]
    })).rejects.toThrow(/duplicate/i);
    expect(fs.existsSync(continuityAuthorityPath(fixture.roots))).toBe(false);
    expect(fixture.cohort.cursor().sequence).toBe('0');
  });

  test('default cohort neither advertises nor accepts continuity_merge, and refuses a stray continuity entry', async () => {
    fixture = buildFixture({ continuityEnabled: false });
    expect(fixture.cohort.contextEvidence.supportedPositiveCohorts).not.toContain('continuity_merge');
    expect(fixture.cohort.contextEvidence.blockedFileWorkflows).toContain('continuity');
    await expect(fixture.cohort.mergeContinuity({
      installationContext: {}, transactionId: 'tx-cont-default', events: [event(1)]
    })).rejects.toThrow(BlockedStateError);

    const { captureSeedFiles } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed-files');
    const { getEnrolledPilotCohort } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-cohort');
    // A stray native continuity file in a non-enabled cohort must still refuse capture.
    fs.mkdirSync(path.dirname(continuityAuthorityPath(fixture.roots)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(continuityAuthorityPath(fixture.roots), JSON.stringify({ format: AUTHORITY_FORMAT, version: 1, events: [] }), { mode: 0o600 });
    expect(() => captureSeedFiles(getEnrolledPilotCohort(fixture.cohort)))
      .toThrow(/Unsupported or unsafe source entry/);
  });
});

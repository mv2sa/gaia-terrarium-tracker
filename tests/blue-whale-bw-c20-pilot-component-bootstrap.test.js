'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  openPinnedFixtureAuthority,
  acquireComponentSession,
  releaseComponentSession
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const { openPilotDatabase } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-schema');
const { createPilotLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-ledger');
const { bootstrapColdComponent } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap');
const {
  loadVerifiedComponentBase,
  getVerifiedCutSourceBinding
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const { runPhase1, runPhase2, runPhase3 } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker');
const { BlockedStateError } = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

const workerPath = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-worker.js');

describe('BW-C20 Pilot Component Cold Bootstrap & Process Continuity', () => {
  let tmpDir;

  function runWorkerSubprocess(phase, config) {
    const configFile = path.join(tmpDir, `config-${phase}-${Date.now()}.json`);
    fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
    const result = spawnSync(process.execPath, [workerPath, phase, configFile], {
      cwd: tmpDir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        NODE_PATH: process.env.NODE_PATH || path.resolve(__dirname, '../node_modules'),
        TMPDIR: process.env.TMPDIR || os.tmpdir()
      },
      timeout: 60000
    });
    if (result.status !== 0) {
      throw new Error(`Worker ${phase} failed (exit ${result.status}, signal ${result.signal}):\n${result.stderr}\n${result.stdout}`);
    }
    const lines = result.stdout.trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-bootstrap-test-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('3-process cold bootstrap lifecycle: P1 generate/seal -> P2 cold bootstrap/mutate/compare -> P3 cold bootstrap/idle', async () => {
    const authorityRoot = path.join(tmpDir, 'authority');
    const dbDir = path.join(tmpDir, 'db');
    const filesRoot = path.join(tmpDir, 'files');
    const stagingRoot = path.join(tmpDir, 'staging');
    const controlRoot = path.join(tmpDir, 'control');
    const comparisonRoot = path.join(tmpDir, 'comparison-out');
    const terrariumId = 'forest-1';

    // Phase 1 in separate subprocess: setup, enroll, stage C1, verify C1, commit C1, exit
    const p1Config = {
      authorityRoot,
      dbDir,
      filesRoot,
      stagingRoot,
      terrariumId
    };
    const p1Result = runWorkerSubprocess('p1', p1Config);
    expect(p1Result.trustedPin).toBeDefined();
    expect(p1Result.c1CutSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p1Result.c1HeadSha256).toMatch(/^[0-9a-f]{64}$/);

    // Phase 2 in fresh separate subprocess: cold bootstrap C1, mutate C2, stage C2, verify C2, commit C2, control comparison, exit
    const p2Config = {
      authorityRoot,
      trustedPin: p1Result.trustedPin,
      terrariumId,
      controlRoot,
      stagingRoot,
      comparisonRoot,
      simulated: true,
      denyPaths: [
        path.join(dbDir, 'sensor-authority.db'),
        path.join(filesRoot, 'N'),
        path.join(filesRoot, 'T'),
        path.join(filesRoot, 'R'),
        path.join(filesRoot, 'pilot-journal'),
        authorityRoot,
        path.join(authorityRoot, 'allocations'),
        path.join(authorityRoot, 'retained'),
        stagingRoot
      ]
    };
    const p2Result = runWorkerSubprocess('p2', p2Config);
    expect(p2Result.c2CutSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p2Result.c2HeadSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p2Result.comparisonResult.tablesChecked41).toBe(41);
    expect(p2Result.comparisonResult.typedBytesMatched).toBe(true);
    expect(p2Result.comparisonResult.earlierCutVerifiedAfterLaterCut).toBe(true);

    // Phase 3 in another fresh separate subprocess: cold bootstrap C2, stage C3 idle, verify null fragments, exit
    const p3Config = {
      authorityRoot,
      trustedPin: p1Result.trustedPin,
      terrariumId,
      stagingRoot,
      expectedBaseSha256: p2Result.c2CutSha256
    };
    const p3Result = runWorkerSubprocess('p3', p3Config);
    expect(p3Result.isIdle).toBe(true);
    expect(p3Result.c3CutSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  describe('Adversarial & Negative Cold Bootstrap Refusals', () => {
    let baseConfig;
    let p1Result;

    beforeEach(async () => {
      baseConfig = {
        authorityRoot: path.join(tmpDir, 'authority'),
        dbDir: path.join(tmpDir, 'db'),
        filesRoot: path.join(tmpDir, 'files'),
        stagingRoot: path.join(tmpDir, 'staging'),
        terrariumId: 'forest-1'
      };
      p1Result = await runPhase1(baseConfig);
    });

    test('reopening with wrong or unknown terrariumId fails closed before resolving sources', () => {
      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'unknown-terrarium-99'
        });
      }).toThrow(expect.objectContaining({ code: 'UNAUTHENTICATED_TERRARIUM' }));
    });

    test('reopening with mismatched or forged trustedPin rejects authority', () => {
      const forgedPin = {
        ...p1Result.trustedPin,
        publicKeySha256: '0'.repeat(64)
      };
      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: forgedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({ code: 'PIN_MISMATCH' }));
    });

    test('reopening with replaced or cloned DB fails allocation validation', () => {
      const dbPath = path.join(baseConfig.dbDir, 'sensor-authority.db');
      const dbBytes = fs.readFileSync(dbPath);
      // Unlink original hardlinked DB and write new copy (creates fresh inode with nlink=1)
      fs.unlinkSync(dbPath);
      fs.writeFileSync(dbPath, dbBytes, { mode: 0o600 });

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({ code: 'ALLOCATION_VALIDATION_FAILED' }));
    });

    test('reopening with replaced root incarnation marker fails allocation validation', () => {
      const markerPath = path.join(baseConfig.filesRoot, 'N', '.bw-research-incarnation');
      const markerContent = fs.readFileSync(markerPath);
      fs.unlinkSync(markerPath);
      fs.writeFileSync(markerPath, markerContent, { mode: 0o600 });

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({ code: 'ALLOCATION_VALIDATION_FAILED' }));
    });

    test('reopening when journal has pending intent fails closed with BlockedStateError', () => {
      const journalRoot = path.join(baseConfig.filesRoot, 'pilot-journal');
      const intentPath = path.join(journalRoot, 'intents', 'pending-unresolved-tx.json');
      fs.writeFileSync(intentPath, JSON.stringify({ pending: true }), { mode: 0o600 });

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(BlockedStateError);

      // Verify intent file was not deleted or auto-healed
      expect(fs.existsSync(intentPath)).toBe(true);
    });

    test('reopening when source tip is rolled back or ahead rejects bootstrap', () => {
      const pubsLogPath = path.join(baseConfig.filesRoot, 'pilot-journal', 'publications', 'publications.jsonl');
      // Truncate publication log so tips don't match latest sealed cut
      fs.writeFileSync(pubsLogPath, '', { mode: 0o600 });

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(BlockedStateError);
    });

    test('tampered authority signature on head rejects state authentication', () => {
      const db = require('better-sqlite3')(path.join(baseConfig.authorityRoot, 'authority.db'));
      db.prepare("UPDATE authority_head SET signed_head_json = replace(signed_head_json, 'a', 'b') WHERE id = 1").run();
      db.close();

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({ code: expect.stringMatching(/CORRUPT_AUTHORITY_SIGNATURE|CORRUPT_RETAINED_CLOSURE/) }));
    });

    test('tampered source contract bindings in signed enrollment reject cold bootstrap', () => {
      const db = require('better-sqlite3')(path.join(baseConfig.authorityRoot, 'authority.db'));
      const row = db.prepare('SELECT signed_enrollment_json FROM authority_enrollments WHERE terrarium_id = ?').get('forest-1');
      const parsed = JSON.parse(row.signed_enrollment_json);
      parsed.payload.projectionContractDigest = 'f'.repeat(64);
      db.prepare('UPDATE authority_enrollments SET signed_enrollment_json = ? WHERE terrarium_id = ?').run(
        JSON.stringify(parsed),
        'forest-1'
      );
      db.close();

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({ code: expect.stringMatching(/SOURCE_CONTRACT_MISMATCH|CORRUPT_AUTHORITY_SIGNATURE|CORRUPT_RETAINED_CLOSURE/) }));
    });

    test('concurrent positive session CAS acquisition rejects second conflicting session', () => {
      const b1 = bootstrapColdComponent({
        authorityRoot: baseConfig.authorityRoot,
        trustedPin: p1Result.trustedPin,
        expectedTerrariumId: 'forest-1'
      });

      // While b1 holds active session, attempting second session CAS on same head rejects
      expect(() => {
        acquireComponentSession({
          authority: b1.authority,
          state: b1.state
        });
      }).toThrow(expect.objectContaining({ code: expect.stringMatching(/CONCURRENT_SESSION_ACTIVE|CONCURRENT_SESSION_CONFLICT/) }));

      b1.close();
    });

    test('unauthenticated loadVerifiedComponentBase still rejects without bootstrap token', () => {
      const baseDir = path.join(tmpDir, 'test-base-metadata');
      fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
      const descPath = path.join(baseDir, 'desc.json');
      const descBuf = Buffer.from('{"format":"bw-c20-component-descriptor"}\n', 'utf8');
      fs.writeFileSync(descPath, descBuf, { mode: 0o600 });
      const descSha = require('crypto').createHash('sha256').update(descBuf).digest('hex');

      const receiptBuf = Buffer.from('receipt-data\n', 'utf8');
      const receiptSha = require('crypto').createHash('sha256').update(receiptBuf).digest('hex');
      fs.writeFileSync(path.join(baseDir, 'receipt.json'), receiptBuf, { mode: 0o600 });

      const baseCutRecordNoSha = {
        format: 'bw-c20-component-cut-candidate',
        version: 1,
        algorithm: 'framed-sha256-lineage-candidate-v1',
        ordinal: '0',
        scope_sha256: '1'.repeat(64),
        basis_sha256: '2'.repeat(64),
        seed: { rel_path: 'seed.json', size: 100, sha256: '3'.repeat(64), role: 'seed_descriptor' },
        parent: null,
        authority: { after: { sequence: '0', digest: '0'.repeat(64) }, through: { sequence: '0', digest: '0'.repeat(64) }, fragment: null },
        files: { after: { sequence: '0', digest: '0'.repeat(64) }, through: { sequence: '0', digest: '0'.repeat(64) }, fragment: null },
        new_objects: [{ rel_path: 'desc.json', size: descBuf.length, sha256: descSha, role: 'descriptor' }],
        validation_scope: { commitment_meaning: 'lineage-only', ancestor_payload_scrub: 'not-performed', predecessor_checks: 'legacy-control' }
      };
      const { computeCutSha256 } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-cut');
      const { canonicalJson } = require('../tools/blue-whale/bw-c20-durable-admission/db-projection');
      const baseCutSha = computeCutSha256(baseCutRecordNoSha);
      const baseRecord = {
        ...baseCutRecordNoSha,
        sha256: baseCutSha,
        descriptor: { rel_path: 'desc.json', size: descBuf.length, sha256: descSha, role: 'descriptor' },
        verification_receipt_sha256: receiptSha
      };
      fs.writeFileSync(path.join(baseDir, 'base-cut.json'), canonicalJson(baseRecord), { mode: 0o600 });

      expect(() => {
        loadVerifiedComponentBase({
          metadataRoot: baseDir,
          frozenRunContext: { kind: 'test' }
        });
      }).toThrow(expect.objectContaining({ code: 'UNQUALIFIED_BASE_LOADER' }));
    });

    test('cold admission rejects lagging publication-tip.json even if publication log matches sealed head', () => {
      const tipPath = path.join(baseConfig.filesRoot, 'pilot-journal', 'publications', 'publication-tip.json');
      const laggingTip = {
        format: 'bw-c20-pilot-file-tip',
        version: 1,
        sequence: '0',
        digest: '0'.repeat(64)
      };
      fs.writeFileSync(tipPath, JSON.stringify(laggingTip) + '\n', { mode: 0o600 });

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({
        code: 'BLOCKED_STATE',
        message: expect.stringMatching(/Lagging publication tip rejected/)
      }));

      // Verify tip was NOT auto-healed or overwritten
      const currentTip = JSON.parse(fs.readFileSync(tipPath, 'utf8'));
      expect(currentTip.sequence).toBe('0');
    });

    test('cold admission rejects lagging per-file checkpoint even if publication log and tip match sealed head', () => {
      const stateDir = path.join(baseConfig.filesRoot, 'pilot-journal', 'state');
      const stateFiles = fs.readdirSync(stateDir).filter(f => f.endsWith('.json'));
      expect(stateFiles.length).toBeGreaterThan(0);
      const targetStateFile = path.join(stateDir, stateFiles[0]);
      const originalState = JSON.parse(fs.readFileSync(targetStateFile, 'utf8'));

      // Tamper to make checkpoint lag behind history
      const laggingState = {
        ...originalState,
        publicationSequence: '0',
        publicationDigest: '0'.repeat(64)
      };
      fs.writeFileSync(targetStateFile, JSON.stringify(laggingState) + '\n', { mode: 0o600 });

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({
        code: 'BLOCKED_STATE',
        message: expect.stringMatching(/Lagging private file checkpoint/)
      }));

      // Verify checkpoint was NOT auto-healed or overwritten
      const currentState = JSON.parse(fs.readFileSync(targetStateFile, 'utf8'));
      expect(currentState.publicationSequence).toBe('0');
    });

    test('cold admission rejects missing per-file checkpoint for published file', () => {
      const stateDir = path.join(baseConfig.filesRoot, 'pilot-journal', 'state');
      const stateFiles = fs.readdirSync(stateDir).filter(f => f.endsWith('.json'));
      expect(stateFiles.length).toBeGreaterThan(0);
      const targetStateFile = path.join(stateDir, stateFiles[0]);
      fs.unlinkSync(targetStateFile);

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({
        code: 'BLOCKED_STATE',
        message: expect.stringMatching(/Missing private file checkpoint/)
      }));

      expect(fs.existsSync(targetStateFile)).toBe(false);
    });

    test('getVerifiedCutSourceBinding exposes guarded read-only source binding for verified cuts and rejects forged cuts', () => {
      const b1 = bootstrapColdComponent({
        authorityRoot: baseConfig.authorityRoot,
        trustedPin: p1Result.trustedPin,
        expectedTerrariumId: 'forest-1'
      });

      const binding = getVerifiedCutSourceBinding(b1.base);
      expect(binding).toBeDefined();
      expect(binding.terrariumId).toBe('forest-1');
      expect(binding.tid).toBe('forest-1');
      expect(binding.dbPath).toBe(path.resolve(baseConfig.dbDir, 'sensor-authority.db'));
      expect(binding.journalRoot).toBe(path.resolve(baseConfig.filesRoot, 'pilot-journal'));
      expect(binding.roots.N).toBe(path.resolve(baseConfig.filesRoot, 'N'));
      expect(binding.roots.T).toBe(path.resolve(baseConfig.filesRoot, 'T'));
      expect(binding.roots.R).toBe(path.resolve(baseConfig.filesRoot, 'R'));
      expect(binding.dbLedger).toBe(b1.source.dbLedger);
      expect(binding.fileCohort).toBe(b1.source.fileCohort);
      expect(Object.isFrozen(binding)).toBe(true);

      // Unverified or forged cut returns null
      expect(getVerifiedCutSourceBinding(null)).toBeNull();
      expect(getVerifiedCutSourceBinding({})).toBeNull();
      expect(getVerifiedCutSourceBinding({ ...b1.base })).toBeNull();

      b1.close();
    });

    test('exploit regression: fake token or genuine authority/session without full pipeline cannot access validated admission', () => {
      const { getValidatedBootstrapAdmission } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap');
      const { importTrustedSeedFromBootstrap } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed');
      const { importVerifiedCutsFromBootstrap } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');

      // 1. Bad / forged token object
      const fakeToken = { id: 'bstrap_forged_fake_token', authorityId: 'fake', sessionId: 'fake' };
      expect(() => getValidatedBootstrapAdmission(fakeToken)).toThrow(
        expect.objectContaining({ code: 'UNAUTHORIZED_BOOTSTRAP_ADMISSION' })
      );
      expect(() => importTrustedSeedFromBootstrap(fakeToken)).toThrow(
        expect.objectContaining({ code: 'UNAUTHORIZED_BOOTSTRAP_ADMISSION' })
      );
      expect(() => importVerifiedCutsFromBootstrap(fakeToken)).toThrow(
        expect.objectContaining({ code: 'UNAUTHORIZED_BOOTSTRAP_ADMISSION' })
      );

      // 2. Genuine authority and session without running full bootstrap pipeline cannot mint token
      const auth = openPinnedFixtureAuthority({
        authorityRoot: baseConfig.authorityRoot,
        trustedPin: p1Result.trustedPin
      });
      const state = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority').readAuthenticatedComponentState({
        authority: auth,
        expectedTerrariumId: 'forest-1'
      });
      const session = acquireComponentSession({ authority: auth, state });
      const rawGenuineObject = { authority: auth, session, state };

      expect(() => getValidatedBootstrapAdmission(rawGenuineObject)).toThrow(
        expect.objectContaining({ code: 'UNAUTHORIZED_BOOTSTRAP_ADMISSION' })
      );
      expect(() => importTrustedSeedFromBootstrap(rawGenuineObject)).toThrow(
        expect.objectContaining({ code: 'UNAUTHORIZED_BOOTSTRAP_ADMISSION' })
      );

      releaseComponentSession({ authority: auth, session });
      auth.close();
    });

    test('competing canonical writer ahead of sealed cut is rejected during cold bootstrap', () => {
      const db = openPilotDatabase({ dbPath: path.join(baseConfig.dbDir, 'sensor-authority.db') });
      const storedEpoch = db.prepare("SELECT value FROM _bw_meta WHERE key = 'epoch'").get().value;
      const ledger = createPilotLedger({ db, epoch: storedEpoch, writers: ['sensor-authority'] });
      ledger.transact({
        transactionId: 'tx-competing-ahead-1',
        writerId: 'sensor-authority',
        requestDigest: '1'.repeat(64)
      }, txDb => {
        const sample = txDb.prepare('SELECT producer_id, generation_id, config_revision_id, calibration_revision_id FROM sensor_events LIMIT 1').get();
        txDb.prepare('INSERT INTO sensor_events (rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          999999999999n, sample.producer_id, sample.generation_id, 9999, '0'.repeat(64), 'reading', 'forest-1', 'temp', sample.config_revision_id, sample.calibration_revision_id, '2026-10-01T15:00:00.000Z', '2026-10-01T15:00:00.000Z', 'UTC', '2026-10-01T15:00:00.000Z', 20.0, 'C', 20.0, 'C'
        );
      });
      db.close();

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({ code: 'BLOCKED_STATE', message: expect.stringMatching(/source tip is ahead/) }));
    });

    test('unsealed row appended to raw observation file without publication rejects bootstrap', () => {
      const obsPath = path.join(baseConfig.filesRoot, 'N', 'forest-1', 'observations', '2026-10-01-observations.jsonl');
      const unsealedRow = '{"timestamp":"2026-10-01T16:00:00.000Z","resident_sighted":true,"unsealed":true}\n';
      fs.appendFileSync(obsPath, unsealedRow);

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({
        code: 'BLOCKED_STATE',
        message: expect.stringMatching(/Raw observation file size .* does not match private checkpoint/)
      }));
    });

    test('tampered lastEofFragmentHash with identical cursor and size rejects bootstrap', () => {
      const stateDir = path.join(baseConfig.filesRoot, 'pilot-journal', 'state');
      const stateFiles = fs.readdirSync(stateDir).filter(f => f.endsWith('.json'));
      const stateFile = path.join(stateDir, stateFiles[0]);
      const stateData = JSON.parse(fs.readFileSync(stateFile, 'utf8'));

      stateData.lastEofFragmentHash = 'f'.repeat(64);
      fs.writeFileSync(stateFile, JSON.stringify(stateData, null, 2) + '\n', { mode: 0o600 });

      expect(() => {
        bootstrapColdComponent({
          authorityRoot: baseConfig.authorityRoot,
          trustedPin: p1Result.trustedPin,
          expectedTerrariumId: 'forest-1'
        });
      }).toThrow(expect.objectContaining({
        code: 'BLOCKED_STATE',
        message: expect.stringMatching(/EOF fragment hash mismatch/)
      }));
    });

    test('first-slice adversarial next-day new file creation in authenticated session fails with cursor unchanged', async () => {
      const b1 = bootstrapColdComponent({
        authorityRoot: baseConfig.authorityRoot,
        trustedPin: p1Result.trustedPin,
        expectedTerrariumId: 'forest-1'
      });

      const cursorBefore = b1.source.fileCohort.cursor();
      const nextDayFile = path.join(baseConfig.filesRoot, 'N', 'forest-1', 'observations', '2026-10-02-observations.jsonl');
      expect(fs.existsSync(nextDayFile)).toBe(false);

      await expect(b1.source.fileCohort.appendObservation({
        transactionId: 'tx-adv-next-day',
        terrariumId: 'forest-1',
        record: {
          timestamp: '2026-10-02T10:00:00.000Z',
          resident_sighted: true
        }
      })).rejects.toThrow(expect.objectContaining({
        code: 'BLOCKED_STATE',
        message: expect.stringMatching(/unallocated new observation file is unsupported in first slice/)
      }));

      expect(fs.existsSync(nextDayFile)).toBe(false);
      expect(b1.source.fileCohort.cursor()).toEqual(cursorBefore);

      b1.close();
    });
  });
});

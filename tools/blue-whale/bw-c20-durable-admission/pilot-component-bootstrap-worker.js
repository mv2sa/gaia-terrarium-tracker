'use strict';

const fs = require('fs');
const path = require('path');
const {
  provisionFixtureAuthority,
  enrollComponentSources,
  commitComponentHandoff
} = require('./pilot-component-authority');
const { createPilotDbFixture } = require('./pilot-db-fixtures');
const { createPilotFileFixture } = require('./pilot-file-fixtures');
const { mintPilotDbContext, mintPilotFileContext } = require('./pilot-context');
const { captureTrustedSeed } = require('./pilot-component-seed');
const { stageComponentDelta } = require('./pilot-component-stage');
const { verifyComponentDelta } = require('./pilot-component-verify');
const { bridgeCutDeltaToControl, bridgeSeedToControl } = require('./pilot-comparison-bridge');
const { freezePilotControlSourceOracle } = require('./pilot-control-oracle');
const { runPilotControlComparison } = require('./pilot-control-runner');
const { bootstrapColdComponent } = require('./pilot-component-bootstrap');
const { admitAuthorityAllocationScope } = require('./pilot-file-security');
const {
  createCostProfileService,
  prepareDeterministicPublicWorkload,
  executePreparedDeterministicPublicWorkload
} = require('./pilot-cost-fixtures');

async function runPhase1(config) {
  if (config.authOutbox) {
    const auth = require('./pilot-auth-orchestration');
    return auth.runAuthPhase1(config);
  }
  const authorityRoot = path.resolve(config.authorityRoot);
  const { authority, trustedPin } = provisionFixtureAuthority({ authorityRoot });

  const dbFixture = createPilotDbFixture({
    scratchRoot: config.dbDir,
    scale: 8,
    terrariumId: config.terrariumId
  });

  const fileFixture = createPilotFileFixture({
    root: config.filesRoot,
    terrariumId: config.terrariumId,
    historyRows: 5,
    continuityEnabled: Boolean(config.continuity),
    birthEnabled: Boolean(config.birth),
    reservedPublication: Boolean(config.reservedPublication),
    recoveryEnabled: Boolean(config.recoveryEnabled || config.recovery),
    careEnabled: Boolean(config.care)
  });

  if (config.care) {
    await require('./pilot-component-bootstrap-care').generateInitialCareLedger({
      roots: fileFixture.roots,
      terrariumId: config.terrariumId,
      residentId: fileFixture.residentActive,
      events: [{
        operation_id: '00000000-0000-4000-8000-00000000c001',
        context_epoch: fileFixture.registry.contexts[config.terrariumId],
        source_value: '512',
        source_unit: 'g',
        measured_date: '2026-10-01',
        note: 'Native C1 initial care weight'
      }]
    });
  }

  const dbContext = mintPilotDbContext({
    ledger: dbFixture.ledger,
    dbPath: dbFixture.dbPath,
    epoch: dbFixture.epoch,
    registry: dbFixture.registry
  });

  const fileContext = mintPilotFileContext({
    cohort: fileFixture.cohort,
    roots: fileFixture.roots,
    registry: fileFixture.registry,
    journalRoot: fileFixture.journalRoot,
    incarnations: fileFixture.incarnations
  });

  const stagingRoot = path.resolve(config.stagingRoot);
  fs.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  const seedStaging = path.join(stagingRoot, 'seed-c1');

  const captureSeed = config.birth
    ? require('./pilot-component-bootstrap-birth').captureBirthSeed
    : (config.continuity ? require('./pilot-component-bootstrap-continuity').captureContinuitySeed : captureTrustedSeed);
  const source = { dbLedger: dbFixture.ledger, fileCohort: fileFixture.cohort };
  const captureArgs = {
    db: dbFixture.db,
    dbContext,
    fileContext,
    source,
    stagingRoot: seedStaging
  };
  const { seedRef } = config.care
    ? await fileFixture.cohort.captureCareSeed(captureArgs)
    : await captureSeed(captureArgs);

  const enrollSources = config.birth
    ? require('./pilot-component-bootstrap-birth').enrollBirthSources
    : (config.continuity ? require('./pilot-component-bootstrap-continuity').enrollContinuitySources : enrollComponentSources);
  const enrollmentArgs = {
    authority,
    dbContext,
    fileContext,
    seedRef,
    source
  };
  const enrollment = config.care
    ? await fileFixture.cohort.enrollCareSources(enrollmentArgs)
    : await enrollSources(enrollmentArgs);

  const allocScope = admitAuthorityAllocationScope({ authority, enrollmentOrState: enrollment });
  try {
    if (config.continuity) {
      const { createInstallationContext } = require('./pilot-file-continuity');
      const installationContext = createInstallationContext({
        fileContext,
        cohort: fileFixture.cohort,
        roots: fileFixture.roots,
        registry: fileFixture.registry,
        terrariumId: config.terrariumId,
        incarnation: fileFixture.incarnations.N
      });
      if (config.reservedPublication) {
        const ticket1 = await fileFixture.cohort.reserveContinuity({
          installationContext,
          transactionId: 'tx-cont-c1-1',
          event: {
            event_id: '00000000-0000-4000-8000-000000000101',
            timestamp: '2026-10-01T09:00:00.000Z',
            transition: 'owner_promoted',
            actor_label: 'system_bootstrap',
            subject_label: 'keeper_c1'
          }
        });
        await fileFixture.cohort.publishReservedContinuity({
          installationContext,
          ticket: ticket1
        });
      } else {
        await fileFixture.cohort.mergeContinuity({
          installationContext,
          transactionId: 'tx-cont-c1-1',
          events: [
            { event_id: '00000000-0000-4000-8000-000000000101', timestamp: '2026-10-01T09:00:00.000Z', transition: 'owner_promoted', actor_label: 'system_bootstrap', subject_label: 'keeper_c1' },
            { event_id: '00000000-0000-4000-8000-000000000102', timestamp: '2026-10-01T09:01:00.000Z', transition: 'owner_promoted', actor_label: 'system_bootstrap', subject_label: 'keeper_c1b' }
          ]
        });
      }
    }

    const profileReader1 = createCostProfileService({ roots: fileFixture.roots, terrariumId: config.terrariumId });
    const prepared1 = await prepareDeterministicPublicWorkload({
      db: dbFixture.db,
      profileReader: profileReader1,
      roots: fileFixture.roots,
      terrariumId: config.terrariumId,
      deltaStep: 1,
      clockBase: 1790856000000
    });
    await executePreparedDeterministicPublicWorkload({
      db: dbFixture.db,
      variant: 'coupled',
      ledger: dbFixture.ledger,
      cohort: fileFixture.cohort,
      roots: fileFixture.roots,
      prepared: prepared1
    });

    if (config.care) {
      const c1 = await fileFixture.cohort.appendCare({
        workflow: 'weight_record', terrariumId: config.terrariumId, residentId: fileFixture.residentActive,
        recordId: null,
        body: {
          operation_id: '00000000-0000-4000-8000-00000000c000',
          context_epoch: fileFixture.registry.contexts[config.terrariumId],
          source_value: '510', source_unit: 'g', measured_date: '2026-10-02'
        }
      });
      if (c1.status !== 'NATIVE_COMMITTED') throw new Error('Care C1 native weight record did not settle');
    }

    const stagingCut1 = path.join(stagingRoot, 'cut-1');
    const stageDelta = config.birth
      ? require('./pilot-component-bootstrap-birth').stageBirthDelta
      : (config.continuity ? require('./pilot-component-bootstrap-continuity').stageContinuityDelta : stageComponentDelta);
    const stageArgs = {
      dbContext,
      fileContext,
      source,
      parentVerifiedCut: null,
      ownedStagingRoot: stagingCut1,
      verifiedSeed: seedRef
    };
    const candidate1 = config.care
      ? await fileFixture.cohort.stageCareDelta(stageArgs)
      : await stageDelta(stageArgs);

    const verifiedCut1 = verifyComponentDelta({
      candidate: candidate1,
      parentVerifiedCut: null,
      stagingRoot: stagingCut1
    });

    const commitHandoff = config.birth
      ? require('./pilot-component-bootstrap-birth').commitBirthHandoff
      : (config.continuity ? require('./pilot-component-bootstrap-continuity').commitContinuityHandoff : commitComponentHandoff);
    const handoffArgs = {
      authority,
      enrollment,
      verifiedCut: verifiedCut1,
      source,
      stagingRoot: stagingCut1,
      expectedHead: null
    };
    const head1 = config.care
      ? await fileFixture.cohort.commitCareHandoff(handoffArgs)
      : await commitHandoff(handoffArgs);

    dbFixture.close();
    fileFixture.cohort.close();
    authority.close();

    return {
      trustedPin,
      c1CutSha256: verifiedCut1.sha256,
      c1HeadSha256: head1.headSha256,
      seedSha256: seedRef.sha256
    };
  } finally {
    allocScope.release();
  }
}

async function compareCuts(config, c1Control, c2Control) {
  const comparisonOutput = path.join(config.comparisonRoot, 'comparison');
  const comparisonResult = await runPilotControlComparison({
    cuts: [c1Control.controlView, c2Control.controlView],
    outputRoot: comparisonOutput,
    simulated: Boolean(config.simulated),
    toolsDir: config.toolsDir || undefined,
    denyPaths: config.denyPaths || []
  });
  return {
    tablesChecked41: comparisonResult.tablesChecked41,
    typedBytesMatched: comparisonResult.typedBytesMatched,
    legacyClassARootsMatched: comparisonResult.legacyClassARootsMatched,
    earlierCutVerifiedAfterLaterCut: comparisonResult.earlierCutVerifiedAfterLaterCut,
    engine: comparisonResult.engine
  };
}

async function runPhase2Auth(config) {
  const { bootstrapContinuityComponent, bridgeContinuityCut } = require('./pilot-component-bootstrap-continuity');
  const auth = require('./pilot-auth-orchestration');

  const c1Bootstrap = await bootstrapContinuityComponent({
    authorityRoot: config.authorityRoot, expectedTerrariumId: config.terrariumId, trustedPin: config.trustedPin
  });
  if (config.expectedBaseSha256 && c1Bootstrap.base.sha256 !== config.expectedBaseSha256) {
    c1Bootstrap.close();
    throw new Error('Fresh process base differs from the expected preceding cut');
  }
  const { seedTables: c1SeedTables, seedFiles: c1SeedFiles } = bridgeSeedToControl({
    seedData: c1Bootstrap.seedData, seedRef: c1Bootstrap.seedRef
  });
  const c1Control = await bridgeContinuityCut({
    verifiedCut: c1Bootstrap.base, source: c1Bootstrap.source, seedTables: c1SeedTables, seedFiles: c1SeedFiles,
    controlRoot: path.join(path.resolve(config.controlRoot), 'cut-1'), parentControlView: null
  });
  c1Control.controlView.cutOrdinal = 1;
  // Release the C1 installation/journal locks before the crash child needs them.
  c1Bootstrap.close();

  const { c2: c2Bootstrap, sealResult } = await auth.runAuthPhase2(config);
  const c2Control = await bridgeContinuityCut({
    verifiedCut: c2Bootstrap.base, source: c2Bootstrap.source, seedTables: null, seedFiles: [],
    controlRoot: path.join(path.resolve(config.controlRoot), 'cut-2'), parentControlView: c1Control.controlView
  });
  c2Control.controlView.cutOrdinal = 2;

  const comparisonResult = await compareCuts(config, c1Control, c2Control);

  c2Bootstrap.close();

  return {
    c2CutSha256: c2Bootstrap.base.sha256,
    c2HeadSha256: sealResult.head.headSha256,
    comparisonResult
  };
}

async function runPhase2(config) {
  if (config.authOutbox) return runPhase2Auth(config);
  const bootstrap = config.care
    ? await require('./pilot-component-authority').bootstrapCareComponent({
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
    })
    : (config.birth
    ? await require('./pilot-component-bootstrap-birth').bootstrapBirthComponent({
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId,
      continuity: config.continuity
    })
    : (config.continuity
      ? await require('./pilot-component-bootstrap-continuity').bootstrapContinuityComponent({
        authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
      })
      : bootstrapColdComponent({
        authorityRoot: config.authorityRoot,
        trustedPin: config.trustedPin,
        expectedTerrariumId: config.terrariumId
      })));
  if (config.expectedBaseSha256 && bootstrap.base.sha256 !== config.expectedBaseSha256) {
    bootstrap.close();
    throw new Error('Fresh process base differs from the expected preceding cut');
  }
  if (config.reservedPublication) {
    const before = bootstrap.source.fileCohort.cursor();
    const ticket = await bootstrap.source.fileCohort.reserveContinuity({
      installationContext: bootstrap.installationContext, transactionId: 'tx-cont-c1-1',
      event: { event_id: '00000000-0000-4000-8000-000000000101', timestamp: '2026-10-01T09:00:00.000Z',
        transition: 'owner_promoted', actor_label: 'system_bootstrap', subject_label: 'keeper_c1' }
    });
    const replay = await bootstrap.source.fileCohort.publishReservedContinuity({ installationContext: bootstrap.installationContext, ticket });
    if (!replay.replayed || JSON.stringify(bootstrap.source.fileCohort.cursor()) !== JSON.stringify(before)) {
      throw new Error('Fresh-process reserved replay changed the source cursor');
    }
  }

  const controlRoot = path.resolve(config.controlRoot);
  fs.mkdirSync(controlRoot, { recursive: true, mode: 0o700 });

  const bridgeCut = config.birth
    ? require('./pilot-component-bootstrap-birth').bridgeBirthCut
    : (config.continuity ? require('./pilot-component-bootstrap-continuity').bridgeContinuityCut : bridgeCutDeltaToControl);
  const c1SeedContent = config.care ? null : bridgeSeedToControl({
    seedData: bootstrap.seedData,
    seedRef: bootstrap.seedRef
  });
  const c1BridgeArgs = {
    verifiedCut: bootstrap.base,
    source: bootstrap.source,
    dbContext: bootstrap.dbContext,
    fileContext: bootstrap.fileContext,
    seedData: bootstrap.seedData,
    seedRef: bootstrap.seedRef,
    ...(c1SeedContent || {}),
    controlRoot: path.join(controlRoot, 'cut-1'),
    parentControlView: null
  };
  const c1Control = config.care
    ? await bootstrap.source.fileCohort.bridgeCareCut(c1BridgeArgs)
    : await bridgeCut(c1BridgeArgs);

  const c1Oracle = (config.continuity || config.care) ? c1Control.controlView.oracleSnapshot : freezePilotControlSourceOracle({
    db: bootstrap.source.dbLedger.db,
    dbPath: bootstrap.state.dbPath,
    roots: bootstrap.state.roots,
    registry: bootstrap.dbContext.registry,
    journalRoot: bootstrap.state.journalRoot,
    seal: c1Control.controlView.seal,
    materialize: false
  });
  c1Control.controlView.oracleSnapshot = c1Oracle;
  c1Control.controlView.cutOrdinal = 1;
  if (config.continuity) {
    if (config.recoveryEnabled || config.recovery) {
      bootstrap.close();

      const cp = require('child_process');
      const crashInputFile = path.join(path.resolve(config.authorityRoot), '..', 'p2-crash-input.json');
      fs.writeFileSync(crashInputFile, JSON.stringify(config), { mode: 0o600 });

      const crashChild = cp.spawnSync(process.execPath, [
        __filename,
        'p2-crash',
        crashInputFile
      ], {
        cwd: path.resolve(config.authorityRoot, '..'),
        encoding: 'utf8',
        timeout: 120000,
        env: {
          PATH: process.env.PATH,
          NODE_PATH: process.env.NODE_PATH,
          TMPDIR: process.env.TMPDIR,
          BW_C20_TEST_ENGINE_DIR: config.toolsDir || process.env.BW_C20_TEST_ENGINE_DIR || ''
        }
      });

      if (crashChild.status !== 42) {
        throw new Error(`Child process failed to exit at fault point: exit code ${crashChild.status}. Stderr: ${crashChild.stderr}`);
      }

      const txId = config.recoveryTxId || 'tx-cont-c2-1';
      const authMod = require('./pilot-component-authority');
      const recovery = authMod.openReservedContinuityRecovery({
        authorityRoot: config.authorityRoot,
        trustedPin: config.trustedPin,
        expectedTerrariumId: config.terrariumId,
        transactionId: txId,
        expectedHeadSha256: config.c1HeadSha256 || config.expectedHeadSha256 || config.expectedBaseSha256
      });

      const preview = recovery.preview();
      if (!preview.actionable || preview.phase !== 'PUBLISH_PREPARED') {
        recovery.close();
        throw new Error(`Unexpected recovery preview state: phase ${preview.phase}, actionable ${preview.actionable}`);
      }

      const resumeResult = await recovery.resume({ apply: true });
      if (resumeResult.status !== 'COMPLETE') {
        recovery.close();
        throw new Error('Recovery resume failed to reach COMPLETE');
      }

      const stagingRoot = path.resolve(config.stagingRoot);
      const stagingCut2 = path.join(stagingRoot, 'cut-2');
      const sealResult = await recovery.seal({ ownedStagingRoot: stagingCut2, apply: true });
      recovery.close();

      const bootstrapC2 = await require('./pilot-component-bootstrap-continuity').bootstrapContinuityComponent({
        authorityRoot: config.authorityRoot,
        trustedPin: config.trustedPin,
        expectedTerrariumId: config.terrariumId
      });

      const c2Control = await bridgeCut({
        verifiedCut: bootstrapC2.base,
        candidate: null,
        source: bootstrapC2.source,
        seedTables: null,
        seedFiles: [],
        controlRoot: path.join(controlRoot, 'cut-2'),
        parentControlView: c1Control.controlView
      });

      const c2Oracle = c2Control.controlView.oracleSnapshot;
      c2Control.controlView.cutOrdinal = 2;

      const comparisonOutput = path.join(config.comparisonRoot, 'comparison');
      const comparisonResult = await runPilotControlComparison({
        cuts: [c1Control.controlView, c2Control.controlView],
        outputRoot: comparisonOutput,
        simulated: Boolean(config.simulated),
        toolsDir: config.toolsDir || undefined,
        denyPaths: config.denyPaths || []
      });

      bootstrapC2.close();

      return {
        c2CutSha256: bootstrapC2.base.sha256,
        c2HeadSha256: sealResult.head.headSha256,
        comparisonResult: {
          tablesChecked41: comparisonResult.tablesChecked41,
          typedBytesMatched: comparisonResult.typedBytesMatched,
          legacyClassARootsMatched: comparisonResult.legacyClassARootsMatched,
          earlierCutVerifiedAfterLaterCut: comparisonResult.earlierCutVerifiedAfterLaterCut,
          engine: comparisonResult.engine
        }
      };
    } else if (config.reservedPublication) {
      const ticket2 = await bootstrap.source.fileCohort.reserveContinuity({
        installationContext: bootstrap.installationContext,
        transactionId: 'tx-cont-c2-1',
        event: {
          event_id: '00000000-0000-4000-8000-000000000103',
          timestamp: '2026-10-01T09:02:00.000Z',
          transition: 'owner_demoted',
          actor_label: 'system_bootstrap',
          subject_label: 'keeper_c2'
        }
      });
      await bootstrap.source.fileCohort.publishReservedContinuity({
        installationContext: bootstrap.installationContext,
        ticket: ticket2
      });
    } else {
      await bootstrap.source.fileCohort.mergeContinuity({ installationContext: bootstrap.installationContext,
        transactionId: 'tx-cont-c2-1', events: [{ event_id: '00000000-0000-4000-8000-000000000103',
          timestamp: '2026-10-01T09:02:00.000Z', transition: 'owner_demoted', actor_label: 'system_bootstrap', subject_label: 'keeper_c2' }] });
    }
  }

  if (config.birth) {
    await bootstrap.source.fileCohort.appendObservation({
      transactionId: 'tx-obs-oct2-birth-1',
      terrariumId: config.terrariumId,
      record: {
        timestamp: '2026-10-02T10:00:00.000Z',
        resident_sighted: true,
        resident_notes: 'Native Oct 2 birth observation'
      }
    });
    await bootstrap.source.fileCohort.appendObservation({
      transactionId: 'tx-obs-oct2-append-2',
      terrariumId: config.terrariumId,
      record: {
        timestamp: '2026-10-02T10:01:00.000Z',
        resident_sighted: true,
        resident_notes: 'Native Oct 2 second append'
      }
    });
  }

  if (config.care) {
    const cohort = bootstrap.source.fileCohort;
    const contextEpoch = cohort.contextEvidence.contextEpoch;
    const residentId = `resident-${config.terrariumId}-active`;
    const correctionId = '00000000-0000-4000-8000-00000000c002';
    const correctionBody = {
      operation_id: correctionId, context_epoch: contextEpoch,
      source_value: '515', source_unit: 'g', measured_date: '2026-10-02'
    };
    const correction = await cohort.appendCare({
      workflow: 'weight_record', terrariumId: config.terrariumId, residentId,
      recordId: '00000000-0000-4000-8000-00000000c000', body: correctionBody
    });
    if (correction.status !== 'NATIVE_COMMITTED') throw new Error('Care C2 correction did not settle');
    const replay = await cohort.appendCare({
      workflow: 'weight_record', terrariumId: config.terrariumId, residentId,
      recordId: '00000000-0000-4000-8000-00000000c000', body: correctionBody
    });
    if (!replay.replayed) throw new Error('Care C2 replay was not replayed');
  }

  const profileReader2 = createCostProfileService({ roots: bootstrap.state.roots, terrariumId: config.terrariumId });
  const prepared2 = await prepareDeterministicPublicWorkload({
    db: bootstrap.source.dbLedger.db,
    profileReader: profileReader2,
    roots: bootstrap.state.roots,
    terrariumId: config.terrariumId,
    deltaStep: 2,
    clockBase: 1790856000000
  });
  await executePreparedDeterministicPublicWorkload({
    db: bootstrap.source.dbLedger.db,
    variant: 'coupled',
    ledger: bootstrap.source.dbLedger,
    cohort: bootstrap.source.fileCohort,
    roots: bootstrap.state.roots,
    prepared: prepared2
  });

  const residentArchived = `resident-${config.terrariumId}-archived`;
  const profPath = path.join(bootstrap.state.roots.R, config.terrariumId, `${residentArchived}.json`);
  if (fs.existsSync(profPath)) {
    const currentDoc = JSON.parse(fs.readFileSync(profPath, 'utf8'));
    await bootstrap.source.fileCohort.deleteProfile({
      transactionId: 'tx-workload-del-2',
      terrariumId: config.terrariumId,
      residentId: residentArchived,
      contextEpoch: bootstrap.source.fileCohort.contextEvidence.contextEpoch,
      expectedRevision: currentDoc.revision
    });
  }

  const stagingRoot = path.resolve(config.stagingRoot);
  const stagingCut2 = path.join(stagingRoot, 'cut-2');
  const stageDelta = config.birth
    ? require('./pilot-component-bootstrap-birth').stageBirthDelta
    : (config.continuity ? require('./pilot-component-bootstrap-continuity').stageContinuityDelta : stageComponentDelta);
  const stageArgs2 = {
    dbContext: bootstrap.dbContext,
    fileContext: bootstrap.fileContext,
    source: bootstrap.source,
    parentVerifiedCut: bootstrap.base,
    ownedStagingRoot: stagingCut2,
    session: bootstrap.session,
    authority: bootstrap.authority
  };
  const candidate2 = config.care
    ? await bootstrap.source.fileCohort.stageCareDelta(stageArgs2)
    : await stageDelta(stageArgs2);

  const verifiedCut2 = verifyComponentDelta({
    candidate: candidate2,
    parentVerifiedCut: bootstrap.base,
    stagingRoot: stagingCut2
  });

  // Phase 2B pre-seal crash point: a genuine care publication/current/checkpoint
  // and a genuinely staged+verified C2 exist, but no handoff/head has been sealed.
  if (config.care && config.careFaultPoint === 'pre_seal') {
    require('./pilot-care-worker').crashAtCarePoint('pre_seal', {
      cutSha256: verifiedCut2.sha256, ordinal: verifiedCut2.ordinal
    });
  }

  // Bind the exact C2 source expectation while the current cold session still
  // matches the predecessor head. A successful following handoff seals this same
  // cut; if it loses CAS, the staged control artifact is not treated as a commit.
  const c2BridgeArgs = {
    verifiedCut: verifiedCut2,
    candidate: candidate2,
    source: bootstrap.source,
    dbContext: bootstrap.dbContext,
    fileContext: bootstrap.fileContext,
    seedTables: null,
    seedFiles: [],
    controlRoot: path.join(controlRoot, 'cut-2'),
    parentControlView: c1Control.controlView
  };
  const c2Control = config.care
    ? await bootstrap.source.fileCohort.bridgeCareCut(c2BridgeArgs)
    : await bridgeCut(c2BridgeArgs);

  const c2Oracle = (config.continuity || config.care) ? c2Control.controlView.oracleSnapshot : freezePilotControlSourceOracle({
    db: bootstrap.source.dbLedger.db,
    dbPath: bootstrap.state.dbPath,
    roots: bootstrap.state.roots,
    registry: bootstrap.dbContext.registry,
    journalRoot: bootstrap.state.journalRoot,
    seal: c2Control.controlView.seal,
    materialize: false
  });
  c2Control.controlView.oracleSnapshot = c2Oracle;
  c2Control.controlView.cutOrdinal = 2;

  const commitHandoff = config.birth
    ? require('./pilot-component-bootstrap-birth').commitBirthHandoff
    : (config.continuity ? require('./pilot-component-bootstrap-continuity').commitContinuityHandoff : commitComponentHandoff);
  const handoff2 = {
    authority: bootstrap.authority,
    enrollment: bootstrap.enrollment,
    verifiedCut: verifiedCut2,
    source: bootstrap.source,
    stagingRoot: stagingCut2,
    expectedHead: bootstrap.state.headSha256,
    session: bootstrap.session
  };
  const head2 = config.care
    ? await bootstrap.source.fileCohort.commitCareHandoff(handoff2)
    : await commitHandoff(handoff2);

  const comparisonResult = await compareCuts(config, c1Control, c2Control);

  bootstrap.close();

  return {
    c2CutSha256: verifiedCut2.sha256,
    c2HeadSha256: head2.headSha256,
    comparisonResult
  };
}

async function runPhase3(config) {
  const bootstrap = config.care
    ? await require('./pilot-component-authority').bootstrapCareComponent({
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
    })
    : (config.birth
    ? await require('./pilot-component-bootstrap-birth').bootstrapBirthComponent({
      authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId,
      continuity: config.continuity
    })
    : (config.continuity
      ? await require('./pilot-component-bootstrap-continuity').bootstrapContinuityComponent({
        authorityRoot: config.authorityRoot, trustedPin: config.trustedPin, expectedTerrariumId: config.terrariumId
      })
      : bootstrapColdComponent({
        authorityRoot: config.authorityRoot,
        trustedPin: config.trustedPin,
        expectedTerrariumId: config.terrariumId
      })));

  if (config.expectedBaseSha256 && bootstrap.base.sha256 !== config.expectedBaseSha256) {
    throw new Error(`Phase 3 expected base ${config.expectedBaseSha256}, got ${bootstrap.base.sha256}`);
  }

  const stagingRoot = path.resolve(config.stagingRoot);
  const stagingCut3 = path.join(stagingRoot, 'cut-3');
  const stageDelta = config.birth
    ? require('./pilot-component-bootstrap-birth').stageBirthDelta
    : (config.continuity ? require('./pilot-component-bootstrap-continuity').stageContinuityDelta : stageComponentDelta);
  const stageArgs3 = {
    dbContext: bootstrap.dbContext,
    fileContext: bootstrap.fileContext,
    source: bootstrap.source,
    parentVerifiedCut: bootstrap.base,
    ownedStagingRoot: stagingCut3,
    session: bootstrap.session,
    authority: bootstrap.authority
  };
  const candidate3 = config.care
    ? await bootstrap.source.fileCohort.stageCareDelta(stageArgs3)
    : await stageDelta(stageArgs3);

  if (candidate3.authority.fragment !== null || candidate3.files.fragment !== null) {
    throw new Error('Phase 3 cut must be idle with null fragments');
  }

  const verifiedCut3 = verifyComponentDelta({
    candidate: candidate3,
    parentVerifiedCut: bootstrap.base,
    stagingRoot: stagingCut3
  });

  bootstrap.close();

  return {
    c3CutSha256: verifiedCut3.sha256,
    isIdle: true
  };
}

async function runPhase2Crash(config) {
  const fault = point => {
    if (point === 'nativeafter_continuity_authority_write' || point === 'after_continuity_authority_write') {
      const proc = require('./pilot-component-authority-process').currentProcessIdentity();
      process.stdout.write(JSON.stringify({
        status: 'CRASHED',
        exitCode: 42,
        pid: proc.pid,
        isDead: true,
        point
      }) + '\n');
      process.exit(42);
    }
  };

  const bootstrap = await require('./pilot-component-bootstrap-continuity').bootstrapContinuityComponent({
    authorityRoot: config.authorityRoot,
    trustedPin: config.trustedPin,
    expectedTerrariumId: config.terrariumId,
    fault
  });

  const txId = config.recoveryTxId || 'tx-cont-c2-1';
  const event = config.recoveryEvent || {
    event_id: '00000000-0000-4000-8000-000000000103',
    timestamp: '2026-10-01T09:02:00.000Z',
    transition: 'owner_demoted',
    actor_label: 'system_bootstrap',
    subject_label: 'keeper_c2'
  };

  const ticket = await bootstrap.source.fileCohort.reserveContinuity({
    installationContext: bootstrap.installationContext,
    transactionId: txId,
    event
  });

  await bootstrap.source.fileCohort.publishReservedContinuity({
    installationContext: bootstrap.installationContext,
    ticket
  });

  process.exit(0);
}

if (require.main === module) {
  const [,, phase, configFile] = process.argv;
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  let promise;
  if (phase === 'p1') promise = runPhase1(config);
  else if (phase === 'p2') promise = runPhase2(config);
  else if (phase === 'p2-crash') promise = runPhase2Crash(config);
  else if (phase === 'auth-p2-crash') promise = require('./pilot-auth-orchestration').runAuthPhase2Crash(config);
  else if (phase === 'care-fault') promise = require('./pilot-care-worker').runCareFault(config);
  else if (phase === 'care-inspect') promise = require('./pilot-care-worker').runCareInspect(config);
  else if (phase === 'p2-care-preseal') promise = runPhase2({ ...config, careFaultPoint: 'pre_seal' });
  else if (phase === 'p3') promise = runPhase3(config);
  else {
    process.stderr.write(`Unknown phase: ${phase}\n`);
    process.exit(1);
  }
  promise
    .then(result => {
      process.stdout.write(JSON.stringify(result || {}) + '\n');
      process.exit(0);
    })
    .catch(err => {
      process.stderr.write(String(err.stack || err.message) + '\n');
      process.exit(1);
    });
}

module.exports = {
  runPhase1,
  runPhase2,
  runPhase2Auth,
  runPhase2Crash,
  runPhase3,
  compareCuts
};

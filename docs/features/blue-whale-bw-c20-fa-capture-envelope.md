# C20-Fa isolated Strategy B capture characterization

## Scope and authority

C20-Fa characterizes the existing snapshot-first manual capture path on generated data. It is not
completion of C20:F, approval of a production operating envelope, an engine selection, or operational
archive activation. The [Blue Whale tracker](../projects/project-blue-whale.md) owns execution and
review evidence. The Owner selected the existing isolated staging topology; construction was initially
admitted as local implementation, focused qualification, independent review and a local commit.
Current full-gate/source-delivery authorization is recorded in the tracker, not granted by this
contract. Deployment, live/private-data access and all unrelated operational holds remain separate.

The supported source boundary is the live controller and finite named-writer topology in
[manual staging](blue-whale-manual-staging.md). Capture refuses running writers; it does not stop or
kill them. An inherited descriptor can keep the source busy after a writer's parent exits. New
participating launches are fenced during the exclusive cut. Independently populated host directories,
unrelated cron/FTP/remote writers, hardware control and physical acquisition are not qualified.

The active basis is [Strategy B](blue-whale-incremental-contract-gate.md#2-contract-amendment-active-vs-historical-acceptance-criteria),
not the historical stream-witness/source-proof harness or its old scale matrix. Full SQLite Backup
API copying and full-history projection/processing are permitted and must be accounted for rather
than hidden behind destination deduplication.

## Qualification path

Use the real `createBackupRecoveryService(...).capture(...)`, live temporary source session, coherent
source cut, `stageApplicationRecoveryDataset`, private SQLite copies, selective-v2/DLA projection and
existing native repository adapter. Test-only wrappers may observe injected ports, but must delegate
to the actual implementation for successful native qualification. Existing mandatory repository
inspection and independent readback remain in capture; this card does not replace them with a fake
or expand into a new C20-Fb retained-point reconstruction campaign.

The generated workload family contains multiple terrariums and every supported N/R/T/A category.
Baseline and larger cases use independently constructed expected content, respectively 32 and 4,096
physical sensor readings and 64 KiB and 2 MiB of keeper Markdown per terrarium. Expected values are
frozen before capture, not inferred solely from exporter manifests. Ordinary media, resident profiles,
keeper continuity, exact sensor revisions and byte-sensitive observation fixtures remain present.

Source integrity means unchanged durable authority content and unchanged source file bytes, including
blank, malformed and invalid-UTF-8 observation content. Selective-v2 candidate exclusion and all
existing category rules remain binding; fidelity is not a requirement to include excluded credentials.
Private source SQLite, WAL files, credentials and fixture/report artifacts must not enter payloads.
Unknown explicit terrariums never fall back to another enclosure's data.

## Measurements and interpretation

Keep distinct quantities separate, with explicit units and observation scope:

- Controlled-writer settlement, exclusive-cut duration and complete capture duration. Writer
  settlement is controller-owned, not an automatic capture drain or a production pause guarantee.
- Private database copying, logical projection/application staging, media staging, repository work and
  existing readback verification. Account for nested private copies when the measurement can observe
  them. C02-a's G2 drain budget is not a whole-copy or whole-export deadline.
- Capture-worker RSS versus payload capacity, with child-process memory explicitly qualified or
  unmeasured. An instrumented worker is not the whole server or whole process tree.
- Logical temporary reservations versus observed scratch usage, and peak usage versus cumulative
  logical writes/processing. A sampled high-water observation is not an exact physical peak.
- Native repository growth/reuse versus full source processing, logical I/O versus physical I/O, and
  measurement overhead versus the operation measured.

Unavailable measurements are null/unavailable, never zero. A missing decisive observation makes the
corresponding claim incomplete. Physical storage/network I/O, page-cache behavior, universal growth
bounds, target-device performance and uninterrupted ingestion are not inferred from local samples.

Existing limits remain unchanged: 5,000 payload entries, 50 MiB per file, 512 MiB aggregate payload,
512 MiB private snapshot, 2 GiB owned temporary allocation and a 120-second operation budget. Existing
caller limits may tighten these bounds, not silently raise them. A cooperative check is not proof
that synchronous work is immediately preemptible; the qualification supervisor must independently
bound execution and establish consumer settlement before cleanup.

Any recommended numeric operating limits are proposals for the identified measured profile, not
Owner acceptance or universal support ceilings. Exceeding an enforced limit, missing an observation,
or an interrupted/failed run cannot become a passing envelope by changing the threshold afterward.

## Bounded failure evidence

The profile covers running-writer refusal, new-launch fencing during the cut, cancellation during
source-dependent staging, low scratch-budget refusal and repository/storage failure after source-cut
release. Supporting source-lease and C02-a G2 suites retain their existing narrower evidence.

Require the intended classified refusal, unchanged source content, no false complete-point result,
preserved prior valid point and safe reacquisition after settled cancellation. A partial native
snapshot is not a complete recovery point and does not authorize automatic repository pruning.
Foreign files, replaced roots, uncertain leases and failed evidence are retained rather than erased
to obtain a clean result. Successful cleanup requires established ownership and settled consumers.

## Evidence and delivery boundary

Keep generated workspaces, credentials, detailed measurements and reports private. Bind a report to
the measured source/fixture/measurement closure, actual resolved Node/native dependency/engine inputs,
workload and configuration. Pin identities rather than refreshing historical receipts to cover changed
bytes. Safe report output must exclude raw errors, process environments and fixture contents.

Qualification reports are non-authorizing: `authority:false`, `fullRun:false`,
`receiptPublished:false`, `productionActivated:false`. Unit/meta-tests are not actual native profile
execution, borrowed qualified dependencies are focused evidence only, and neither is a full-gate
receipt. Actual commands, outcomes, limitations, independent review and local commit identity belong
in the tracker after verification. A locally qualified construction checkpoint is not source-delivered.

## Explicit profile invocation

Resolve the already qualified Node/dependency inputs and pinned native engine before running. The
fixture root must be a fresh, empty, caller-owned canonical mode-0700 directory under safe private
ancestry. Run only on generated data, never by substituting live source paths:

```sh
NODE_PATH="$QUALIFIED_DEPENDENCIES/node_modules" \
  BW_C20_TEST_ENGINE_DIR="$QUALIFIED_ENGINE_DIRECTORY" \
  "$QUALIFIED_NODE" tests/profiles/blue-whale-c20-fa.profile.js \
  --fixture-root "$PRIVATE_EMPTY_FIXTURE_ROOT"
```

The CLI returns nonzero on missing/corrupt native inputs, failed/incomplete cases, uncertain consumer
settlement or report-publication failure. A successful report is an exclusive mode-0600 sibling of
the fixture root. It binds the fixed preloaded execution closure, actual SQLite native binding and
before/after tool/runtime identities; unexpected newly loaded modules refuse qualification. A failed
root is retained, not made reusable by deleting its contents or reattaching a dead source session.
Inspect the terminal report rather than treating the presence of a report file as success.

Focused acceptance consists of `tests/blue-whale-c20-fa-fixture.test.js`,
`tests/blue-whale-c20-fa-profile.test.js` and `tests/blue-whale-c20-fa-storage-fault.test.js`, through the
qualified Jest runner with `--runInBand --no-cache --coverage=false --runTestsByPath`. Explicit lint,
hygiene and new-file structural checks are additional focused evidence; none runs or substitutes for
the required exact-candidate full gate. The tracker records measured values and proposed repeat-qualification
thresholds, never silently enabled production policy.

C20-Fb, numeric envelope acceptance, C03 private rehearsal, C09 destination qualification, full C20 F/I,
scheduling, retention/GC, key custody/activation, trust/hardware rollout and public cutover remain held.
The Owner's no-deployment instruction is explicit; no image reservation or application restart is
needed for a test/profile/documentation-only checkpoint.

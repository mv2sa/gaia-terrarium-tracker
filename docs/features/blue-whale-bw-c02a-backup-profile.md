# C02-a canonical sensor-history BACKUP posture

## Scope and authorization

C02-a qualifies an explicitly selected validation posture for the existing selective-v2 canonical
sensor-history exporter. It does not introduce an exporter, storage engine, archive format, or
qualification framework. C02 depends on delivered C01 and contract gate G, not C09 or completed C20:F.
Current qualification and review evidence belongs in the
[Blue Whale tracker](../projects/project-blue-whale.md).

BACKUP permits the existing shared logical archive/recovery capability, not an export-only access
boundary. The archive flag also makes the existing trusted dormant DLA restore port available.
Dormant restore remains Owner-only with its existing preview, confirmation, isolation and integrity
checks. C02-a does not authorize an operational restore, active authority, live acquisition or hardware
control. An already enabled V10 source is an export prerequisite, not something this checker enables.

Implementation and generated-fixture qualification are separate from release acceptance and permission
to use real sources. Archive and other activation defaults remain OFF. The tracker records current
scoped full-gate and source-delivery authorization; this posture itself grants neither. Deployment,
operational activation, C03 private-data rehearsal, C09 destination/NAS work, full C20 F/I, scheduling,
retention/GC, key custody/activation, trust/hardware rollout and public cutover remain separately held.
This posture is not a complete all-category or off-host backup claim.

## Explicit configuration contract

`scripts/check-compose-env.js` accepts the explicit `--sensor-history-profile backup` selection.
Omission retains the dormant posture; an enabled archive flag never selects BACKUP implicitly.
Unknown, missing or repeated posture selections fail closed. BACKUP requires internal image mode
and the existing exact ordered base + internal + sensor-recovery Compose profile. No new overlay is
introduced; offline-generated qualification does not mean `TERRARIUM_IMAGE_MODE=offline`.

The configured environment and rendered application must agree on the following reviewed posture:

- `SENSOR_AUTHORITY_ARCHIVE_ENABLED=1` and `SENSOR_AUTHORITY_ENABLED=1`, exactly.
- Explicit `SENSOR_AUTHORITY_RUNTIME_SCHEMA=v10`.
- Assignment controls, assignment publication and purpose editing remain OFF: the corresponding
  `SENSOR_ASSIGNMENT_CONTROLS_ENABLED`, `SENSOR_ASSIGNMENT_PUBLISH_ENABLED` and
  `SENSOR_PURPOSE_EDIT_ENABLED` settings cannot be enabled or malformed, even if the same unsafe
  setting occurs in both baseline and overlay renders.
- The effective `SENSOR_HISTORY_SOURCE` is valid and agrees between configuration and render. The
  checker does not switch the application's history source or establish approval of a host preimage.

The dormant profile continues refusing archive enablement. Existing exact raw-overlay and delta
checks, private root ownership/modes, canonical-path and alias isolation, root revalidation, immutable
image identity, mount inventory, ports and network MTU at 1280 or lower remain binding. The checker
never creates a root, edits configuration, provisions a source, pauses services or invokes export.
Passing it is configuration validation, not authorization or proof that real sources meet this posture.

## Reused capture and verification boundary

Qualification validates the posture, composes the real recovery capability with a generated V10 source
and G2 provider, then creates, observes and **downloads** an export through the existing public backup
job endpoints. Downloaded bytes, rather than an internal job pathname, supply `restoreDla`, `openDla`
and `createBackupHistoryReader` in exclusively owned generated recovery scratch.

The DLA positive specification remains authoritative: 41 included tables, six dropped tables and
declared sensitive-column drops. Expected physical events, gap ranges/reasons, exact configuration and
calibration revision bytes/hashes, generation bindings, logical history and migration-premap exclusion
identities come from independently specified generated inputs or retained pre-export source queries.
Exporter-produced totals and roots are not the sole oracle. Physical preservation and canonical query
exclusion are distinct assertions: excluded event evidence survives without becoming a visible reading.

Full registered-fleet selection plus Core remains mandatory. Unknown explicit terrariums never fall
back to default data. Sensor history and calibration retain their terrarium/label identity. Safe notes
JSONL bytes, including blank and malformed lines, remain untouched. Credentials, signatures, auth state,
raw SQLite/WAL snapshots and private validation artifacts must not become archive payloads.

G2 briefly gates server writer admission while accepted writes drain and a snapshot is copied. It
releases its exact owned coordinator before DLA projection and ZIP packaging. This is not uninterrupted
server ingestion or a sensor-service pause. Generated acceptance checks retry/refusal, release and
subsequent successful ingest, with no export-triggered Pi/control/provisioning calls. Coordinator writes
are legitimate operational metadata changes, so whole-source-SQLite byte equality is not the invariant.
Durable event, revision and logical-history preservation is.

The default 15-second drain budget does not bound the full SQLite copy or total export. Generated
qualification does not accept a production interruption limit or qualify physical acquisition. Existing
payload quotas remain unchanged: 5,000 entries, 50 MiB per entry, 512 MiB aggregate and ZIP/upload caps.
Passing capacity preflight is not a reservation or a guarantee against runtime disk exhaustion.

Cancellation is exercised only through an existing supporting owner such as `createBackupArchiveToFile`
with its signal/check port. It is not a new HTTP-job cancellation protocol or a claim that G2/DLA work
is immediately interruptible. Authority-stage storage errors retain `BACKUP_EXPORT_STORAGE_FAILED`;
outer export disk-full classification remains at its existing owner. Failed, corrupt or cancelled work
cannot count as a verified profile result. Cleanup waits for owned consumers to settle and preserves
foreign entries, uncertain locks and failure evidence; no blanket orphan deletion or rollback is added.

## Focused evidence

Use the prepared qualified Node/Jest toolset with private generated scratch. The focused C02-a suite
is `tests/blue-whale-c02a-backup-profile.test.js`; compose acceptance remains in
`tests/check-compose-env.test.js` and `tests/check-compose-sensor-recovery.test.js`. Existing authority
composition/export, G2 maintenance/recovery, DLA export/evidence and backup-history suites provide the
supporting regressions. Independently validate all changed checker code at 100% statements, branches,
functions and lines. Exact commands, actual results and independent review belong in the tracker.

Missing/corrupt downloaded content, invalid selection/source state, unsafe configuration, quota/storage
failure and supported cancellation must refuse safely. Successful qualification never substitutes for
the separately held exact-candidate full local gate, deployment or Owner production acceptance.

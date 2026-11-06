# Blue Whale C07-c — fixture restart coordination

## Scope and observable outcome

The [project tracker](../projects/project-blue-whale.md) records current authorization and delivery
sequence. This slice is a dormant, disposable-fixture coordinator over the accepted
[C07-a model](blue-whale-bw-c07a-key-lifecycle.md) and
[C07-b material adapter](blue-whale-bw-c07b-key-material.md). Their APIs and accepted bytes remain
unchanged. No server, router, provider or scheduler imports the new coordinator.

After interruption at any key/export/acknowledgment boundary, a fresh process either establishes
completion of the same operation or exposes persistent recovery-required state. It never silently
generates a replacement key, republishes an uncertain export, chooses another key, scans/adopts files
or forgets an unresolved material lease. Holds have no clearing or repair API in this slice.

Live keys, scheduling, production recovery-format adoption, C08 recovery and data rewriting are out
of scope. The later authorized deployment carries dormant code, not activation. Manual passphrases
remain transient and are not an input to this coordinator or its persistent store.

## Persistence and ownership

Use the existing `better-sqlite3` dependency, explicit constructor injection, rollback journal
`DELETE`, `synchronous=EXTRA`, verified settings and a bounded busy timeout. Use short
`BEGIN IMMEDIATE` transactions; never keep one open across provider or consumer awaits. SQLite
handles have explicit process/session lifetime, not a fictional transaction joining database and
key-file publication. A close failure quarantines that connection and never rolls back a material
effect or certifies it absent.

Factories/imports perform no I/O, randomness, environment lookup or implicit initialization. Require
canonical explicit `notesDir` and exactly `notesDir/auth/backup-lifecycle` as `storeRoot`. The latter
is precreated, current-UID, mode 0700, with trusted ancestry using C07-b's owner/write/sticky policy.
The fixed leaf `lifecycle.sqlite` must be a regular, current-UID, mode-0600, single-link file with no
symlink. Pin and revalidate root/file identity around transactions. Validate journal sidecars before
opening; reject unexpected schema/version or unsafe ownership/topology. Never chmod or adopt a
foreign file, migrate unknown schemas, attach databases or recursively clean a root.

Explicit initialization exclusively creates the file, commits the initial schema/state and performs
directory durability. Ordinary reopen requires an existing valid database. Missing, corrupt,
partially initialized or unavailable state is not an empty model and must not be recreated. The
database is inside the existing auth-protected archive exclusion; test that exclusion, not a new
backup format. No material, manual passphrase, authorization context, supplied path, raw exception,
error message/stack/cause or consumer value enters SQLite or public results.

Persist an exact-version head and append-reserved operation history:

- `head`: `{schemaVersion: 1, modelId, storeRevision, modelRevision, snapshot}`. The snapshot is the
  unchanged validated C07-a schema and always has `runtimeEnabled: false`. Its revision equals
  `modelRevision`. Branding is restored using authoritative database anchors, never caller anchors.
- `operation`: `{opId, request, phase, baseRevision, binding, outcome, terminalResult}`. Nullable fields
  are explicitly null until populated. `request` is a canonical admitted request, not the original
  caller object. `phase` is `INTENT`, `EXPORT_BOUND`, `DONE`, `CLEAN_FAILURE` or `HOLD`.
- `outcome`: null or exactly `{published, durable, quiescent, cleanupComplete}`; `published` is
  true/false/null and the others are booleans. Unknown evidence remains unknown. Only trusted branded
  provider evidence can establish a clean failure.
- `terminalResult`: null or exactly `{opId, type, code, modelRevision, identity, binding}`. Identity is
  null or C07-b's four-field public identity; binding is null or the exact nine-field export binding.
  Codes are `C07C_DONE` or `C07C_PROVIDER_REFUSED`. No consumer value is retained or returned.

Bound serialized snapshots to 1 MiB and each request/result to 8 KiB. Bound operation history to
4096 records. Fail at bounds; never truncate, recycle IDs or discard reservations. Model limits
remain 128 keys and 512 exports. Store revision advances on each successful state transaction;
model revision advances only through accepted C07-a transitions. Detect safe-integer overflow.

## Public coordinator API

```js
createFixtureLifecycleCoordinator({ store, model, material, getMaterialFailure, assertAuthority });
```

The frozen result exposes `initialize(ctx)`, `status({opId?}, ctx)`, `execute(request, ctx)`,
`withMaterial(request, ctx, use)` and `close()`. Initialization creates only the empty C07-a model for
the store's configured model ID. Status returns detached public state and operation metadata, with
an optional exact operation lookup; missing/corrupt state never becomes healthy-empty status.

`execute` accepts exactly these own-data records:

| Type | Fields in addition to `opId`, `expectedRevision`, `type` |
| --- | --- |
| `CREATE_CANDIDATE` | `keyId` |
| `EXPORT_RECOVERY` | `keyId`, `exportId` |
| `ACK_EXPORT` | `binding` — exactly the accepted nine-field tuple |
| `ACTIVATE_CANDIDATE`, `CANCEL_CANDIDATE`, `REPORT_LOST` | `keyId` |

`withMaterial` accepts exactly `{opId, expectedRevision, keyId, usage}`, where usage is `encrypt` or
`decrypt`. Internally its canonical request uses `type: LEASE_ENCRYPT` or `LEASE_DECRYPT` and omits
`usage`. It invokes `use` at most once for a successful newly claimed lease and returns no consumer
value. Terminal replay returns without invoking the consumer again; unresolved replay refuses.

Reject proxies before inspection, accessors without invocation, unexpected fields, symbols, invalid
prototypes, malformed IDs/bindings and unbounded structures. All public objects are detached and
deeply immutable. UUIDs, digests and nonnegative safe revisions retain the accepted canonical rules.
No caller object is spread into persisted data. Dependencies are trusted explicit ports, not a
general externally callable database or snapshot-import interface.

Require synchronous authority returning exactly true for initialize, status, every mutation and each
distinct encrypt/decrypt lease, including replays. Use `C07C_INITIALIZE`, `C07C_STATUS`, the six execute
type names and `C07C_LEASE_ENCRYPT`/`C07C_LEASE_DECRYPT` as coordinator action labels. Pass only detached
public metadata to authority, and forward context only for that call. Preserve the existing model
and material authority checks with the real operation context; never substitute an always-true
assertion internally. Thenables, throws and any non-true return refuse without awaiting them.

Failures use fixed `C07C_*` categories: `INVALID_INPUT`, `AUTHORITY_REQUIRED`, `NOT_INITIALIZED`,
`CONFLICT`, `REVISION_MISMATCH`, `RECOVERY_REQUIRED`, `INVALID_TRANSITION`, `LIMIT_EXCEEDED`,
`UNSAFE_PATH`, `STORE_UNAVAILABLE`, `STORE_CORRUPT`, `PROVIDER_REFUSED`, `CLOSED` and `UNSETTLED`.
The actual error code includes the `C07C_` prefix. Brand coordinator/store failures privately;
expose only allowlisted facts, never copy properties from untrusted thrown values. Refusals do not
claim external side effects were undone. Close success is not a recovery certificate.

## Shared store port

```js
createFixtureLifecycleStore({ notesDir, storeRoot, modelId, Database, fsImpl });
```

The frozen lazy store exposes the immutable configuration value `modelId` and synchronous methods
`initialize`, `read`, `claim`, `bindExport`, `finish`, `hold`, `close`.
Its detached `head` has the schema above. `read()` returns `{head, operations}` with bounded history.
State-changing ports return `{head, operation, changed}`. Exact replay has `changed: false`.

- `initialize({snapshot})` accepts only the configured model's empty revision-zero snapshot and
  creates it exclusively. Ordinary read never initializes. Its result is the same view as `read()`.
- `claim({expectedStoreRevision, request})` atomically reserves a new operation at the request's
  `expectedRevision` as `INTENT`. Compare the canonical request for an existing opId first: exact
  replay returns its unchanged record; any changed field, including expected revision, conflicts.
- `bindExport({expectedStoreRevision, request, snapshot, binding})` requires that exact operation at
  `INTENT` and atomically writes the C07-a `BEGIN_EXPORT` snapshot plus binding and `EXPORT_BOUND`.
- `finish({expectedStoreRevision, request, snapshot})` atomically commits the model snapshot and
  derived public terminal receipt. For create/export/leases it requires the claimed matching phase.
  For the four pure model mutations it may create the operation directly as `DONE`, committing
  transition and receipt together with no exposed intermediate intent. Exact terminal replay is
  unchanged. It never converts an existing unresolved operation belonging to another executor.
- `hold({expectedStoreRevision, request, outcome})` preserves the current snapshot and records
  `CLEAN_FAILURE` only for definitely unpublished, quiescent, completely cleaned branded evidence;
  otherwise it records `HOLD`. A held or unfinished row remains a persistent fence. No repair method
  or hold-to-done transition is exposed.
- `close()` closes only this store connection. Failure fences the connection; it never deletes the
  database, sidecars, material files or other callers' resources.

Store transactions compare store/model revisions, phase, canonical request and permanent key/export
reservations. Snapshot inputs are trusted coordinator outputs but still receive schema, model,
revision, binding and phase validation. New create IDs and export IDs remain reserved after failure;
every opId remains reserved. No timestamps, PID expiry, process liveness or wall-clock stealing.

## Ordering, concurrency and recovery

Only a successful claimant may execute a material operation. Authority and authoritative preflight
precede durable intent; durable intent precedes all provider I/O. A claim failure or uncertain commit
permits no provider call. Another process observing unfinished work returns recovery-required, not
an adopted claim. Opening/status does not rewrite a live claimant's intent to HOLD; its original
executor can still finish using the exact revision/phase CAS.

Disjoint permitted leases can advance store revision while a provider is awaited. The original
claimant may reread authoritative state and attempt the final CAS without repeating provider work;
it must preserve intervening state rather than restoring an old snapshot. A store connection
quarantined by a write/commit/close uncertainty cannot be reused for this reread. A caller may build
a fresh store/coordinator to establish exact terminal replay or observe the retained pending fence.

One unfinished mutation blocks other mutations and encryption. Material leases also use durable
per-key reservations: a crashed read or uncertain key/root closure must not disappear on restart.
Allow explicit historical decryption of a different, unheld active/decrypt-only key during a held
candidate operation. It uses a fresh durable lease while preserving the original hold. Reject
conflicting leases and mutations of the leased key; never borrow retired or pending material.

Select the exact key identity/role at authoritative lease-begin revision. Encryption requires the
specified active key; decryption requires the specified active/decrypt-only key. There is no fallback
and no promise to revoke bytes already retained by a trusted consumer. Reporting the active key lost
leaves no active fallback. Rotation changes future selection only; historical keys are retained.

| Operation/boundary | Durable ordering or fresh-process result |
| --- | --- |
| Create | INTENT, C07-b durable create, atomic REGISTER_CANDIDATE plus DONE. |
| Export | INTENT, describeRecovery, binding plus BEGIN_EXPORT/EXPORT_BOUND, publishRecovery, atomic EXPORT_PUBLISHED plus DONE. |
| ACK/activate/cancel/loss | Atomic model transition plus DONE receipt, or no committed transition. |
| Lease | INTENT, exact-role material borrow and settled release, DONE without model revision change. |
| No committed intent | No provider was authorized; the exact request may claim normally. |
| INTENT/EXPORT_BOUND without terminal proof | Persistent recovery-required; no provider retry, scan, adoption, deletion or republication. |
| Provider success followed by final-store failure | Original intent remains, or atomic DONE exists; establish which through a verified fresh connection. |
| Commit then throw | Quarantine the connection; replay exact DONE only if proved from a verified connection, otherwise hold/unavailable. |
| Clean branded provider refusal | Persist CLEAN_FAILURE and replay that fixed refusal; never silently allocate replacement IDs. |
| Unknown/unbranded provider failure or unsettled/unclean outcome | Persist HOLD where possible; otherwise the prior intent remains the fence. |

A created file without a retained fingerprint cannot be reconstructed through C07-b's existing API.
Its existence is not adoption evidence. An export binding likewise does not certify publication,
historical durability or cleanup. A fresh adapter/factory/getter never certifies repair. A failed
database write must not erase the last durable fence or permit a subsequent provider call.

## Qualification and limitations

Focused public-API tests cover strict admission, authority/replay, CAS losers, duplicate reservations,
missing/corrupt database, identity/sidecar changes, bounded history, every commit/close uncertainty,
provider-failure classification, held-key leases and exact model binding. New core modules require
raw 100% statements, branches, functions and lines; no coverage ignores, baseline entries or weakened
assertions. Keep modules/test entries below 800 lines and functions below the existing size gates.

Use real fresh Node subprocesses with bounded metadata-only crash barriers around intent, export
binding, provider publication/closure, final commit and ACK. Prove one claimant in two-process races.
The standalone profile creates/exports/ACKs/activates K1, restarts, rotates to K2, decrypts K1's tiny
C06 archive, and separately proves a crashed rotation's hold across two fresh processes. Use only a
new owned subtree of the previously approved media scratch. Reports never retain key/recovery
payloads, passphrases, consumer values, contexts or raw errors. Preserve failed evidence honestly.

Run the new focused suites plus accepted C07-a/b regressions, scoped lint/size/complexity/architecture,
global Knip, docs checks and independent security/correctness review. Freeze source/tool/command
identity for local acceptance. Do not rerun unchanged C06 resource qualification or regrade its
historical receipt. Checkpoint this slice before refreshing remote; run one integrated release gate
after reconciliation, then the authorized supported delivery/deployment cycle.

Trusted local filesystem and SQLite durability are assumptions, not protection against root,
malicious same-UID mutation, filesystem rollback or physical power-loss guarantees. ACK remains an
operator attestation, not custody or successful-restoration proof. Injected fault tests and generated
process-crash fixtures do not establish arbitrary hardware, physical disk-full or real-key safety.

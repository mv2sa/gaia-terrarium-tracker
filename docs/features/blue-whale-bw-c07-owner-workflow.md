# C07 Owner recovery-key workflow

## Availability and construction boundary

This capability is disabled by default. Construction uses generated records and disposable keys;
source delivery, final full CI, deployment, real keys and operational activation remain separate.
The existing C05/C06 archive codecs and C07 model/store/coordinator semantics are reused, not replaced.
The model's `runtimeEnabled: false` is retained as schema metadata, not changed into a route switch.

## Installation configuration

`BACKUP_KEY_MANAGEMENT_ENABLED` admits only `1` (enabled), `0`/absent (disabled). Invalid values
refuse capability. Enabled configuration additionally requires `BACKUP_KEY_MODEL_ID` (canonical UUID)
and `BACKUP_KEY_RECOVERY_DELIVERY_DIR` (canonical absolute path). Protected material and lifecycle
roots are exactly `notes/auth/backup-keys` and `notes/auth/backup-lifecycle`. The delivery root is
disjoint from notes, camera/media, export and restore staging, source and protected roots, including
canonical aliases. No browser path configuration exists. Construction/status does not create roots.
Explicit confirmed initialization creates only the two fixed protected children and the fixed
delivery leaf under already-existing validated owned parents; no chmod/adoption of unexpected roots.
Directories are private 0700, files 0600, regular single-link, pinned and checked on access.
An incomplete initialized set is recovery-required, never automatically recreated.

Delivery is bounded by the existing 512-export lifecycle limit and the 8-KiB artifact cap (at most
4 MiB secret payload per installation). This version retains published delivery files until a future
explicitly reviewed retirement feature; there is no timer, ACK-triggered deletion, overwrite or
regeneration. Missing/replaced files are unavailable, not republished. History remains bounded by the
existing 4096-operation/128-key/512-export limits. This is delivery storage, not off-host custody.

## HTTP contract

Every endpoint below is installation-wide, authenticated active Owner only, non-Demo, and no-store.
Local Auth disabled is not authority for these endpoints. Errors contain only fixed code/copy and
bounded Retry-After; no raw IO, SQLite messages, paths or secret material.

- `GET /api/backup/keys/status` returns `{enabled, state, modelId, revision, keys, exports,
  operations, recoveryRequired}`. `state` is `disabled`, `not-configured`, `not-initialized`, `ready`
  or `recovery-required`; revision is null when no trustworthy head exists. Keys/exports and operation
  metadata reuse allowlisted C07 public identities/bindings/receipts, never secret provider values.
- `POST /api/backup/keys/confirm` accepts exactly `{request, password}` and returns
  `{grant, expiresAt}`. Password is byte-exact and removed from the request after use.
- `POST /api/backup/keys/operations` accepts exactly `{request, grant}`. `request` is an existing
  strict C07 execute request (`opId`, `expectedRevision`, `type`, exact action-specific fields), or
  `{opId, expectedRevision:0, type:'INITIALIZE'}`. Leases are not public lifecycle operations.
  Return an allowlisted durable receipt; INITIALIZE returns status. Rotation uses the same actions.
- `POST /api/backup/keys/exports/:exportId/download` accepts exactly `{request, grant}` where request
  is `{opId, expectedRevision, type:'DOWNLOAD_RECOVERY', binding}` and binding is the exact nine-field
  export binding. Fresh authority reads the same verified canonical artifact and sends a narrow
  `application/json` attachment named `backup-recovery-key.json` with no-store/nosniff. Opaque IDs
  alone are not authorization. Completion/disconnect does not ACK or certify custody.

Confirmation uses the already-supported Local Auth password verifier. Passkey infrastructure and
account-management grants/limits remain untouched; unavailable password confirmation refuses with
guidance rather than inventing a ceremony. Bind single-use grants to actor/session, authority
revision, C07 purpose, model, and the complete canonical action request. TTL is five minutes,
capacity 256; fresh requests and consumption re-resolve current live authority. Grant stores are
ephemeral and never persisted. Branded internal contexts validate exact derived model/material and
coordinator actions/bindings; no always-true authority adapter.

Attempt admission precedes password verification and grant issuance. Separate actor/IP fixed windows
default to 40/120 attempts per 15 minutes with a 1024-bucket cap each. Config keys are
`BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS`, `BACKUP_KEY_CONFIRM_IP_ATTEMPTS`,
`BACKUP_KEY_CONFIRM_WINDOW_MS`; admit finite integers within 24–120, 48–360 and 60000–3600000
respectively, requiring IP budget >= actor budget. No zero/unlimited setting. Concurrent admission
is synchronous, expired buckets evict under the injected clock; capacity exhaustion refuses. Full
setup plus rotation/recovery and bounded retries fits the default actor budget. Denial calls neither
verifier nor issuer and uses fixed `BACKUP_KEY_CONFIRM_RATE_LIMITED` copy.

## Shared service ports

`createBackupKeysService(deps)` owns one lazily opened material/store/coordinator composition and
the following ports. It receives fs, Database, crypto/randomness, now, explicit configuration,
`getOwner(req)` (fresh validated identity/session/authorityRevision), `isOwnerLive(actor)` and
`verifyPassword({password,sessionId})`; production composition provides real auth primitives.

Inactive construction preserves legacy composition: after validating the exact dependency record
and branded immutable configuration, disabled/not-configured services do not require usable Database
or crypto provider values. Their declared slots may be null/undefined; inactive provider methods and
getters are not accessed. Filesystem, clock and authority-port validation remain mandatory, and
status still requires a current live Owner. Managed operations refuse before provider or consumer
effects. Enabled configuration still strictly validates its real providers and never falls back to
a fake constructor or disabled service. This does not make the production SQLite package optional.
The legacy raw-passphrase restore path retains its existing Owner checks and does not require C07
enablement merely because managed-key capabilities are inactive. Similarly, on a default clean
installation where `BACKUP_KEY_MANAGEMENT_ENABLED` is unset or `0` (`state: "disabled"`), an
authenticated active Owner may confirm (`POST /api/backup/keys/confirm` with
`type: "RESTORE_MATERIAL"` and `expectedRevision: 0`) and decrypt using a standalone canonical
recovery file (`recoveryFile`) via an isolated non-lifecycle confirmation scope with the same
5-minute TTL, single-use grant, and 40/120 actor/IP rate limits. Managed key lifecycle operations,
managed exports, `managedKey` restores, and `not-configured` installations remain fail-closed
without touching `Database`, protected roots, or `fs`.

- `status(req)`, `confirm(req, body)`, `operate(req, body)`, `download(req, body, useBytes)`.
  The service owns authority, strict parsing, exact binding, bounded secret lifetime and errors.
  Download callback is awaited; response completion is never stored as ACK.
- `selectExport(req, selection)` validates exactly
  `{mode:'managed-key', modelId, keyId, fingerprint, expectedRevision}` against the current active
  key. Returns an opaque branded authority and detached public selection. No secret is queued.
- `withExportMaterial(authority, selection, jobId, use)` rechecks live authority and exact selected
  model/key/fingerprint/revision, obtains a real encrypt lease and awaits `use(passphraseBuffer)`
  plus terminal accounting. Returns no consumer values. Export composition captures only archive
  metadata inside its own callback and marks ready only after this method settles successfully.
- `withRestoreMaterial(req, binding, use)` binds `{jobId, sha256, phase}` (`preview`/`apply`) and
  accepts exactly one request-local source: body `passphrase` (legacy), `managedKey` (same public
  selection schema), or `recoveryFile` (canonical JSON text <=8 KiB). Managed/recovery sources use
  body `keyConfirmation: {request,grant}`; request is
  `{opId,expectedRevision,type:'RESTORE_MATERIAL',jobId,sha256,phase,sourceSha256}`.
  For recovery the revision is 0 and sourceSha256 hashes exact original artifact bytes; it does not
  require original model/state or this installation's lifecycle DB. For managed source it hashes
  canonical public selection and binds that current revision. Normal Owner/job/hash/preview/apply
  checks remain mandatory. Material fields are removed from the body and never enter jobs/logs.
  Callback errors are rethrown unchanged (captured independently of adapter error projection).
  Settled success returns undefined. Only successful callback completion followed by failed managed
  material/lease final accounting throws fixed `BACKUP_KEY_ACCOUNTING_UNCERTAIN`; this preserves the
  lifecycle fence and is distinct from a consumer/restore failure.
- `close()` refuses active consumers/uncertain closure rather than abandoning them.

### Internal managed-consumer settlement

The server-only restore composition may opt into
`withRestoreMaterial(req, binding, use, { readSettlement, onAccountingUncertain })`.
Existing three-argument callers retain their behavior. These functions are supplied by server
composition, never request fields, public DTOs or material-consumer return values. The synchronous
settlement reader reports only the actual awaited attempt's `quiescent` and `cleanupComplete`
booleans. An opted-in operation starts with unknown settlement; missing, malformed or throwing
settlement reports never establish safe closure.

For a managed decrypt lease, bind this reader privately to the freshly minted operation context.
The trusted material adapter checks final settlement after awaiting the consumer, on success or
failure, and projects incomplete/unknown closure through its existing branded unsafe outcome. The
existing coordinator persists HOLD; later dataset reconciliation does not clear that lifecycle hold.
No restore error code or arbitrary error property is authority for a material outcome.

If the consumer succeeded but final settlement is unsafe, preserve the fixed
`BACKUP_KEY_ACCOUNTING_UNCERTAIN` channel. If the consumer also failed, preserve that identical
original error and notify `onAccountingUncertain` separately with fixed non-secret warning metadata.
An already-applied result and its bytes remain applied, with the key warning separate from dataset
cleanup and completion-persistence warnings. Recovery-file and legacy passphrase paths gain no
original-keystore dependency or managed-key accounting claim. Export behavior, fixture constructors
and lifecycle model/store/coordinator semantics are unchanged.

The job lane owns actual export parsing and C06 invocation plus restore operation composition;
the lifecycle lane owns all new service/route/material/confirmation implementation. Parent owns
authorization inventory and server composition. Browser lane consumes only the frozen DTOs above.

## Export and restore integration

`POST /api/backup/export/jobs` adds optional `encryption` containing the managed public selection.
Missing encryption is the unchanged plain selective request; malformed/unknown/mixed/disabled
selection rejects before work. Never let the selective parser silently discard encryption intent.
Public job status adds only the detached `encryption` metadata. Protected/continuity scopes do not
gain encryption. Invoke C06 inside the lease with the exact 43 UTF-8 passphrase bytes (not raw 32).

Restore remains upload-once and file-backed. Preview/apply accepts the material fields above in
JSON, with unchanged archive limits and exact confirmation/hash/checkpoint semantics. Every
nonterminal operation authenticates the whole ciphertext anew, including unselected payloads.
Terminal applied replay is keyless where already permitted. A wrong/missing source preserves an
interrupted job and prior authorization; no state reset, fallback key search or automatic import.
If managed lease accounting is uncertain after durable apply, return/preserve the applied result,
with separate `key_accounting_warning:{code:'BACKUP_KEY_ACCOUNTING_UNCERTAIN'}` and lifecycle fence;
never claim rollback or turn applied into failed. Export instead withholds readiness on uncertainty.

### Managed staging restart boundary

Managed jobs use the distinct `managed-export-<UUID>` namespace in the existing private export
staging root (`.zip`, `.zip.tmp`, `.d` and one bounded completion receipt); final published leaves meet
the existing publication primitive's 64-character API limit. Its internal temporary leaf is unchanged.
Ordinary plaintext naming/sweeping stays
unchanged. A managed namespace is unknown until lifecycle accounting and producer/scratch settlement
finish and a create-only, durably verified completion receipt binds the job, public key selection,
archive digest/size and owned filesystem identity. Only then may the job become ready. No receipt
contains secrets, caller paths or material-consumer values.

Receipt-publication failure after successful key accounting withholds readiness with a distinct
completion-publication uncertainty, not a false claim that key accounting failed. At restart, missing,
unsafe, malformed or mismatched completion evidence, or unexpected tmp/scratch, preserves the affected
artifacts and fences new managed work. No file is adopted or receipt regenerated. A matching settled
pair may undergo ordinary orphan cleanup, not job reconstruction or download authorization. Delete
only a verified owned archive first and the receipt last, with directory durability; a valid receipt
plus positively established absence may finish interrupted cleanup. I/O errors are never absence.
Current live consumers and uncertain ownership always prevent destructive cleanup.

Manager-level TTL/orphan cleanup must honor actual current producer and download ownership, not bypass
the router's active-stream protection. Do not infer settlement/deletion authority from a legacy ZIP
header or add a new legacy archive-classification policy; preserve explicitly identified old generated
construction evidence separately. Native route evidence mounts the existing Local Auth session gate
and centralized authorization gate around domain routers, after the public auth router. Real login
alone is not proof of surrounding route authorization. Unexpected fresh restore failures retain their
generated destination evidence as well as the original-source failure state.

An ordinary settled restart within the default TTL must remain usable without advancing test clocks,
downloading or pre-cleaning: settled-pair cleanup permits rotation and the next managed export.
Generated qualification uses native Local Auth password/session/cookie verification through the
existing public login route and production auth ports. Synthetic session maps/custom headers are
unit seams only, not authenticated production-route acceptance. Preserve any failed generated source
state; make original roots unavailable to fresh recovery without deleting failed evidence merely to
force an absence assertion.

## Browser access and session lifecycle

The legacy display role is not affirmative Owner authority. C07 management requires enabled native
authentication, an authenticated account with its own nonempty identity, canonical Owner metadata,
known backup availability and a non-Demo context. Ordinary backup/restore controls retain their
existing availability. Automatic key-status reads wait until Settings → Data & Support is active;
Keeper, Demo, unknown and unauthenticated contexts must not issue privileged status requests.

The shared frontend auth module normalizes legacy Owner/admin aliases and publishes only immutable
public role/account/flag metadata after an auth-status read. Its subscriptions are abortable and older
responses cannot overwrite a later read. Every publication—including identical same-Owner metadata—
invalidates pending key confirmations, clears password/grant state and fences stale responses/focus.
View loss and disposal also invalidate pending work. Selected encryption intent never silently falls
back to plaintext. This client notification is not instantaneous server-revocation detection; every
request still passes the server's current native Owner and fresh-action checks.

Generated enabled browser fixtures must keep both notes/auth/lifecycle roots and delivery/custody
roots outside the source checkout, including when CI supplies an in-checkout `TMPDIR`. The test-only
external allocator uses exclusive private roots, not caller paths over IPC. Successful deletion still
requires actual lifecycle drain and finalization acknowledgement; failed or uncertain roots remain
retained. Fixture placement does not relax production exclusion guards or the 8/10/20/45-second
shutdown, startup and browser-case budgets.

## Browser credential semantics

Owner confirmation uses the actual account password and `autocomplete="current-password"`.
The archive passphrase is an existing decryption secret, not an account credential or a new
password. The Owner approved one element-scoped `autocomplete-password` validation exception
for `#restore-passphrase`, retaining password masking and `autocomplete="off"`. A regression must
restrict that exception to this exact field and prove credential fields remain checked; no global
or file-wide rule override is authorized. Browsers may ignore autocomplete hints, so request-local
clearing and draft/storage exclusions remain the enforced privacy boundaries.

## Required evidence

Generated authenticated routes/browser journey K1/R1/A, original state unavailable recovery, K2/R2/B,
wrong pairing, restart/replay/loss, authority/limiter/unsafe-root/fault/secret-canary negatives and
independent expected content. Focused runner uses pinned Node 22.22.1 and Jest/Vitest/Playwright
from an explicitly identified dependency tree; borrowed focused proof is not full-gate acceptance.
Read-only independent security/correctness and rendered phone/tablet/desktop accessibility reviews
must close before the reproducible uncommitted construction checkpoint.

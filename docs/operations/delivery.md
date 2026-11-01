# Repository-owned delivery

Use `npm run delivery -- --help` for the executable command and input schemas. Commands emit one JSON
result; nonzero exit is refusal, not success with a warning. This interface composes the existing
local coordinator and release/Compose policies; it does not introduce hosted test execution.

## Boundaries

- `doctor` inspects without installing or repairing. `setup` is explicit, pinned, worktree-private
  provisioning, not a host installer. No `sudo`, global configuration or dependency upgrades.
- Validation uses the existing exact full gate and receipt authority. Focused tests remain diagnostic.
- Source operations are explicit: inspect, validate, push, PR and merge are separate actions. An
  inspection pin is identity data, not permission or evidence that tests/review passed.
- Internal deployment updates an already available immutable image only. Publication, signing,
  external distribution, migrations, data repair and hardware/provider activation remain separately
  authorized. A successful merge does not authorize deployment or establish Owner acceptance.
- This private repository currently lacks available server-side branch protection on its GitHub
  plan. Operator assurance must be identified honestly; the tool does not modify billing/visibility,
  protection or required checks. Unknown/inaccessible checks are not passing checks.

## Setup once; diagnose before expensive work

```sh
npm run delivery -- doctor --scratch-parent /absolute/private/scratch
npm run delivery -- setup --node-distribution /absolute/path/node-v22.22.1-linux-x64.tar.xz
```

Supply `--shellcheck` and `--hadolint` only when the corresponding trusted system tool is absent;
see [qualified toolset preparation](../agent/validation-evidence.md#controlled-toolset-explicit-preparation-bounded-platform).
Setup uses `077` only in its child; ordinary tests retain their documented mask. Existing/incomplete
toolsets refuse implicit replacement: use the documented explicit retirement path and preserve its
evidence. Do not delete locks or change dependency permissions to make readiness pass.

Preparation compiles installed Python source without importing arbitrary package hooks and captures
identical qualified inputs before publishing readiness. All optimization variants remain
fingerprinted. Doctor's toolset resolution is read-only; direct browser probes must not contaminate
the qualified HOME. Use existing isolated test/preview commands, not the qualified HOME as a shell.
GitHub CLI discovery checks trusted fixed system locations, including the root-owned snap alias;
it does not execute an inherited PATH shim. Doctor reports absence or unsafe provenance before
source delivery, and the selected executable is rechecked before launch.

## Final candidate and reusable acceptance

The [diagnostic and source-handoff contract](../features/delivery-diagnostics.md) specifies admitted
review assertions, verification-only interruption, read-only gate/readiness/impact reports and private
artifact scaffolding. These tools never grant repair, recovery or deployment authority.

For production-shaped diagnostics before the final gate, use:

```sh
npm run delivery -- preflight --scratch-parent /absolute/private/scratch
```

Preflight runs a fixed selected-test profile in a controlled candidate snapshot with expanded Babel
instrumentation. It neither provisions tools nor publishes acceptance. Existing full-gate receipts,
coverage reports and coverage locks are preserved on success, failure and cancellation. A successful
diagnostic does not establish full-suite coverage or replace `validate`.

Finish implementation, required tests, tracker/index metadata and generated artifacts before the
full gate. Stage the complete intended candidate. Review the cumulative diff, then:

```sh
npm run delivery -- validate --scratch-parent /absolute/private/scratch
```

The command waits for terminal completion. Starting a process or receiving a specialist completion
message is not acceptance. Only the coordinator's successful receipt for the exact candidate counts.
Unchanged candidate commits and push can reuse that receipt within its machine/boot/time bounds;
changes to source, dependencies, policy, toolchain, environment or comparison base invalidate it.
Component drift diagnostics identify the changed class without exposing raw environment values.
Never fix a mismatch by editing a receipt, skipping a check or pretending focused coverage is full.

## Source handoff

Create a caller-owned mode-0700 artifact directory. Rich inputs are bounded, caller-owned,
mode-0600 regular non-symlink files with canonical absolute paths. Keep review and approval evidence
private unless explicitly sanitized for publication.

```sh
npm run delivery -- source inspect --output /absolute/private/pin.json
npm run delivery -- source push --pin /absolute/private/pin.json
npm run delivery -- source pr --pin /absolute/private/pin.json \
  --title-file /absolute/private/title.txt --body-file /absolute/private/body.md
npm run delivery -- source merge --pin /absolute/private/pin.json --number 123
```

Inspection pins repository, head/tree, branch and remote base. Push/PR/merge revalidate acceptance
against that exact remote base, not only a stale local comparison ref. Only the coordinator's
supported `master` comparison base is accepted. Refresh the local comparison ref, review and gate
again when base movement changes acceptance; do not overwrite an old pin to force reuse.

Merge requires independent exact-head review and current checks. Where server enforcement is
unavailable, the explicit Owner acknowledgment declares the exact assurance boundary and required
contexts; it is not independent review. Locally attested independent review is a separately selected
policy, not a fabricated GitHub approval, and never displaces actual mandatory GitHub approvals,
CODEOWNERS or checks. Consult command help for the supported evidence input rather than supplying
`reviewed:true` or attributing an Owner assertion to another reviewer.

Select the approved local policy explicitly with `--review-policy local-independent-v1
--local-review /absolute/private/local-review.json`, together with `--owner-ack`. The descriptor
binds a retained terminal reviewer report's exact hash, identity and session to the repository,
head/tree/base and receipt fingerprint/run. The reviewer must differ from the author and operator.
This is Owner-attested provenance, not cryptographic reviewer authentication. An unknown-policy
assurance is short-lived and never discards returned requirements from classic protection or rulesets.

Merge uses expected-head matching and verifies the resulting commit/tree/base. Without server-side
enforcement, concurrent base movement remains an operator boundary. If output includes
`merged:true` and `releaseHandoffBlocked:true`, merge occurred but release handoff is refused. Do not
retry merge; inspect the resulting commit and establish exact reviewed acceptance for that result.

## Interrupted source operations

Source mutations retain durable intent before a remote write. The private default store is under
the repository's Git common directory, so records survive feature-worktree deletion. An explicit
`--state-dir /absolute/private/state` selects external storage; common-directory coordination still
prevents another worktree, operation ID or storage directory from bypassing unfinished intent.
Retain external storage with the repository. Do not edit records, remove reservations or delete
unknown operations to make a command proceed.

```sh
npm run delivery -- source status --cwd /absolute/path/main-checkout
npm run delivery -- source reconcile --operation-id OPERATION_ID \
  --cwd /absolute/path/main-checkout
```

Both commands are read-only: no journal initialization, observation persistence, lock repair,
remote writes or receipt publication. They do not require the old feature checkout, pin file or
unexpired receipt. Reconciliation distinguishes historical merge proof from matching desired state;
a matching pushed ref or PR does not attribute that effect to an interrupted request. Missing refs,
HTTP errors and lost responses are inconclusive, not proof that nothing happened. Historical records
never grant fresh acceptance, mutation, release or deployment authority.

Commands remain foreground and cancellable. Supervision covers admitted detached snapshot groups,
including those launched through Git's pre-push hook. Cancellation stops owned local execution; it
does not roll back a remote request. Missing termination evidence remains uncertain. Simultaneously
killing every supervising process is not an orphan-free containment guarantee.
Tiny ephemeral control sockets use a fresh private directory under validated root-owned `/tmp`
because Unix socket names cannot accommodate arbitrarily long checkout-local paths. Snapshot data,
test scratch and coverage remain in the controlled scratch directories; read-only commands create
no control directory or socket.

After an interrupted merge, a **new** authorized mutating command may explicitly name
`--after-operation OPERATION_ID`. Admission requires fresh successor acceptance and applicable
review/policy checks, fresh exact historical merge proof, and confirmed termination of the prior
owner and its registered groups. An immutable handoff and atomic reservation transfer preserve the
old unknown record unchanged. This is not retrying the old operation or unlocking from a saved
reconciliation report. Ambiguous push/PR outcomes, stale authorization and unknown cleanup remain
blocked; there is no force-clear or implicit replay.

## Internal image-only update

Use the existing [reservation and publication tooling](../release-distribution.md#4-internal-and-offline-delivery-lanes)
to establish a fresh immutable release identity. These commands do not grant publication authority,
silently pull unavailable images or build an application from a dirty checkout.

Read-only published-identity planning is available through:

```sh
npm run delivery -- release plan --request /absolute/private/release-request.json
```

The request is `{version,expectedDigest,revision,platform}`. It verifies the checked-out reservation,
locally known merged-source ancestry, both registry namespaces and immutable platform metadata using
the existing verifiers. This does not fetch a newer remote-tracking ref, establish source review or
gate acceptance, reserve/publish an image, or grant deployment authority. The result explicitly
returns `publicationAuthorization:false` and `deploymentAuthorization:false`.

```sh
npm run delivery -- deploy plan --request /absolute/private/request.json
npm run delivery -- deploy approve --plan /absolute/private/binding.json \
  --owner-ack /absolute/private/approval-request.json
npm run delivery -- deploy apply --plan /absolute/private/binding.json \
  --approval /absolute/private/approval.json
npm run delivery -- deploy verify --plan /absolute/private/binding.json
```

The binding contains `stateDir` and the returned `planHash`; retain it with the plan, exact review,
approval and operation evidence. The request explicitly identifies canonical installation, external
private state directory, Docker context/project, closed ordered Compose profile, version endpoint
and target index/platform/version/revision/format. Keep state outside all real bind-mounted data.
See executable help for exact JSON schemas; unknown keys/flags fail before execution.

Planning binds the daemon, profile and implementation, source/candidate environment and renders,
platform index/manifest/config identities, runtime envelope and positive source/target compatibility.
Unknown, migration-required, incompatible or pending installation state refuses an image-only
operation. Compatibility probes mount keeper data read-only with no network, no capabilities and
no writable root filesystem. Matching data-format labels alone is not proof of compatibility.

### Mutable data mounts and protected paths

Shared app/media data may use group/world-write modes or POSIX ACLs for real writers. This does not
weaken installation, code/config, private-state, review or rollback guards, and never authorizes
chmod/chown of live data. The typed boundary derives only from the validated closed Compose bind
set and existing optional recovery policy. It binds canonical roots and every ancestor, lossless
decimal device/inode identity, UID/GID, mode/special bits, and separate access/default ACL state.
Only verified `ENODATA` is absence; unsupported/denied or incomplete capture fails closed. Child
contents, names, sizes and volatile timestamps are not evidence inputs.

A fixed, isolated stdlib Python collector uses no-follow directory FDs and its own pinned proc-fd
alias. Running-container root objects must agree with host evidence; path strings alone are
insufficient. Helper execution clears inherited loader/configuration environment without altering
the app's declared environment. Data cannot contain or physically alias protected paths; private
state stays outside data in both directions. Legitimate data subdirectories under installation are
not broadly rejected.

The original expected boundary is checked at plan retention, approval, after long compatibility
work before consuming authority, immediately before environment replacement/start, and before
terminal journal success. Verification and authorized rollback/resume never rebaseline changed
ACLs or directories. Metadata/separation errors are non-retryable. Known-stopped recovery observes
identity without claiming mounted-root verification; an authorized restart must measure roots
before success. Legacy plans acquire no permissive defaults; failed journals/spent approvals remain.

Snapshots stay private; CLI summaries expose finite roles/count/hash. ACL hashes are drift evidence,
not anonymization. Checks assume a trusted host account, root, engine and writers; they do not make
Docker pathname resolution atomic or defeat ABA/inode reuse/privileged interference. Disposable
engine acceptance uses synthetic resources only, never production data.

Candidate bytes feed both Compose interpolation and service `env_file`; the actual activated render
must match before start. Apply changes only the image reference, preserves all other environment
bytes and executes only the selected app with `--no-build --no-deps`. A consumed approval and durable
intent precede mutation; missing health/version/identity/envelope evidence is not success.

Deployment approval requires Owner and independent reviewer names/session IDs plus a retained
private review file and its SHA-256. The completed report binds scope, plan and implementation
identity and includes the actual terminal approval narrative. Caller assertions are recorded as
operator-attested provenance, not cryptographic reviewer authentication. Use executable help for
the exact report schema; two different names and `attested:true` alone are insufficient.

Execution uses fixed system Docker/curl paths and binds the selected plugin/config bytes. This
still trusts the operator's account, Docker daemon and admitted host configuration; it is not a
sandbox against the same privileged account. Tool/plugin/config drift requires a new reviewed plan,
not manual editing of an old plan or approval.

Verification never starts or restarts anything. It distinguishes index, selected platform manifest
and config digest across Docker image stores, checking health, API identity, non-root user, mounts,
ports and network MTU. Health waiting derives from the configured healthcheck rather than an
optimistic fixed short timeout.

## Interruption and recovery

Retain failed journals and backups. Never automatically repeat apply, steal an unknown crash lock,
rewrite failure as success or claim that restoring `.env` rolled back a running image.

`deploy recover --mode verify` is read-only; `--mode reconcile` records fresh verification without
restarting. Rollback requires separately scoped authorization plus a fresh proof that the prior
image remains compatible after candidate execution. Unknown compatibility refuses rollback. Resolve
an abandoned lock only after independently proving its owner terminated; preserve evidence and
follow the operation's safe recovery boundary rather than deleting files until a command runs.

For an interrupted environment replacement or rollback, use a fresh observation-bound approval
with scope `image-resume-target` or `image-resume-source`, then `deploy recover --mode resume-target`
or `--mode resume-source` with its approval descriptor. The tool checks the exact environment,
runtime, journal and compatibility observations before changing anything; stale observations refuse
recovery. Original apply authorization remains spent. `runtimeStarted` reports whether recovery had
to start the desired image. Unknown journal schemas/phases are unresolved, not verified success.

## Evidence limits and acceptance

Ordinary tests use synthetic filesystem/process/remote inputs and real Compose rendering, not live
registry writes or installation actions. An opt-in disposable-engine rehearsal is separate evidence,
uses only labeled synthetic resources, and must not be mistaken for qualification of real keeper
data. Physical browser/Owner acceptance remains separate from deployment verification.

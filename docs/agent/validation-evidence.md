# Validation evidence and exact candidates

This guide explains what counts as proof that a change is safe to merge and release, and where the
detailed contracts for the local validation tooling live. Read this overview first; the sections
below are reference detail.

## Overview: what each kind of check proves

- **Full gate.** `npm run ci:all` is the complete pre-merge gate, and strict pushes use the same
  coordinator. It runs every blocking structure, lint, Node, frontend, Python, browser and visual
  command. Advisory public PR feedback never replaces this pre-merge check.
- **Receipt.** A successful full run leaves a private local receipt. It is reusable only for the
  same candidate (tracked bytes, installed dependencies, toolchain, gate policy and comparison
  base), on the same machine and boot, for at most 24 hours. A receipt never covers ignored local
  files, live animal-care data or deployment state. Missing or stale evidence means a fresh run.
  `--force` requests a fresh run; it never bypasses a failing check.
- **Focused versus complete checks.** A focused Jest file, a single `npm run` stage or the fast
  commit checks are diagnostic. They are the right first step while working, but they never
  establish a full-gate receipt, and borrowed dependencies cannot be promoted to full proof.
- **Current qualification.** The controlled toolset is qualified for Linux x86_64 with glibc, Node
  22.22.1 and CPython 3.14. It is not a promise for macOS, Windows, musl, ARM or other Python
  versions. Preparation is explicit and separate; the gate never installs missing inputs.
- **Local, hosted and deployed evidence are separate.** Local evidence is the receipt above.
  Hosted PR feedback runs a canonical structure/lint/frontend subset on ephemeral read-only runners;
  pinned actions have no private access. Manual receipt verification proves owner-reported consistency,
  not independent execution. Deployed
  evidence is health, version and data checks on a running install, and is needed only when
  runtime behavior changes. Tooling-only or documentation-only work needs no application restart.
  None of these substitutes for another, and no gate or threshold is waived.

## Local validation consolidation status (EX-02)

**EX-02 delivered and locally verified.** The merged implementation passed full local validation,
receipt reuse and real hook enforcement. The owner accepted local evidence specifically for EX-02
given Actions budget; the hosted run was cancelled, not passed. This is not a global CI waiver.
This guide describes the delivered hook/coverage contract, not permission to skip gates or a
general performance claim. Current evidence and remaining documentation closeout belong in
the [Ecdysis tracker](../projects/project-ecdysis.md#ex-02-validation-consolidation--delivered-and-locally-verified).

## One Node corpus, explicit risk-based coverage contracts

`npm test` and the compatibility alias `npm run test:coverage:js` invoke
`scripts/local-ci/node-tests.js`. The wrapper runs one Jest test process with expanded coverage
and a separate `--showConfig` query that executes no tests. It evaluates overlapping aggregates
from the same fresh Istanbul map, rather than using Jest path-threshold subtraction:

| Aggregate | Sources | Statements | Branches | Functions | Lines |
| --- | --- | --- | --- | --- | --- |
| Backend core | All routes and core `lib/**`, excluding reviewed glue | 95% | 95% | 95% | 95% |
| Reviewed glue | `lib/runtime-context.js` only; unknown wiring stays strict | 98% | 95% | 98% | 98% |
| Expanded Node | `server.js`, `lib/**/*.js`, `routes/**/*.js`, `scripts/**/*.js` | 90% | 85% | 90% | 90% |

These are the current minimums; authorization-bearing composition remains backend core. Inventory follows
normalized Jest configuration; missing eligible coverage entries fail rather than disappearing
from the denominator. Zero-hit eligible entries still count. No new blanket ignores are allowed.
Focused wrapper arguments do not publish full-run evidence; a Node report is never a full-gate
receipt. Report locking prevents concurrent publication from masquerading as one successful run.

The integrated manifest removes repeated wiring, vision-contract, backup/restore, Arcadia, and
expanded-coverage Jest invocations already covered by the full corpus. Their tests and focused
package commands remain available for diagnosis and behavioral acceptance. Corpus assertions
guard that inclusion; passing a focused subset alone cannot authorize full-gate reuse.

Frontend build/bundle/Vitest, sensor Python, the single vision pytest invocation and import smoke,
all linters/structural checks, and browser journeys remain required. Every manifest visual command
is **blocking locally**; hosted verification never repeats it. The historical visual burn-in warning
posture is not a waiver. Parity checks the local manifest and recursively closed receipt-only
workflow and advisory public feedback policies. Worker counts/configurations are explicit per suite, not omitted validation.

## Fast commit checks do not confer product acceptance

The fail-fast pre-commit hook calls `runCommitChecks({cwd})`: staged whitespace validation,
staged project documentation, design review, and baseline freeze. Known Node checker entry points
are invoked directly, not through npm's configurable script shell. Unstaged or untracked relevant
read inputs, including project `.npmrc`, are rejected rather than validating different worktree
content. This boundary preserves unrelated partial staging; the full candidate boundary does not.

Hook shells remove inherited Node preload options before starting Node. Context subprocesses use
an explicit environment allowlist, not inherited npm/Git/loader overrides. No user/global config
is edited, and no raw environment dump belongs in evidence. `DESIGN_REVIEWED=1` remains an explicit
design-guide review assertion, never a bypass for design violations or full-gate acceptance.

## Push checks bind actual outgoing objects and histories

Pre-push reads Git's stdin ref updates, not an assumed HEAD. Deletion-only pushes have no product
candidate and do not run the product gate; malformed/empty input and unsupported non-commit
objects fail closed. Annotated tags are peeled to commits. Distinct outgoing trees must be pushed
separately. A non-HEAD outgoing commit is allowed only when its tree matches the complete index
and working candidate. No stash, checkout, or user-edit discard makes that comparison pass.

`runCommitChecks({cwd, contexts})` uses explicit per-ref records:
`{commit, base, comparisonBase, remoteRef}`. The three object identifiers are pinned commit OIDs.
Existing refs use the exact remote old commit as `base`, including forced updates. New refs use
the unique merge-base of the outgoing commit and pinned `origin/master`; missing old objects,
missing comparison refs, unrelated histories, or ambiguous merge-bases refuse validation.

Every ref gets fresh context checks even if other refs share its tree or a full-gate receipt is
reusable. Whitespace/design changes compare `base` to the outgoing commit; content and project
docs are read from that commit. Baselines compare against both `base` and `comparisonBase`.
An empty staged diff after committing is not evidence that these checks are unnecessary.

Ordinary non-master branch pushes run `structure lint` after these checks. Before and after,
the outgoing tree must match the index and working bytes and the pinned base must still match.
These diagnostics never grant or revoke receipt authority. For strict pushes the hook uses
`ensureFullGate({cwd, force:false})` with fresh context validation. The hook requires
`success:true` and matching `candidateTree`, and compares captured candidate identity again after
validation. `captureCandidate({cwd})` supplies `candidateTree` and `fingerprint`; coordinator
internals and the serialized receipt schema remain subject to isolation/security review.

## Controlled toolset: explicit preparation, bounded platform

The implemented profile is **Linux x86_64 with glibc, Node 22.22.1 and non-free-threaded
CPython 3.14**. It is not a general Linux, macOS, Windows, musl, ARM or alternate-Python promise.
Public Playwright probes must resolve the three supported Chromium/headless-shell/FFmpeg layouts.
Preparation is separate from validation; the full gate never silently installs missing inputs:

### Preparation preflight

- Verify the pinned Node archive and required system tools before starting. If ShellCheck or
  Hadolint is absent from the controlled search path, supply verified binaries through the
  supported explicit-tool options below.
- Prepare with command-scoped `umask 077`. A permissive inherited mask can create group-writable
  dependency payloads that fail native-input verification.
- Validate with command-scoped `umask 022`, not the preparation mask. Security tests deliberately
  create exposed files/directories; `077` changes those fixtures and can invalidate their
  assertions. Existing private toolset permissions remain unchanged.
- Preparation can exceed two minutes. For agent execution, use a background command without a
  short overall timeout and wait for its completion event rather than polling or restarting it.
- After interruption, preserve diagnostics and inspect lock ownership and active consumers.
  Follow the recovery boundaries and [retirement rules](#explicit-retirement-and-re-preparation)
  below; do not blindly retry, delete locks, or change installed payload permissions.

Prepare the private toolset:

```sh
(umask 077; node scripts/local-ci/toolset-prepare.js \
  --node-distribution /absolute/path/node-v22.22.1-linux-x64.tar.xz)
```

Run validation using an existing private, disk-backed scratch directory outside the checkout:

```sh
(umask 022; npm run ci:all \
  -- --scratch-parent /absolute/private/disk-backed/scratch)
```

Optional `--shellcheck /absolute/path/shellcheck` and `--hadolint /absolute/path/hadolint` are
permitted only when the corresponding trusted system tool is absent. Supplied files must be
caller-owned, canonical, executable Linux x64 ELF files without group/world write permission.
They are copied privately and pinned by size/hash; these flags are not general PATH overrides.
Other system prerequisites, including Git, Python, tar/xz, readelf, ldconfig and Docker CLI,
must already be available. The full gate needs a regular root-owned Docker CLI at
`/usr/bin/docker` and a trusted system-wide Compose plugin for daemon-free config renders.
Run `npm run delivery -- doctor` to check these and Git/hook readiness before validation.
No application container action is part of toolset preparation.

The default root is Git's worktree-private `ex02-toolset` path. It must be canonical, caller-owned
and mode 0700. Preparation verifies the owned Node archive against official TLS-fetched SHASUMS
(not an independently verified signature), bootstraps pinned Python wheels, installs requirements
and Node dependencies with normal native lifecycle behavior, and installs Chromium explicitly.
Concurrent/incomplete or already provisioned roots refuse replacement. There is no CLI tool-root
override or automatic recovery/deletion; inspect ownership and active consumers before recovery.

### Native payload classification

The Linux x64 native profile classifies five RECORD-owned Adafruit-Blinka 9.2.0
GPIO helpers (meson_g12_common `libgpiod_pulsein`, a311d and bcm283x `libgpiod_pulsein64` and
`libgpiod_pulsein`) as non-runtime hardware payloads. Their bytes, modes and distribution metadata
remain fingerprinted; a native dependency requiring one fails with `NATIVE_REQUIRED_PAYLOAD_CONFLICT`.
Sensor acquisition tests assert mocked hardware imports. Hardware adapter execution or emulation
is not validated by this profile; foreign architecture does not imply unexecutable (binfmt/QEMU
may be enabled). Additionally, exact versioned prebuild paths for bare-fs 4.7.3, bare-os 3.9.3
and bare-url 2.4.5 classify Android ia32/x64/arm/arm64 and Linux arm64 as non-host payloads.
Package manifests, lock identities and the tar-stream 3.2.0 Node-default `fs`/Bare `bare-fs`
selector are checked; Bare bindings use `require.addon()`, not Node's addon loader. Linux x64
prebuilds still undergo native closure checks. All package bytes/selectors remain fingerprinted.
Android x64 is not treated as Linux merely because its ELF machine is x86-64. Unknown artifacts,
changed selectors and required runtime edges to payloads fail closed; no architecture-wide
exemption or hardware/emulation assurance is implied.

The glibc profile also retains eight unselected musl alternatives as fingerprinted payloads:
rolldown binding 1.4.0, Lightning CSS 1.33.0, UnRS resolver 1.13.0, Parcel watcher 2.6.0, Oxc
parser 0.152.0 and 0.161.0, Oxc resolver 11.25.0 and resvg-js 2.6.2. Exact package paths/lock identities, reviewed selector
hashes, available GNU siblings, controlled Node glibc reporting and the inspected system ldd
selector bytes are checked. Static pins live in branch data `toolset-native-musl-pins.json`,
validated and hashed by `toolset-native.js` against strict schema and lock/selector integrity,
not coordinator byte-parity. No musl loader or native dependency failure is waived; a required
edge to a payload fails, while GNU/native libraries retain strict closure validation.
The exact root-owned CPython 3.14 x64 `config-3.14-x86_64-linux-gnu/python.o` is a
fingerprinted relocatable build object, not a loadable runtime seed. Unknown build objects are
not exempted; its declared ELF identity and protected ancestry are checked.

### Explicit retirement and re-preparation

When candidate package/lock inputs change, run `node scripts/local-ci/toolset-prepare.js --retire`
from the worktree root, then run ordinary preparation with the verified Node archive and any
required `--shellcheck`/`--hadolint` inputs. Retirement has no root/path override. It acquires the
same worktree full-gate exclusion directory before claiming the preparation lock. Existing gate
or preparation locks, including unknown/stale owners, block retirement; no owner is reclaimed.
Normal fixed-root preparation shares this exclusion.

Retirement atomically renames the installation to a unique Git-metadata
`ex02-toolset-retired-<uuid>` sibling, preserving diagnostics rather than deleting tools. It
invalidates the private current acceptance receipt under the shared lock; interrupted retirement
may cost a fresh run but cannot retain acceptance for removed tools. Unlocked incomplete tools
can be retired too. Unsafe root ownership/modes/symlinks and malformed manifests fail closed.
Retired copies consume disk until an owner inspects and removes an exact retired sibling after
confirming no consumers. There is no automatic pruning, stale-lock bypass or generation cache.

### Authoritative input manifest and API

`resolveGateToolset({cwd})` returns `toolchainDigest`, `dependencyDigest`, `dependencyRoot`,
`accounting: {files, bytes}`, `environment`, `nativeClassification`, and `execution` paths for
`node`, `npm`, `npx`, `python`, `git`, `ruff`, `yamllint`, `shellcheck`, `hadolint`, `docker`,
`browserRoot` and `launcherDir`. Root/path injections are internal test/programmatic seams, not
receipt bypasses. The source manifest is exactly `package.json`, `package-lock.json`,
`.husky/install.mjs`, `sensors/requirements.txt`, `sensors/requirements-test.txt` and
`vision/requirements.txt`; changed manifest bytes require explicit preparation.

`toolchain-inputs.js`, `python-startup-policy.js` and `toolset-native.js` declare the runtime:

- Prepared Node tree (excluding only `share/doc` and `share/man`), launchers, Node dependencies,
  tool declarations/binaries, empty private npm configs, HOME config/data/cache and Python inventory.
- Private venv, pinned wheel archives/constraints, admitted system stdlib/dynamic modules and
  optional stdlib zip paths. External system site/dist-packages are excluded, not inherited.
- Exact pinned pip/setuptools/coverage/pytest-cov wheel members and narrowly admitted startup hooks;
  unknown executable `.pth`, import shadows, external paths and unreviewed hooks fail closed.
  The exact distro Apport stub is admitted only with its imported hook absent. Conventional
  `lib64 -> lib` is supported; arbitrary site-package aliases are not.
- Selected browser trees including completion markers; fonts/fontconfig, loader/NSS/OpenSSL
  configuration and supported runtime directories; inspected GNU ldd selector and detect-libc
  bytes; trusted system tools and discovered native library closure. The payload classifications
  above retain all bytes and never waive a required runtime edge.

The shared `input-fingerprint` algorithm reads runtime bytes, modes and symlink edges in filesystem
order within explicit canonical root unions. Required missing/dangling/escaping inputs fail.
Capture is bounded to 100,000 entries, 4 GiB content and 40 symlink traversals; unsupported layouts
fail rather than truncate. This is not an unrestricted hash of the developer's host filesystem.

## Full-gate evidence boundary under integration review

`npm run ci:all` and strict pre-push use the same coordinator. Pre-merge full-gate acceptance is still
mandatory; reuse means verifying prior exact acceptance, not removing assurance. Use
`npm run ci:all -- --force` to request a fresh full run, never to bypass a failing check. Focused
stage commands are diagnostic and do not establish a full-gate receipt. The manifest remains the
command source of truth; the historical A2-03 bootstrap/preflight design remains in
[Project Amora 2.0](../projects/project-amora-2.md).

That diagnostic interface exposes `structure|lint|node|frontend|python|browser|visual` stages,
verifies prerequisite tools by default, and historically permits `--bootstrap` to install Node/
Python dependencies and Playwright browsers; external lint tools remain manual prerequisites.
Provisioning is not test acceptance. Diagnostic per-command scratch is checkout-local; the full
gate's outer snapshot must instead be external to the origin and its npm dependency ancestors.

In the full-gate snapshot, structure and lint must pass before Node, frontend and Python run in
parallel. Reports liveness waits for those lanes' other work to finish. Smoke runs next, followed
by three concurrent browser journeys with separate output directories and command-prefixed logs.
Visual commands run concurrently after browser passes, with isolated servers, outputs and `TMPDIR`.
A failed stage finishes its own summary; other lanes start no further commands and subsequent stages
are skipped. On any unexpected internal runner failure, the detached snapshot runner terminates its
entire process group with SIGKILL to prevent orphaned sibling commands from outliving the run.
Diagnostic partial runs intentionally bypass lane concurrency, retaining synchronous stage execution.

The receipt represents one successful local full run, on the same machine and boot, valid for at
most 24 hours. Reuse binds actual tracked bytes, modes and symlink identity, installed dependency
content, toolchain, controlled environment, gate policy and comparison base—not only HEAD,
timestamps, version labels or a reported coverage percentage. No per-stage cache, arbitrary
receipt override, or environment authorization bypass is part of this policy. Missing, stale or
unverifiable evidence requires fresh validation. Interrupted verification grants no acceptance but
preserves historical receipt bytes for fresh rechecking; drift, forced replacement and new-run
preparation revoke acceptance before execution, and failure cannot restore it. See the
[delivery diagnostics contract](../features/delivery-diagnostics.md). Unsafe candidates may be refused.
Committing an identical staged tree does not invalidate reuse merely by changing HEAD metadata;
changing the pinned `origin/master` comparison base does. Fresh outgoing context checks still run.

Snapshot execution must isolate the candidate from working edits. Partial staging, dirty tracked
files (including tracked `.opencode/.gitignore`), and untracked candidate sources refuse the full
gate. Ignored outputs are not candidate inputs, are absent from the intended snapshot, and are
**not certified as tested**. A receipt covers the captured candidate and controlled execution,
not arbitrary local generated files, live animal-care records, or deployment state.

The snapshot is a private standalone Git repository with a self-contained object pack, no shared
alternates/config/refs, and HEAD pinned to the comparison base. It copies the prepared
`dependencyRoot`, never origin `node_modules`, and checks the same logical `node-dependencies`
fingerprint before/after copying and execution. Receipt inspection uses candidate Git-object
manifest/runner bytes in a fresh tiny process without copying the whole dependency tree.

Default outer scratch uses the OS temporary directory and a random 0700 child. For a reviewed
disk-backed location, use `npm run ci:all -- --scratch-parent /absolute/private/scratch`.
The parent must exist, be canonical, lie outside origin/toolset/`.slim`, have safe ancestry and
no ancestor `node_modules`. Low space fails actionably; no shared data is erased. This option
changes storage location, not candidate identity or acceptance policy. Per-run HOME/XDG, distinct
empty npm configs/cache and Python pycache live outside fingerprinted toolset inputs; stage temp
and sensor scratch remain in the private checkout. Playwright's browser root is explicit and
`CI=1` prevents reuse of an unrelated running test server.

The previously identified PATH/import interfaces are now reconciled in source: snapshot PATH
explicitly admits the prepared `venv/bin`, and generated Python launchers validate a private
`python-source.json` selected by `EX02_PYTHON_SNAPSHOT`. They check private ownership, canonical
snapshot paths and candidate identity before adding the bound checkout import root. Inherited
PYTHONPATH is still cleared; it is not an authorization mechanism. The ordinary launcher branch
retains isolated interpreter behavior, including the yamllint dependency module. These interfaces
passed an intermediate integrated run; final review still applies to subsequent edits. End checks detect persistent
input changes, not hostile mutate-and-restore execution; this is not a sandbox.

The latest diagnostic capture completed in **31.757 seconds**: **39,446 logical files**,
**2,166,308,835 unique content bytes**, **27 classified payloads** and **430 runtime seeds**.
Every runtime dependency/interpreter edge is checked as supported x64 ELF. This diagnostic did
not publish prepared readiness or a full-gate receipt; it is not a reuse timing or savings claim.

Vite/Jiti cache isolation was resolved for the intermediate candidate: generated validation caches
must not mutate fingerprinted dependency inputs or draw acceptance from uncontrolled cached code.
The passing run included post-run source/dependency integrity checks. Bounded per-command browser/
visual diagnostic retention is now implemented, independently focused-tested (60 tests) and reviewed
with approval. After each command, artifacts are captured under
`.local-ci-tmp/gate-browser-evidence/<command-id>` before later Playwright commands clear output.
The cumulative 4,096-entry/256-MiB budget and final aggregate limits are unchanged. The delivered
candidate subsequently passed full-gate/reuse validation and final review of retained artifacts;
the earlier intermediate-tree run alone did not certify this later correction. New closeout
documentation still requires its own validation rather than inheriting that receipt.
The tracker records exact candidate identity, timings, historical comparison caveats and remaining
acceptance; logs and diagnostic artifacts alone never substitute for coordinator acceptance.

### Validation checkouts and evidence limits

Use a clean validation checkout under a private, disk-backed external worktree root. Jest's `.slim`
patterns are root-relative so the parent checkout does not crawl historical nested worktrees or
duplicate package metadata, without self-excluding a checkout whose ancestor path contains
`.slim/worktrees/`. Nested lanes remain unsupported for authoritative agent validation; existing
lanes stay with their owners rather than being migrated automatically. A shared clone can inherit
stale refs/remote settings: select the authoritative upstream, fetch, and verify the exact base.
Do not silently omit tracked user edits from candidate identity. Preserve them in the user's
checkout and have the integration owner validate the intended source elsewhere.

The earlier focused-lane recipe used a shared `node_modules` symlink. That is not authoritative
snapshot/dependency-isolation evidence for EX-02: use coordinator-approved dependency provisioning,
and establish its actual content identity. A focused run with borrowed dependencies cannot be
promoted to full candidate proof without the full boundary checks.

Independent hosted CI, review, exact merged-tree verification, release artifact checks, rollback
requirements, and applicable deployment checks remain. No threshold reduction or gate waiver is
authorized. Record actual wall time and source/dependency/toolchain identity for comparisons;
do not infer savings from duplicate command counts or historical timings on unidentified inputs.
For this tooling-only milestone no application deployment or restart is necessary absent an actual
runtime change; retaining those independent checks does not justify manufacturing a deployment.

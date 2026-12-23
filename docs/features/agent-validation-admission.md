# Optional developer validation queue

AE-02 is a probe-only qualification of stock Dagu (currently pinned to v2.31.1 on Linux x86-64). It does not queue `ci:all`,
pre-push, Node coverage, or toolset operations. Native [local testing](../operations/testing.md)
does not require Dagu. No application, CI workflow, service installation, or contributor setup
changes are part of this work. Do not start a profile on the shared validation host without
separate authorization.

Use the official Linux binary from the [v2.31.1 release](https://github.com/dagucloud/dagu/releases/tag/v2.31.1)
in a disposable trial. Verify its release checksum and build attestation before execution.
The trial uses private loopback, process, and `/tmp` namespaces so it cannot take the shared
host's lease. No other machine needs to mirror this setup.

## What to expect in a disposable profile

The profile lives at `<git-common>/ae02-dagu-v1/profile/`. Its owner-only `profile.json` binds
the verified binary digest, loopback port, disposable Basic Auth credentials, and one canonical
worker checkout belonging to that Git common directory. Use the repository's `profile.js`
templates for `config.yaml`, `base.yaml`, and `dags/probe.yaml`. The sole workflow is pinned to
that checkout; neither the submitter nor Dagu parameters can select a command. The adapter
confirms an exact run ID through the local Dagu CLI, without sending browser credentials.
The worker checkout and its parent directories must pass ownership and writability checks.

Run the commands from either linked worktree of the same disposable repository.

```sh
node scripts/local-ci/ae02/cli.js help
node scripts/local-ci/ae02/cli.js submit
node scripts/local-ci/ae02/cli.js status --json
node scripts/local-ci/ae02/cli.js wait REQUEST_ID
node scripts/local-ci/ae02/cli.js cancel REQUEST_ID
```

`submit --wait` combines submission and observation. `wait` never submits; save the ID so
another terminal or session can reattach. The two-hour latest-start deadline is not a runner
timeout. Losing the watcher does not cancel this synthetic probe. No successful probe publishes
a full-gate receipt or grants acceptance.

Dagu holds the dispatch queue. Gaia stores private, bounded request records under the Git common
directory and enforces capacity one, cancellation versus start, and no admission past an older
unresolved request. A later dispatch refuses rather than waiting in the only Dagu slot. The
probe uses the existing native host lease with no alternate production lease path. If native CI
takes the lease during acquisition, a positively observed owner restarts the readiness wait
without resubmitting. Expired confirmed waiters cannot block a successor, even if nobody is
watching them. Ambiguous submissions and running work are not expired by a later ticket. Only the
lease owner can report release; if ownership or cleanup is unconfirmed, don't start a replacement
or remove a lock.

When a pre-start cancel wins, Gaia records the cancellation before attempting exact-ID Dagu
dequeue. The cancellation and Dagu queue cleanup may have different outcomes. Stock Dagu can
remove a run's only record after dequeue; a later `404` without Gaia's record means unknown.
If the start claim won, the request is no longer a pre-start cancellation.

Do not retry an ambiguous submission with a new ID, replay a probe, or reset queue records after
a reboot or corruption. Inspect the exact ID first. The store stops admitting if ownership
cannot be established, and never treats a missing record as proof that work did not start.
Ordinary terminal records older than seven days are pruned on submission; unresolved records
are kept, with new requests refused at the 512-record cap. For future real validation, do not
fall back to native CI until you know the queued duplicate cannot start. See the
[Agent Enablement tracker](../projects/project-agent-enablement.md) for the rollout boundary.

## Monitor a disposable probe

Use **Workflows → probe → History** in the authenticated stock Dagu interface. This interim
view shows the running and queued probes together. It shows eight-character ID prefixes, not
FIFO position. Use `status --json` for full IDs and queue position and `wait REQUEST_ID` to
reattach. Two disposable Chromium runs found no named job controls in History or after
selecting either probe.

The authenticated stock **Queues** page shows running and waiting items. Stock Dagu v2.31.1
includes both [Dagu #4241](https://github.com/dagucloud/dagu/issues/4241)
([PR #4242](https://github.com/dagucloud/dagu/pull/4242)) and
[Dagu #5310](https://github.com/dagucloud/dagu/issues/5310)
([PR #5311](https://github.com/dagucloud/dagu/pull/5311), SSE tab-resume and server-restart
recovery). Verified on v2.31.1 by disposable read-only Chromium smokes and `bwrap` qualification
of the persistent `auth.mode: builtin` viewer profile: with `run_dags: false` and
`write_dags: false`, selection and **Dequeue selected** controls stay hidden while the server
continues returning HTTP 403 on per-run dequeue requests. Both **Queues** and
**Workflows → `ci-all` → History** are safe read-only monitors on stock v2.31.1.

## One-shot standalone gate pilot

The AE-03 pilot is opt-in and does not install or start a service. It dispatches one exact
`npm run ci:all` request under the existing native lease. It does not replace, persist, or
reorder the coordinator's manual queue. The coordinator alone records the durable handoff,
suppresses the manual copy, and reserves the heavy-work slot until reconciliation completes.
An owner-issued grant and that handoff are prerequisites, not side effects of enqueue.

- Use a dedicated clean, private checkout and already-qualified toolset, private external SSD
  scratch, and stock Dagu v2.31.1 with attestation and the existing release digest pin. The live
  process must share the normal host UID, `/tmp`, and mount and PID namespaces. The grant binds
  these at submission from a normal host shell. Disposable namespaces never prove live admission.
- Pin exact HEAD, tree, comparison base, source, policy, dependencies, toolchain, controlled
  environment, and aggregate fingerprint. Keep managed starts held during manual source and
  pre-push receipt-verification windows; the AE-05 writer freeze begins before `ensureFullGate`,
  even when a receipt can be reused without the host lease. The coordinator
  checks authoritative upstream before enqueue and freezes known candidate/ref/toolset writers
  through settlement. The worker rechecks the full local pin after readiness and requires
  fresh authoritative base proof before claiming. Recheck upstream again before acceptance.
  No uncommitted candidate or `DESIGN_REVIEWED` assertion is used by the pilot. This is not
  an atomic remote ref lock or protection against a hostile same-UID writer.
- A durable one-shot dispatch claim serializes cancellation and launch. It does not hold or
  emulate the native lease. A lost response, missed latest start, duplicate worker, or process
  restart never grants replay. The latest-start deadline is separate from the bounded execution
  budget; the budget does not change gate timeouts.
- Before launch, record cancellation before requesting exact dequeue. After the claim, exact
  stop requests graceful cancellation; keep the slot held when child settlement or native
  cleanup is unknown. A lost viewer may inspect the same ID, not resume or resubmit it.
- Workflow → History remains read-only and shows abbreviated IDs. Match the full request and
  Dagu IDs at the local CLI; only fresh, exact native `passed` (not `reused`) evidence plus
  confirmed native/worker cleanup establishes pilot success. Dagu success and `gate status`
  are observations, not receipt verification. Keep secrets, stdio, and raw evidence private.
- For rollback, disarm first. Retain the reservation and evidence until the coordinator
  positively rules out a queued or delayed duplicate and confirms live ownership and
  native cleanup are settled. A missing Dagu ID alone is not proof. Only the coordinator
  restores manual dispatch. No lock clearing, automatic retry, or automated unhold.

Inert/disposable evidence, exact full-gate qualification for the implementation, and a
single live activation are separate steps. None confers source, push, recovery, merge,
deployment, toolset lifecycle, or broader enrollment authority.

### Operator handoff

Use the candidate checkout itself as the fixed worker checkout; it must contain the reviewed
adapter and stock gate entrypoint, use the prepared worktree-local toolset, and contain no
checkout/ancestor `node_modules`, project `.npmrc`, or custom `ci:all` lifecycle hooks. Run
validation with umask `022`; keep state, profile, scratch, and evidence owner-only.

In the **approved** profile only, put `profile.json` under `<git-common>/ae03-dagu-v1/profile/`.
It binds `binary`, `sha256`, `port`, `username`, `password`, `workerCheckout`, and `scratchParent`.
Use `ae03/profile.js` `templates` for `config.yaml`, `base.yaml`, and the sole
`dags/ci-all.yaml`. The other profile subdirectories are `data`, `logs`, `proc`, and `queue`.
Do not put the profile, credentials, grant, or Dagu output in Git. Live profile startup and
the candidate's queue handoff require separate authorization.

The coordinator's private grant file contains `id` (32 lowercase hexadecimal characters),
`queueItem` (the coordinator's opaque queue identifier), `candidate`, `expiresAt`, and
`runtimeMs`. Both times are milliseconds; the latest-start deadline must be at most two hours
from submission and within the authorized parent window. Use separate execution headroom.
Capture `candidate` in the worker checkout without recording raw tool paths or environment:

```sh
node -e 'const p = require("./scripts/local-ci/ae03/runner"); console.log(JSON.stringify(p.projectPin(p.readCandidate(process.cwd()))))'
```

The only pilot commands are:

```sh
node scripts/local-ci/ae03/cli.js submit /absolute/private/grant.json
node scripts/local-ci/ae03/cli.js status REQUEST_ID
node scripts/local-ci/ae03/cli.js confirm-start REQUEST_ID
node scripts/local-ci/ae03/cli.js cancel REQUEST_ID
node scripts/local-ci/ae03/cli.js stop REQUEST_ID
```

`submit` prechecks the pin, pristine native state, and scratch before enqueue; `status` does
not submit or refresh acceptance. When the exact worker reports `awaiting-live-base`, the
coordinator runs `confirm-start` from its trusted host shell. It performs one bounded GET of
Gaia's authoritative GitHub `master`; no operator-supplied SHA, network call from the worker,
credential handoff, or ref write is permitted. The worker waits on private state events for
at most 90 seconds. Proof 30 seconds old or more at dispatch, missing proof, or a stale or
unavailable observation cannot launch the gate. `cancel` is for pre-claim work; `stop` records
the post-claim request before using the exact Dagu ID. A successful stop request alone proves
no cleanup.
`nativeReceiptMatched` reports a historical observation, not fresh verification or new
authority. There is no reset, rearm, retry, or automatic return to the manual queue.

The worker allows up to two minutes to observe graceful settlement; the stock Dagu workflow
gives its worker three minutes before Dagu's own escalation. These are outer cleanup bounds,
not timings promised by the native gate. A reboot or invalid clock fences off the grant. If
the pilot CLI cannot observe or record a stop, the coordinator can request stock local Dagu
`stop --run-id=REQUEST_ID ci-all` with the already-pinned config and local context. That is
only a stop request, not permission to clear locks, retry, or release the slot.

### Disposable qualification

For each `mode` (`success`, `stop`, `cancel`), use a different empty, owner-only `0700`
directory for `EVIDENCE` and a verified stock binary at `DAGU`. On a supported merged-`/usr`
Linux host, run from the adapter checkout:

```sh
timeout 90s bwrap --unshare-all --die-with-parent --tmpfs / \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib \
  --symlink usr/lib64 /lib64 --proc /proc --dev /dev --tmpfs /tmp \
  --bind "$EVIDENCE" /tmp/ae03-evidence --dir /tools --ro-bind "$DAGU" /tools/dagu \
  --ro-bind "$PWD" /src --remount-ro / --chdir /src \
  --clearenv --setenv PATH /usr/bin:/bin --setenv AE03_DISPOSABLE_OPT_IN yes \
  /bin/sh -c 'umask 022; exec /usr/bin/node "$@"' sh \
  /src/tests/helpers/local-ci-ae03-disposable.js --inside /tools/dagu "$mode"
```

This checks the exact-ID handoff, refusal to replay, stop, and preclaim cancellation with an
inert payload. The cancel scenario also checks that the authenticated browser dequeue API
returns 403. It does not rerender the History UI, exercise the live lease, or run Gaia CI.

## AE-05 qualification window

The optional capacity-two path has its own temporary profile and never opens the AE-03 store.
The repository default stays one. No install, persistent service, or host policy change is part
of qualification. The coordinator holds the normal host lease and admits at most two exact
grants in one Git common directory. Dagu only sends a run ID; it cannot assign slots or select
commands. Each slot has its own linked checkout, qualified toolset, native lease, SSD scratch
and browser port map. Two runs never share a Git-dir lock or receipt. Only a coordinator-bound
port map enters the full snapshot; the ordinary Playwright defaults are unchanged.

Before a separately authorized window, qualify live-base access, filesystem and quota telemetry,
exclusive writer custody and a delegated cgroup v2 parent for the fixed slot launcher. The
coordinator must be able to verify the cgroup's identity across the run and positively observe
empty descendant scope before releasing ownership. The cgroup tracks the reviewed gate's
process tree; it does not isolate hostile same-UID writers or independently authorize changes
to a host. Missing admission, quota, process or cleanup evidence fails closed.
In AE-05 mode, the coordinator pins the snapshot runner's bootstrap bytes to its reviewed
copy before spawn and places the child in the slot cgroup before releasing the FD-4
admission barrier.

The host-local CLI is `node scripts/local-ci/ae05/cli.js`. `prepare ABSOLUTE_PRIVATE_GRANT_PLAN`
builds a new private profile; `coordinate ABSOLUTE_PRIVATE_GRANT_PLAN` consumes it for one
window. Neither starts Dagu. The plan binds a fresh boot, two or fewer slots, an exact committed
candidate and base for each unique request ID, the private profile, control and SSD paths, and
per-request measured resource reservations and deadlines. Keep plan files, credentials and
scratch outside the coordinator and candidate checkouts and their Git directories. The Owner
captures `hostView` from the normal host session; both the coordinator and the exact dispatcher
must match its UID, PID and mount namespaces, and `/tmp` device and inode before admission.
Authorize stock Dagu startup and submit each exact ID separately.
`evaluate ABSOLUTE_PRIVATE_TRIAL_RECORD` checks the matched-trial record; it cannot arm a window.
Bind `dispatcher.json` in the private input directory to the authorized start's boot, PID and
start tick. A drained coordinator waits for that exact dispatcher group to settle before it
releases the host lease. Per-request custody records retain the exact cgroup and scratch inode
identities if the coordinator is lost; they are diagnostic, not permission to reclaim a lock.
A setup refusal releases the lease only if ingress has closed or never opened and no native
work was admitted.

Admission requires 60 continuous seconds of valid measurements. The starting limits reserve
4 GiB beyond the request's RAM reservation and those of its unsettled peers, leave 2 GiB free
swap when enabled with no new swap-out, and cap memory PSI over 10 seconds at 5% `some` and
0.5% `full`. Check SSD blocks, inodes and quota against combined reservations; a missing
observation or five-second sample
gap resets readiness. Check again before inspection, snapshot materialization, and execution;
if the prior streak lapsed, require a new one or refuse. Before executing, refresh the upstream
and local comparison base after readiness, then recheck pressure and quota. Pressure never
pauses running commands.
The operator-protected quota feed must report fresh, boot- and device-bound kernel accounting
for the selected volume. Mount options alone do not prove quota is available.

Count only full native runs with fresh same-runner receipts. Measure the elapsed time from both
items ready to the last confirmed settlement. Use one runner for all three comparisons and
match slots, exact candidates, base, toolsets and command manifest across each comparison's arms.
The runner timestamps execution after admission and before it reports its results. Neither
coordinator callback delay nor overlap during cleanup counts as execution overlap.
Recheck the full committed pin at settlement, including HEAD even when the tree is unchanged.
Require three clean first attempts with overlapping execution and 15% lower paired makespan each.
Disarm on unknown ownership; retain the lease, evidence and scratch rather than reusing a slot.
After verified drain, restore capacity one. Neither a Dagu status nor a passing test fixture
authorizes persistent capacity two.

## Persistent capacity-1 validation queue

The optional persistent capacity-one queue (`scripts/local-ci/queue/`) replaces manual coordinator
slot handoffs with a shared FIFO queue across linked worktrees of one Git common directory while
keeping live capacity strictly at one. It leaves AE-02, AE-03 (including `<git-common>/ae03-dagu-v1`),
AE-05 capacity-two thresholds, and native full-gate acceptance semantics unchanged.

Stock Dagu v2.31.1 (pinned release SHA-256) acts solely as a thin FIFO transport and read-only
status surface on `127.0.0.1` (`auth.mode: builtin` with a pre-seeded sole `viewer` user in an
owner-read-only `0500` `users/` directory, no `initial_admin`, separate `0600`
`builtin-auth.password` and `builtin-auth.token-secret` files with `24h` JWT TTL,
`access_log_mode: none`, `metrics: private`, `permissions.write_dags: false`,
`permissions.run_dags: false`, `terminal.enabled: false`, `coordinator.enabled: false`,
`scheduler.port: 0`, `scheduler.failover_recovery_window: "0s"`, queue `ae-pilot` at
`max_concurrency: 1`, and `retry_policy.limit: 0`). Builtin login serves a real `/login` form on
mobile and desktop browsers (avoiding silent HTTP Basic Auth `401` failures on Android Firefox)
while keeping APIs, metrics, and SSE streams authenticated and mutations/admin APIs denied. The
single `ci-all.yaml` workflow passes only `DAG_RUN_ID` to
`/usr/bin/node <serviceCheckout>/scripts/local-ci/queue/cli.js worker`; neither Dagu nor browser
requests can choose commands, checkouts, or flags. `submit` supports `--pr NUMBER` and
`--label SLUG` (falling back to the local Git branch name when omitted), embeds the sanitized slug
into the bounded Dagu `DAG_RUN_ID` (`<slug>-<12-hex>`, up to 64 chars), and passes validated Dagu
`--labels` (`pr=<NUMBER>`, `label=<value>`) for filtering in the Dagu UI. Brand-new stores enable
readable IDs automatically on first readable reservation; existing stores with legacy 32-char hex
history keep emitting legacy 32-char hex IDs until an explicit drained reader cutover
(`readable-ids-enable --apply`) runs after fast-forwarding `serviceCheckout`. That cutover verifies
`serviceCheckout` `state.js` parity, zero non-terminal runs or pending dequeues, and `/proc` clear
of other `scripts/local-ci/queue/` client processes (`worker`, `wait`, `cancel`, `stop`, `submit`)
under the store lock without requiring a Dagu daemon restart. Once readable IDs are written to
`state.json`, older checkouts whose `state.js` accepts only 32-char hex IDs will reject retained
records until rebased onto `master` (or invoking `serviceCheckout`'s `cli.js`), and rolling back
`serviceCheckout` to a pre-readable-ID commit requires waiting for readable-ID records to age out
(7-day retention) or archiving/resetting `state.json` while idle.

Gaia's private owner-only store at `<git-common>/gaia-ci-queue-v1/` (bound to
`<git-common>/gaia-ci-queue-v1-anchor/binding.json`) owns queue state, strict FIFO admission,
exact committed candidate pins, crash blocks, and reboot fencing:

- **In-process native execution:** The worker invokes stock `prepareToolset()` (under
  `acquireHeavyRunLease()` with scoped `umask 077`, per-command timeout bounds via
  `toolset-profile.js:execute`, and stop checks up through the `ready.json` atomic rename) and
  stock `ensureFullGate()` directly in-process against the normal host
  `/tmp/.terrarium-local-ci-heavy-run-<uid>` lease and private NVMe scratch. Because synchronous
  `prepareToolset()` subprocesses do not have an isolated process group, any failure, timeout, or
  stop after a preparation subprocess starts fails closed: the worker retains the heavy-run lease,
  marks `cleanup: 'unknown'`, and blocks the queue until operator inspection and
  `reconcile --apply --quarantine-lease --confirm-no-prep-descendants` (after `/proc` confirms no
  live same-UID process references the worktree or toolset root, or after a reboot). For
  `ensureFullGate()`, this preserves full 180-second
  graceful teardown on `stop`/shutdown, streams stage logs to Dagu History, records the worker's
  exact `(pid, startTicks)` in the native lease, supports feature worktrees with or without
  `node_modules`, and avoids modifying `lib/source-ownership.js` or `package.json` (the queue's
  thin Dagu CLI transport `scripts/local-ci/queue/transport.js` is inventoried in
  `lib/application-source-ownership.js` to keep frozen `lib/source-ownership.js` digests intact).
- **Queued operations (`--kind`):** `validate` (default; fresh `force: true` run unless
  `--allow-reuse`), `toolset-prepare` (worktree toolset provisioning), and `prepare-and-validate`
  (`--prepare-toolset` single FIFO ticket preparing `ex02-toolset` then running `ci:all`).
  Exact cross-worktree receipt reverification and `--retire` use the worktree-local
  `ex02-full-gate/lock` rather than contending for the host-wide heavy-run lease. A cache miss
  and toolset preparation still require host admission; local locks and writer freezes remain required.
- **Base freshness & coordinator parity:** Every `submit` and worker claim verifies canonical
  caller-owned checkout permissions (accepting `0700` and `0755` `umask 022` checkouts; refusing
  `0775`/`0777` ancestry) and SHA-256 parity of the core `scripts/local-ci/` coordinator files
  between `serviceCheckout` and the candidate checkout (`COORDINATOR_SKEW` fails fast). Default
  `--base-mode live-master` checks authoritative GitHub `master` via read-only `gh api` GET at
  submit, before launch, and after validation (recording `liveBaseMatchedAtEnd` and
  `deliveryAuthoritative`). Explicit `--base-mode pinned-base --expected-base SHA` skips the remote
  equality check for non-master/offline exports and records `deliveryAuthoritative: false`.
- **Shared `refs/remotes/origin/master` rule:** Linked worktrees share one `origin/master` ref, and
  `ensureFullGate` re-verifies `comparisonBase` after the run. The queue CLI/worker never executes
  `git fetch origin`; other sessions sharing `<git-common>` must check `status` before fetching
  (or use `git ls-remote`) so they do not invalidate an active run (`ORIGIN_MASTER_FETCHED_MID_RUN`).
- **Timeouts & waiting:** Budget at least 180 seconds for `submit` on prepared toolsets (~30–40s
  fingerprinting). Default queue wait deadline is 6 hours (`--max-wait-min 15..720`) and default
  execution budget is 150 minutes (`--runtime-min 60..240`). `wait` never resubmits; for queued
  `live-master` items it periodically checks remote `master` and auto-cancels/dequeues on base
  movement unless `--no-cancel-on-stale-base` is passed. Sessions can also use `status ID --check-base --json`
  with non-LLM watchers.

```sh
node scripts/local-ci/queue/cli.js profile-migrate [--apply]
node scripts/local-ci/queue/cli.js readable-ids-enable [--apply]
node scripts/local-ci/queue/cli.js submit [--prepare-toolset --node-distribution FILE] [--base-mode live-master|pinned-base --expected-base SHA] [--allow-reuse] [--design-reviewed] [--pr NUMBER] [--label SLUG]
node scripts/local-ci/queue/cli.js status [REQUEST_ID] [--check-base] [--json]
node scripts/local-ci/queue/cli.js wait REQUEST_ID [--no-cancel-on-stale-base] [--poll-sec 30] [--check-base-sec 120]
node scripts/local-ci/queue/cli.js cancel REQUEST_ID
node scripts/local-ci/queue/cli.js stop REQUEST_ID
node scripts/local-ci/queue/cli.js reconcile [REQUEST_ID] [--apply] [--quarantine-lease] [--confirm-no-prep-descendants]
```

### Heavy-run process checks

The native lease still serializes heavy execution. The supplementary Linux process scan covers
legacy entrypoints before acquisition and when the worker verifies cleanup. It skips ancestors
and other UIDs. Only a positive qualification-scope witness can exclude an active peer.

| Observation for a same-UID process | Admission consequence |
| --- | --- |
| Complete, stable unrelated arguments, including long commands and NUL-terminated empty arguments | Continue checking the remaining processes and lease. |
| A recognized heavy command anywhere in the arguments | Report active. The queue waits before launch; it cannot confirm clean completion while another run is active. |
| Changing, unreadable, incomplete or over-budget record | Report unknown. Refuse acquisition or hold uncertain cleanup for operator reconciliation. |
| Zero bytes | Skip only a confirmed exited process, zombie or UID-0 kernel thread identified by the kernel flag in process stat. |

Reads use an 8 KiB scratch buffer and continue through short reads to EOF. The scanner
checks each nonempty command twice from offset zero. Only bounded argument suffixes, match
flags and a transient digest are needed. Both readings must agree, including separators.
This detects a change between observations even if the PID and start time stay the same.
It cannot guarantee that a process will stay unchanged after inspection. Both reads share
the scan limits: 2 MiB per command observation, 32,768 processes, 256 MiB of command bytes
and 98,304 command reads per scan. Report only admission state. Never publish arguments or
their digests.

For coordinator changes, follow the [idle queue and parity procedure](../operations/dependency-upgrades.md#6-worktree-permissions-toolset-preparation-and-ci-queue-admission).
Until the dedicated service checkout matches the merged coordinator, new worktrees with that
coordinator fail the parity check. Before advancing the checkout, verify that the installed
profile and binary already match the stock v2.31.1 pin. Only then is this a code-only sync
that needs no Dagu restart. Otherwise stop and follow the separately authorized
[migration procedure](#crash-recovery-reboot-fencing-and-host-service-boundaries) below.
Verify both the profile and coordinator parity before resuming queue submissions.

### Crash recovery, reboot fencing, and host service boundaries

- **Host reboot:** When kernel `boot_id` changes, prior-boot non-terminal requests are automatically
  fenced as `fenced-reboot` (never replayed) and the store advances to the new boot. When `/tmp` is
  `tmpfs` and admission is clear, new post-reboot submissions proceed cleanly; if an unsettled lease
  persists, the queue stays blocked until `reconcile --apply`.
- **Same-boot crash:** If an active worker dies abruptly (`SIGKILL`/OOM), the next popped worker
  marks `blocked-on-unsettled-run` and holds the capacity-one slot watching `state.json` (honoring
  `cancel`, `stop`, and `deadlineMono`) so queued FIFO items are not cascade-drained. `reconcile` is
  dry-run by default; `--apply` requires verified dead worker PID/PGID, dead worktree lock owner and
  consumers, clear heavy-process scan, and (when `/tmp/.terrarium-local-ci-heavy-run-<uid>` is
  present) exact worker ownership plus explicit `--quarantine-lease` to archive the lease before
  unblocking. Consumed runs are never auto-replayed.
- **Unprivileged host service & tailnet monitor:** Installing or starting a persistent service
  requires separate explicit Owner authorization. Run stock Dagu strictly as an unprivileged
  `systemd --user` unit (`UMask=0022`, `KillMode=control-group`, `TimeoutStopSec=200`, shared host
  `/tmp`, real `HOME` for headless read-only `gh`, and a dedicated clean `master` service worktree).
  Optional tailnet UI access uses `tailscale serve --bg --https=<port> http://127.0.0.1:<port>`
  (tailnet-only, never Funnel; never print or commit UI auth credentials or token signing secrets).
  `profile-migrate` upgrades only from the immediately preceding stock pin (`v2.28.1`,
  `PREVIOUS_PIN`) and refuses retired digests (including `v2.27.0`). Before advancing
  `serviceCheckout` to a `v2.31.1` commit, any host still on a retired `v2.27.0` Basic Auth or
  builtin profile — or holding an unfinished `v2.27.0 → v2.28.1` `.migrate-pin.json` journal —
  must first complete its intermediate `v2.28.1` migration and journal recovery on a `v2.28.1`
  checkout and pass `profile-verify`.
  To upgrade an existing legacy Basic Auth profile already pinned to `v2.28.1`: (1) confirm zero
  active, queued, or submitting runs (`status --json`) and stop `gaia-ci-queue.service` (keep the
  service stopped through cutover, keeping a rollback copy of any prior binary), (2) update the
  dedicated `serviceCheckout` to the merged `v2.31.1` commit first so workers understand the
  builtin profile schema and pinned binary digest, (3) atomically replace the `v2.28.1` binary with
  the checksum- and attestation-verified stock `v2.31.1` binary, (4) run
  `node <serviceCheckout>/scripts/local-ci/queue/cli.js profile-migrate` (dry-run) then
  `profile-migrate --apply` (which holds the queue directory lock and loopback listener guard,
  inhibits concurrent Dagu config reads via `0000` `config.yaml` + `/proc` scan across cutover and
  crash recovery, leaves unchanged `base.yaml` and `dags/ci-all.yaml` untouched, journals cutover
  for safe retry, and removes `basic-auth.password` only after `loadProfile` verifies the migrated
  profile), and (5) verify with `profile-verify` before starting the service. Generated
  48-character passwords are preserved; manually set legacy passwords longer than 72 bytes are
  refused (`GAIA_QUEUE_LEGACY_PASSWORD_TOO_LONG`, never truncated) and must be rotated privately to
  24–72 characters in `basic-auth.password` before retrying. To upgrade an existing builtin profile
  from the immediately preceding stock pin (`v2.28.1`) to `v2.31.1`: (1) confirm zero active,
  queued, or submitting runs (`status --json`) and stop `gaia-ci-queue.service` (keeping a rollback
  copy of the `v2.28.1` binary), (2) update `serviceCheckout` to the merged `v2.31.1` commit first,
  (3) atomically replace the operator binary with the checksum- and attestation-verified stock
  `v2.31.1` binary, (4) run `profile-migrate` (dry-run) then `profile-migrate --apply` (verifying
  idle state, `/proc` clear, port guard, checkout parity, and the new binary digest before
  atomically updating `profile.json`), and (5) verify with `profile-verify` before starting
  `gaia-ci-queue.service` on separate Owner approval. Monitor via **Queues** or
  **Workflows → `ci-all` → History** on stock `v2.31.1`.

### Disposable queue qualification

For each `mode` (`fifo`, `cancel-stop`, `crash-reboot`), use a fresh empty owner-only `0700`
directory for `EVIDENCE` and the verified stock Dagu v2.31.1 binary at `DAGU`:

```sh
timeout 120s bwrap --unshare-all --die-with-parent --tmpfs / \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib \
  --symlink usr/lib64 /lib64 --proc /proc --dev /dev --tmpfs /tmp \
  --bind "$EVIDENCE" /tmp/queue-evidence --dir /tools --ro-bind "$DAGU" /tools/dagu \
  --ro-bind "$PWD" /src --remount-ro / --chdir /src \
  --clearenv --setenv PATH /usr/bin:/bin --setenv QUEUE_DISPOSABLE_OPT_IN yes \
  /bin/sh -c 'umask 022; exec /usr/bin/node "$@"' sh \
  /src/tests/helpers/local-ci-queue-disposable.js --inside /tools/dagu "$mode"
```

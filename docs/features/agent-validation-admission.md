# Optional developer validation queue

AE-02 is a probe-only qualification of Dagu v2.27.0 on Linux x86-64. It does not queue `ci:all`,
pre-push, Node coverage, or toolset operations. Native [local testing](../operations/testing.md)
does not require Dagu. No application, CI workflow, service installation, or contributor setup
changes are part of this work. Do not start a profile on the shared validation host without
separate authorization.

Use the official Linux binary from the [v2.27.0 release](https://github.com/dagucloud/dagu/releases/tag/v2.27.0)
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

The authenticated stock Queues page can show a running and a waiting probe. Dagu v2.27.0 still
enables **Dequeue selected** after a row is selected on the queue detail page. With both run and
write permissions off, the action's per-run API returns HTTP 403 and leaves the request queued.
Do not use Queues as the read-only monitor until
[Dagu #4241](https://github.com/dagucloud/dagu/issues/4241) is fixed and verified in a stock release.

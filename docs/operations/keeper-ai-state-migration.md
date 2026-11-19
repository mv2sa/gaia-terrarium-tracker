# Offline Keeper AI state migration and lock cleanup

This is a separately authorized operator procedure, not production-run approval. The tooling is
shipped in 3.16.27. The [Keeper AI tracker](../projects/project-keeper-ai.md) records which
installation-specific steps have been verified and which still require authorization.

## Boundary

The command adopts legacy Google state into private provider-scoped v2 state. It preserves
credentials, provider records, matching report receipts, daily limits and consumed allowance.
It neither selects another provider nor enables disabled AI. Normal day rollover retains
existing state-store semantics; a backward clock must not reopen allowance.

Migration prepares `auth/keeper-ai-state-v2.json`, then commits the exact non-followed legacy
ownership marker. The old runtime refuses that marker. Rollback to old code permits
monitoring/manual care, not Keeper AI. Never restore a credential/usage preimage to reactivate it.
Care requires committed v2 and its separate current qualification.

No network requests, provider tests, restart, care-data rewrite, credential export or automatic
retry is part of the command. Output is fixed operational metadata, not raw state.
Everything under `auth/` remains excluded from ordinary exports, archives and diagnostics.

## Prerequisites for live apply, recovery or lock cleanup

1. Obtain separate authorization for the exact reviewed candidate, installation and downtime.
   Complete required release gates first; focused tests are not a release receipt.
2. Identify the canonical absolute notes directory and intended filesystem/PID namespace.
   Do not guess a path or fall back to an environment variable.
3. Stop **all old and new application instances and other Keeper writers** using that directory.
   Verify their stopped state through the actual service/container supervisor. Allow dispatched
   requests to settle first. The command does not stop processes.
4. Ensure no other operator/offline command is working on the installation.
5. For lock cleanup, establish that PID inspection matches the recorded writer's namespace.
   Unknown visibility, permissions or ownership is not proof of death. If the namespace cannot
   be established, do not request automatic lock cleanup.
6. For the shipped 3.16.27 CLI, choose a window away from both UTC and installation-local midnight,
   when both dates agree throughout. The CLI normalizes the quota day in UTC, while the app uses
   its local day. If the dates differ, the CLI can advance the stored usage bucket ahead of the
   app's day, temporarily blocking dispatch. Setting `TZ` on the one-shot process does not change
   this behavior. If the safe window cannot be verified, defer apply.

`--confirm-runtime-stopped` and `--confirm-pid-namespace` are operator attestations, not
programmatic proof that an unchanged legacy process cannot write.

## Preview first

Examples use a deliberately invalid placeholder, not an inferred installation path:

```bash
npm run migrate:keeper-ai-state -- --notes-dir /absolute/path/to/notes
```

Dry-run is the default. It creates no `auth/`, gates, locks or temporary files, and changes
no source bytes or mtimes. Output reports only safe migration/lock conditions. Resolve every
refusal before applying; a preview is never apply authority.

For an authorized advisory preview on a deployed installation, the app may remain running. Use the
exact running image and app UID/GID in a one-shot container with a read-only root filesystem, the
verified notes bind mounted read-only, no network, and only the CLI entrypoint. In the approved
maintenance window, repeat the preview after verifying all writers are stopped. For an existing
installation with saved Keeper settings, expect `migration: legacy` and
`canonical_lock: absent`. `empty` warrants verifying the mount; `prepared` needs separate recovery
review; `committed` calls for verification rather than another apply. Check for the offline
maintenance gate separately; the preview reports only the canonical lock. Do not treat a PID probe
from an unrelated container namespace as evidence of abandonment.

## Explicit apply and pending recovery

After separate live authorization and all prerequisite checks:

```bash
npm run migrate:keeper-ai-state -- --notes-dir /absolute/path/to/notes --apply --confirm-runtime-stopped
```

For container installs, use the same verified image, UID/GID and notes mount in a CLI-only one-shot
with no network and a read-only root filesystem. Only the verified notes bind becomes writable.

A prepared v2 file without its committed marker requires explicit recovery:

```bash
npm run migrate:keeper-ai-state -- --notes-dir /absolute/path/to/notes --apply --confirm-runtime-stopped --recover
```

Recovery validates prepared state and reconciles its captured legacy fingerprint again.
Changed, deleted or corrupt legacy state is not permission to adopt stale prepared credentials,
restore a preimage or reset allowance. Stop and obtain an Owner-reviewed forward-recovery plan.
Already committed healthy state is idempotent.

## Abandoned canonical lock

Online Keeper never reclaims `auth/.keeper-ai-state.lock`, even for a dead or expired owner.
Cleanup requires a positively abandoned, recognized fixed lock, the owned offline gate, all
prerequisites and explicit cleanup/namespace confirmation:

```bash
npm run migrate:keeper-ai-state -- --notes-dir /absolute/path/to/notes --apply --confirm-runtime-stopped --cleanup-lock --confirm-pid-namespace
```

A live PID remains live regardless of a recorded start-tick mismatch. Lease age alone is never
abandonment authority. Live/uncertain ownership, wrong permissions/ownership, symlinks, hardlinks,
malformed/oversized metadata or unexpected directory contents must refuse cleanup.

No recursive deletion, wildcard cleanup or arbitrary lock path is supported. Cleanup removes
only validated `owner.json` and the empty fixed lock directory, without resetting state or quota.

## Maintenance gate and interruption

Apply exclusively creates private `auth/.keeper-ai-offline.lock`. Every cooperating modern
writer—including legacy report charges—checks it before and after acquiring the same canonical
state lock. Only its currently owned, inode/token-bound opaque capability bypasses the gate;
HTTP data and environment variables cannot supply it. This fences new Keeper mutations, not
the application's entire HTTP listener or an unchanged old binary.

The command never automatically reclaims another offline gate. Ordinary callback failure
attempts owned release. Acquisition, ownership or release failure may deliberately retain a
gate, possibly ownerless, blocking Keeper writes.

After interruption:

- Keep all application/writer processes stopped; do not repeatedly retry apply.
- Preserve evidence privately. Never publish credentials, owner records, raw state or private paths.
- Inspect only fixed gate/lock identities and the sanitized migration condition.
- A retained maintenance gate requires manual **exclusive-owner** recovery, proving the old
  operation and every possible successor ended. No automatic offline-gate reclaimer is provided.
  Expired leases and missing owner files never justify blind `rm -rf`.
- Re-preview after separately authorized recovery. Prepared state needs `--recover`; a committed
  marker with invalid/missing v2 needs forward recovery, not legacy restoration.

## Acceptance before separately authorized restart

Require sanitized successful completion, released maintenance gate, exact committed marker,
valid private v2 and preserved keys/limits/consumed allowance. Retain private forward-recovery
evidence without exporting credentials. Verify manual care separately. Provider activation,
testing and restart each retain their own authorization boundaries.

Verify credential preservation with a private equality check that emits only match or mismatch,
never raw values or key hashes. After restart, compare sanitized settings and usage before any
provider call; a configured indicator alone does not establish key equality. If the saved report
validation is still current, do not rerun it just to confirm the migration. Care qualification is
a separate Owner action that sends a synthetic species to the active provider with explicit consent
and can incur charges.

Evidence and exclusions live in the [Keeper tracker](../projects/project-keeper-ai.md);
the [provider/care contract](../features/keeper-ai-provider-care-contract.md) remains binding.

# Snapshot-first manual staging recovery

This is the bounded application-integrated Strategy B staging path. It is not production engine
adoption, live-data rehearsal, hardware activation, a new portable archive format or full F/I/C03
acceptance. Delivery and qualification evidence belong in the
[Blue Whale tracker](../projects/project-blue-whale.md).

## Supported source boundary

A live operator controller creates a private isolated source workspace, populates it using
application writers, and retains ownership of its finite named writer topology. The roots may
contain data when capture begins. No permanent enrollment marker inside the notes root authorizes
capture, and an abandoned session record cannot be attached to qualify a new controller.

Use `createSourceWorkspace` and `createTemporarySourceSession` from `lib/source-lease.js` in the same
controller process. Launch participating Gaia writers through `session.launchWriter`; Gaia joins
the temporary session before composition mutations and passes inherited lease ownership to writing
children. Set the actual N/R/T/A paths explicitly, including `SENSOR_AUTHORITY_DIR`: the default
workspace child `A` is not the ordinary server's default `sensor-authority` directory.

Capture takes a nonblocking exclusive kernel lease only after all named writers have exited and
while new participating launches are fenced. A running writer or an orphaned child retaining its
descriptor causes `SOURCE_LEASE_BUSY`. Capture does not stop or kill applications, heaters or other
environmental controls. Only isolated staging processes may be deliberately shut down for this proof.

This boundary does **not** qualify an arbitrary imported or independently populated host directory.
It does not discover or fence unrelated cron, FTP/raw camera ingestion, standalone or remote writers.
Such writers must be outside the controlled staging topology or mechanically handed over; a checkbox,
stale PID, missing environment variable or read-only bind mount is not proof of their absence. A
hostile same-UID process or root is outside the declared model.

## Capture

The controller invokes `createBackupRecoveryService(...).capture({ session, paths, repos, ... })`
with the live opaque session. The operator command implementation also supports
`main(argv, null, { session })` from `scripts/blue-whale-backup.js` in that same process. It cannot
receive live ownership through a standalone `--session` string or a disk-record path. There is no
separate restored-server launcher or serialized capture capability.

Pass explicit private source paths, repositories, recovery credentials, pinned candidate executable
and scratch parent. Operational code must not import fixture constructors or test helpers. Test
generators are not operational source-population tools.

Under the exclusive cut, capture reuses the selective-v2 exporter before ZIP construction. It keeps
the existing selection, secret exclusions, candidate filtering, exact-number checks, baseline/care
eligibility and JSONL fidelity. Sensor history uses a genuine Backup API copy and G2/DLA maintenance
on that private copy; raw source SQLite and its credentials never become repository payloads.
Profiles, keeper continuity and raw media use their existing schemas and ownership rules, with
required-category/reference checks. Source bytes are not rewritten.

The admitted raw-media file types are `.jpg`, `.jpeg` and `.mp4`. Unsupported formats and unexpected
secret/temporary payloads block capture; they are not silently omitted to produce a complete point.

After every source-dependent file has been detached, repository work may proceed without holding
the source cut. Both application and media snapshots carry the same point-ID/cutoff tag. A small
point index pairs their exact native IDs with the cutoff, existing application-manifest hash and
compatibility information. It is not a new comprehensive archive/receipt authority or a signature.
No success is published solely because `restic check` passes: that check is structural, and required
native-ID readbacks and category validation remain necessary.

## Preview and confirmed restore

`preview` and `apply` are standalone operator commands; inspect their current flags with:

```sh
node scripts/blue-whale-backup.js --help
```

Keep the point index as a private, single-link regular file. Repository credentials must remain
outside payloads and source/capture roots and must be recoverable independently of the source host.
Outputs use exclusive creation rather than overwriting an existing file.

Preview inspects both authenticated native snapshots before bulk extraction, checks point pairing
and manifest binding, validates bounds and types, and refuses unsafe or overlapping destinations.
Apply requires a fresh private destination and explicit confirmation of that preview. A retry may
resume only the same existing durable restore job with matching verified checkpoints; an arbitrary
nonempty directory is not resumable authority.

Resume by supplying the same verified job ID with `apply --job-id <uuid>` and the original point
and confirmation hash. Failed applies persist interrupted state. Capacity refusals and runtime
disk-full retain the owned operation lock for same-job recovery; other failures release only their
own operation lock. Same-process retry authority is bound to the retained token pair and job store,
never merely a matching PID. A different live apply remains locked out. Do not delete foreign locks or partial outputs to
force a retry. Uncertain release tombstones or a stale lock whose PID was reused require ownership
diagnosis and preservation, not automatic cleanup.

Restoration reuses existing restore jobs, immutable upload hashes, application apply, lifecycle and
registry handling, DLA recovery ledgers, and continuity import. A bounded, file-backed portable ZIP
may be constructed **during restore only** to use existing preview/apply code. It is not repository
input or an incremental-storage optimization; its time and disk amplification must be counted.

Missing category adapters/checkpoints extend the existing job. There is no mandatory installation-child
publication layout or parallel transaction framework. Interrupted or failed jobs remain unservable.
The applied job becomes completion evidence only after all required categories and legitimate fresh
format bootstrap are verified and durably checkpointed. Preserve the DLA's managed recovery directory
and ledger rather than copying it to a pretend live-authority database.

The prospective live `sensor-authority` directory and pre-auth `notes/auth` directory are genuine
configured application storage and must be empty at restore verification. Dormant DLA recovery lives
separately at `sensor-history/<recovery-id>/dla.sqlite`, with its managed binding ledger. Existing
protected-root guards are not weakened, and original-host paths need not exist. Normal fresh Owner
setup may subsequently populate auth storage; the history is never treated as a live authority DB.

## Start the restored application

Use normal `server.js`, not a new launcher. Supply `GAIA_RESTORED_JOB`, the returned job path, all
returned category-root environment values, and the explicit `GAIA_RESTORED_HISTORY_DB` path.
The existing-job reader verifies completion, paths, immutable recovery evidence and bootstrap before
live authority, schedulers or outbound clients can start.

The restored application binds to loopback and requires normal fresh Local Auth/Owner setup.
Credentials, consent, hardware assignments and activation evidence are not restored. A historical
read-only DLA branch does not impersonate live V10 or bypass R1 activation requirements.

Historical readiness and source cutoff must be explicit; live ingestion and hardware readiness stay
false. Stored care, profiles, images, logical series, sensor history and trends remain readable through
the ordinary authenticated application. Live camera/control, ingestion, scheduling and outbound
generation are unavailable. Fresh authentication and restart must not invalidate the captured
continuity event history or depend on original source, capture scratch or repository paths.

## Resource and verification limits

The existing limits remain binding: 5,000 payload files, 50 MiB per file and 512 MiB aggregate payload,
with only specifically accounted manifest-control entries. Callers may lower limits, not raise them.
Private SQLite copies and restore-time containers have explicit separate scratch budgets, bounded
I/O and cancellation/time checks. Do not claim bounded amplification from an after-the-fact size scan.

Strategy B permits full application-history processing. Measure source reads, processing, memory,
temporary writes and offline duration separately from incremental destination storage. No Raspberry
Pi performance or acceptable production-interruption threshold is established by staging tests.

Qualification requires real C1/C2 capture, original-C1 native-ID restoration, normal fresh Owner
authentication, meaningful HTTP data reads and restart with source/capture/repository roots unavailable.
Credential canaries, wrong keys/hashes/versions, extra objects, missing categories/references, overlap,
symlinks/hardlinks, quotas, interruption/resume and incomplete startup must fail safely. Unit fakes,
fixture-only proofs and early success before server startup do not meet that outcome.

Existing coverage/history, daily all-category start cadence, retention governance, v1/v2 readers,
portable AES-ZIP/key interoperability and portable-versus-repository credential separation remain
unchanged. Candidate repository encryption is not proof of portable-key interoperability. Native
snapshots may contain encrypted host/user/staging-path metadata; they are not metadata-free.

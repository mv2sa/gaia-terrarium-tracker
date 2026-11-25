# C12-b native JPEG viability qualification

## Authority and scope

Later source-delivery authority: the Owner requests combining this reviewed tooling with Keeper AI
and committing to the remote, explicitly without deployment. This supersedes the construction-stage
staging/commit/full-CI pause below only for the combined source candidate and its required gates.
It does not qualify the incomplete representative workload or lift any operational hold.

The Owner authorizes construction of one coherent C12 candidate, focused tests and independent
review, then an explicit stop before staging, commit and full CI. The separately approved
representative execution below is conditional on independent review, tiny-fixture calibration and
fresh capacity checks. It is not approval for production adoption, C13/C14, live images, keys,
destinations, scheduling, retention, deployment or restart.

C01 and the settled C09 source/API are the dependencies. No live C09 destination must be activated
to qualify an isolated native repository. C20 operational and numeric holds remain unchanged.
Delivery history and verification evidence belong in the
[Blue Whale tracker](../projects/project-blue-whale.md).

Keep `lib/backup-engine-restic.js`, its delivered inspector, the recovery quotas and
`c12-preparation.js` unchanged. The [C12-a preparation report](blue-whale-bw-c12-jpeg-benchmark.md)
remains preparation-only and cannot admit this larger workload. C12-b's separately reviewed native
limits are not portable archive limits or execution authority.

## Approved representative envelope

Use a deterministic, non-private, valid JPEG proxy matching the declared count and approximate
observed size distribution. Never read or copy private image contents to construct it. Procedural
high-entropy frames conservatively exercise storage; they do not establish actual scene-level
deduplication or an arbitrary hardware/NAS guarantee.

| Item | Bound |
| --- | --- |
| Initial point | 365 dates, 46 frames per date: 16,790 JPEGs |
| Append point | One additional date, 46 new JPEGs: 16,836 combined |
| Entry ceiling | 17,000 payload files; never truncate or omit to fit |
| Size | At most 2 MiB per file and 20 GiB combined payload |
| Distribution | Approximate mean 1.04 MB, with small, medium and 1–1.83 MB groups; report actual output |
| Shape | `timelapse/YYYY/MM/DD/<generic-prefix>_YYYYMMDDHHMMSS.jpg` |
| Topology | Generated corpus, readbacks and traces on the archive filesystem; one active repository/cache on private SSD scratch |
| Trials | One untraced performance sequence and a separate traced I/O sequence; no automatic retries |
| Native command duration | At most 300,000 ms, including instrumentation and settlement |
| Overall duration | At most two hours, including generation, verification and refusals |
| Active SSD use | At most 23 GiB, with a 12 GiB free-space reserve |
| Generated archive-filesystem use | At most 64 GiB, with a 32 GiB free-space reserve |
| Trace | At most 512 MiB per trace file, enforced by child-local `RLIMIT_FSIZE` |
| Sampled early-abort guards | Native RSS above 2 GiB or host available memory below 8 GiB |

Initial admission must cover the whole declared future peak plus reserve. Later assessments count
only future allocations, not already allocated bytes again, and pool paths on the same filesystem.
Keep allocated blocks distinct from logical lengths; unknown quota/capacity is not unlimited space.
Revalidate placement and capacity at significant phase boundaries. Runtime ENOSPC remains a failure.

Private `failure.json` may include a fixed `capacityReason` from the already-made C08 assessment
that refused: `DIVERGENT_POOL_READS` for divergent verified pool reads, `UNVERIFIED_OBSERVATION`
for unavailable or unverified evidence, `INSUFFICIENT_CAPACITY` for a C08 insufficiency decision,
or `INCONCLUSIVE` for other evidence. It does not require extra measurements or historical
reconstruction and does not change admission, cleanup, resource bounds, CLI or retry authority.

The RSS and available-memory guards are sampled, not kernel-enforced instantaneous RSS limits.
Exact completed native memory accounting is separate below. Do not rely on swap or alter governors,
host cgroups, daemon placement, caches, mount options or service settings.

Source hashing and validation affect cache state. Disclose those passes and uncontrolled host cache
conditions; no cold-cache claim, privileged cache flush or physical-device I/O claim is allowed.

## Fixed evidence path

1. Freeze independent initial and append inventories before the first backup. Each entry has
   `path`, byte `size`, SHA-256 and `mtimeMs`. Generate the append batch outside the initial input.
2. Independently validate JPEG decoding and actual source membership, regular single-link files,
   safe paths, private ownership/modes, size, hash, mtime and descriptor/root identity.
3. Execute initialization, initial backup, no-change backup, append backup, structural verification
   and original-native-ID readback. Read back both the initial and appended points to fresh scratch;
   older points must not acquire later additions. Never use an ambiguous `latest` identifier.
4. Inspect the complete native snapshot before extraction with the C12-only bounded read-only
   inspector. Require the exact expected directory/file closure, safe types, raw uint64 inode identity,
   no hardlinks, exact sizes and mtimes, and a successful settled native listing command.
5. Verify restored membership, hashes, sizes and mtimes independently, without using the original
   source as an input to restore. SHA-256 equality alone is not publication or cleanup ownership.
6. Bind the report to actual source, dependency and resolved tool identities before and after the
   run. Changed inputs invalidate affected proof. Publish only bounded aggregate results and fixed
   failures; keep manifests, trace paths, filenames, hashes and secrets in private evidence.

Native restore is scratch readback evidence, not C14 merge or C18 disaster-recovery acceptance.
Native `check` is structural verification, not a substitute for complete restored-byte comparison.

The unchanged adapter forces a content scan for every backup. Report source reads separately from
repository reuse. No-change storage savings cannot qualify routine source-read efficiency. Keep
repository viability and the still-unqualified C13 capture integration as distinct conclusions.

## Instrumentation boundary

All initialization, capture, verification and restore operations use the unchanged adapter. Its
injected spawn port may invoke only a fixed C12 measurement pipeline, not arbitrary tools or verbs.
Read-only snapshot enumeration is the sole additional native operation.

The traced pipeline is child-local `prlimit`, then strace, then a narrow Python `wait4` launcher,
then the exact pinned Restic executable with the adapter's unchanged arguments and closed environment.
Before generation, admit the configured Restic and resolved platform tools as bounded regular files,
hash through identity-checked descriptors and require the exact Restic pin. Never hash an unchecked
caller path with an unbounded whole-file read; nonregular, oversized or changed tools refuse.
The launcher waits for the exact native PID and emits bounded started/completed metric frames on a
private inherited descriptor. Linux `ru_maxrss` and kernel-accounted CPU describe Restic, not Python
or strace. CPU units do not imply greater clock resolution than the underlying accounting.

Strace writes through an exclusively created regular-file descriptor into a kernel-capped private
spool, not a Node pipe reopened through `/dev/fd`. `RLIMIT_FSIZE` also applies to every descendant
regular file, including repository files; it is not an aggregate disk quota. Preserve native exit
notices; do not use `-qq`. Bound trace records, pending calls and totals before allocation.

The source-read collector reuses the stronger existing source-proof parser for complete logical
records. Resolve unfinished/resumed calls by exact thread and syscall. Unsupported source-backed
mapping, successful io_uring, unknown attribution, malformed/truncated output or unexpected executable
descendants make source-read bytes unavailable, never zero. Process-wide counters and engine
summaries are supplemental, not source-filtered measurements.

Start the fixed wrapper in a positively identified process group and reuse the existing group
identity/settlement utilities. Cancellation and escalation target only that owned group. Do not
publish a successful adapter close until actual closure, validated metrics, complete required trace
and whole-group quiescence are proven. Unknown settlement retains artifacts, fences subsequent phases
and refuses success. No unlock, repair, adoption or automatic retry is permitted.

Untraced trials supply performance conclusions. Traced timings remain instrumentation-affected
diagnostics from a different execution. Node's own process-lifetime high-water mark is a conservative
whole-profile observation, not an isolated per-phase native RSS measurement.

## Predeclared decision criteria

- Every command, overall duration and capacity/safety bound passes; every owned process settles.
- Completed native peak RSS is at most 1 GiB; Node process-lifetime HWM is at most 512 MiB.
- Initial allocated repository bytes are at most 110% of initial logical payload plus 64 MiB.
- No-change allocated growth is at most 16 MiB. This is not a source-read or latency-ratio target.
- Append allocated growth is at most 110% of appended logical payload plus 16 MiB.
- Structural verification and exact initial/appended readback pass with no source mutation.
- Source-read attribution is complete for the traced sequence; unavailable fields remain null.

CPU and forced-scan costs are reported without an invented restoration deadline or claim that a
daily start cadence guarantees 24-hour recovery-point age. Preserve failures and negative results.
A fully evidenced negative viability decision can complete C12's decision gate; incomplete
measurements, a miniature or a partitioned year cannot.

## Run and cleanup contract

The explicit profile entry is `tests/profiles/blue-whale-c12.profile.js`. Its default is a dry run;
native execution requires `--execute`. A private plan names exactly version, pinned binary path,
archive parent, SSD parent and a fresh UUID run ID. Unknown fields, unsafe/private-file ownership,
symlinks, existing run roots and repeated run IDs refuse. A plan or flag is not an authority receipt.

`--calibrate` uses two initial and one appended tiny generated JPEGs, at most 64 KiB combined, with
bounded focused deadlines. Its report is always calibration-only and cannot qualify the representative
envelope. A configured missing or wrong native tool fails rather than silently skipping.
Calibration uses a 4 MiB per-trace ceiling and a 128 MiB active allocation ceiling on each filesystem;
the free-space reserves remain unchanged.

Successful generated trial repositories and readbacks may be removed only after independent exact
readback, report retention and positive I/O/group settlement. This permits sequential full trials
without holding two full SSD repositories. Failed, changed, foreign or uncertain artifacts remain.
Revalidate pinned parent placement before each destructive child removal, not only around the batch.
Never delete published/live backups, private data, unknown roots or old worktrees to regain headroom.

The final construction handoff still stops before staging, commit and full CI. Focused diagnostics,
calibration, native qualification, source delivery and production acceptance are separate claims.

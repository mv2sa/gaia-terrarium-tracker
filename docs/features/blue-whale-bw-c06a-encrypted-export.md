# Blue Whale C06-a — local API-only encrypted export

## Scope and status

C06-a adds opt-in AES-256 ZIP output to the real file-backed `createBackupArchiveToFile()` API.
It reuses the current selective V2 dataset, immutable snapshots, manifest, exclusions and quotas.
Absent encryption options retain the existing plaintext path. This is a local construction candidate,
not an activated/deployed backup capability. Exact reviewed source and acceptance evidence belong in
the [canonical tracker](../projects/project-blue-whale.md).

The final bounded-output candidate passes 447 focused tests with strict 100% coverage on the seven
changed backend files and all nine integrated native/resource checks. Production/profile logic is
independently approved, and final R3 source/report/log reconciliation is closed. The tracker records
the frozen-source handoff and unchanged gate/delivery holds.

There is **no HTTP/job/UI encryption contract** in this card. Existing routes and job state remain
unchanged. The buffered compatibility API rejects explicit encryption before allocating output.
Gaia encrypted preview/restore is unavailable until C06-b; persisted keys, acknowledgment and rotation
belong to C07. Major CI/full-suite/release gates, publication, merge, deployment and the separate C08
delivery/recovery operations remain held.

## Explicit library API

```js
await createBackupArchiveToFile({
  notesDir, registry, generatedAt, tmpPath, destPath, scratchDir,
  encryption: { mode: 'aes-256-zip', passphrase },
  signal
});
```

`passphrase` is supplied by the caller in memory; the example is not permission to use live care data.
Explicit malformed/null encryption, unknown options, unsupported modes and invalid passphrases fail
closed before staging, never silently produce a plaintext archive. Passphrases are bounded to
16–1,024 UTF-8 bytes and exclude NUL/CR/LF for the qualified native input transport. Whitespace and
Unicode are preserved exactly, without trimming or normalization. This bound is not an entropy or
password-strength certification. Lost passphrases cannot be recovered.

Secrets are operation-local: they are not added to manifests, filenames, progress, returned metadata,
environment, arguments, logs, status or durable job state. Owned references/listeners are released on
termination; secure erasure of JavaScript strings is not promised. The caller still owns its input.

## Qualified dependency and compression boundary

Use exact `@zip.js/zip.js@2.23.0`, installed normally and locked by npm integrity. The lazy loader resolves
the public `package.json` export and verifies the exact package name, version and publisher-declared
`react-native` target `./index-native.cjs`, then loads that artifact relative to the installed package.
This is an intentional pinned conditional-artifact selection, **not a public Node-native subpath**.
It has no fallback to the normal WASM-oriented entry, ESM, alternate versions or a private C05 cache.
An upgrade must revisit the selection and qualification. No global Node conditions, Jest flags or
SDK configuration are changed.

Every entry, including `backup-manifest.json`, uses AES-256 with ZipCrypto disabled. Deflate retains
the qualified native-stream configuration (level 6, workers disabled, sequential adds, no buffered
archive write); SDK compression warnings refuse output rather than silently accepting STORE fallback.
The source reader overrides its own range-stream chunk setting, so the SDK's larger global reader
default cannot bypass the 64-KiB source-read bound. The AES container method marker is 99; parsed inner
compression/encryption evidence comes from completed archives, not an incorrect writer-result check.

The output Web sink explicitly queues at most one chunk before the Node bridge. A Node writable's
byte high-water value must not become a Web count-strategy allowance for thousands of chunks. Held
consumer tests require source reads to plateau before EOF, then resume to completion when released.
Internal codec lookahead and an individual output chunk can exceed one source chunk; the claim is
bounded backpressure, not that every internal buffer is exactly 64 KiB.

ZIP filenames and central-directory metadata remain visible. Encrypting the manifest's contents is
not filename/metadata confidentiality or authentication of the entire container.

## Data integrity and lifecycle

- The dataset builder stays authoritative. Capture and encode the same immutable bytes; preserve
  observation V2 filtering/retained bytes, arbitrary terrariums, selections and secret exclusions.
- The complete validated staged inventory includes gated authority descriptors as well as
  `manifest.files`. C06 does not create another authority exporter or enable the existing authority flag.
- Keep 5,000 **total entries including the manifest**, 50 MiB per entry, 512 MiB aggregate bytes
  **including the manifest**, and the independent 512-MiB ciphertext/container cap.
- Each staged source is opened with `O_NOFOLLOW`, verified as an owned single-link regular file inside
  scratch, read/hash-checked in bounded sequential chunks and closed before the next source opens.
  Verify descriptor identity/size and captured manifest hashes; no whole-archive buffer is used.
- Cancellation reaches active staging streams, observation reads, the SDK and output writing.
  Await producer completion plus reader/output closure before deleting beneath an operation.
- Ciphertext uses exclusive mode-0600 temp creation. Validate its cap and clean the now-quiescent
  plaintext dataset before exclusive same-filesystem hard-link publication; unlink the temp name and
  synchronize the output file/directory. Existing plaintext publication remains its original path.
  A foreign destination is never replaced by encrypted publication.
- SDK failures become fresh fixed errors before they can escape; raw messages/options, causes and
  nested errors are not returned. Preserve primary typed disk/quota/cancel/I/O classification and
  explicit lifecycle/ownership state through error combinations.

Private plaintext scratch remains part of the existing snapshot design. This card is **not**
staging-at-rest encryption, a physical power-loss durability qualification or a new recovery harness.

## Uncertain settlement and cleanup outcomes

A failed operation can report `resourceUnsettled`, `publicationPending` and explicit owned scratch,
temp or archive paths. These observations are not permission to delete or reuse a path blindly.
If settlement is unknown, retain the affected resources and reconcile ownership first; do not claim
success or delete beneath a still-active source/publication operation.

When publication finishes after an immediate primary rejection, the sanitized error exposes a trusted
`cleanupCompletion` promise. It resolves a fixed outcome with `publicationSettled`, `cleanupFailed`,
`ownedTempPath` and `ownedArchivePath`; null paths mean that publication cleanup left no such artifact.
This makes late cleanup failure observable independently of an already-projected error object. An
arbitrary SDK-supplied promise is not accepted as application cleanup authority.

That promise describes publication/cipher cleanup, not proof that an independently unsettled source
descriptor closed. A retained plaintext dataset still needs its own confirmed ownership/quiescence.
No durable journal, automatic deletion or background recovery service is introduced.

## Focused acceptance

The focused unit/control selection keeps repository thresholds at 100% statements, branches,
functions and lines for all seven changed backend files; no coverage waiver or baseline is used.
The explicit `tests/profiles/blue-whale-c06a.profile.js` runs the **actual Gaia V2 API**, independent
7-Zip listing and length-framed per-entry hashes, no-worker/fetch/WASM witnesses, descriptor/cleanup
ordering, actual mid-encryption cancellation and bounded resource cases.

Its test-owned worker reuses the unchanged reviewed C05 owned-process supervisor through a static,
asserted spawn binding to the single repository-owned C06 worker. No request chooses executable
source; the C05 operation worker is not executed as a substitute for Gaia integration.

Native fidelity expectations bind to the original generated photo, registry, config and retained
observation bytes plus prepared-authority descriptors, with exact sets, sizes and hashes. They are
not inferred from the exporter manifest being tested; only the outer manifest entry's bytes/hash are
derived from the returned manifest. A self-consistent manifest/decoded payload that differs from its
fixture must fail. Calibration verifies sources before and after the controlled fixture adjustment.

The native-lifecycle case also includes an explicitly component-only held-consumer codec probe:
an 8-MiB incompressible source must plateau before EOF, then fully resume and close when released.
Its discarded ciphertext is not a published Gaia archive or a filesystem-fault qualification. The
same case separately proves actual Gaia API mid-encryption cancellation and owned cleanup.

The full profile distinguishes exact aggregate bytes including manifest overhead, per-entry
and total-entry boundaries, near-cap incompressible success and ciphertext-overhead refusal. A partial
smoke run remains incomplete evidence. Experimental C05 budgets are retained rather than inflated.
Whole-server/native-process peak RSS, page cache/physical scratch high-water, other platforms,
physical storage faults and encrypted application restore remain unqualified.

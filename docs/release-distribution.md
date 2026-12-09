# Release and Distribution Design - Amora 2.0 A2-12 / A2-13

**Status:** design accepted; implementation and all real release operations remain paused.

This document is the contract for a future private Linux beta, not authority to generate a
signing key, publish an image, share a bundle, deploy a host, or restart a shared runtime. The
operator must explicitly approve each hard pause in [section 9](#9-hard-pauses).

## 1. Scope, current state, and non-goals

Gaia Terrarium Tracker currently supports a supervised source/Compose installation. It does not yet
have a release image, offline bundle, release verifier, installer, version endpoint, data-format
marker, or production migration protocol. A2-12 and A2-13 must preserve that honest boundary.

The target release sequence is:

1. private, digest-addressed internal images for a maintainer-controlled environment;
2. supervised fresh-install LAN bundles;
3. existing-data migration only after Blue Whale supplies a verified backup/preflight contract;
4. self-service beta only after supervised evidence exists.

The following are deliberately not part of this design:

- public image distribution, public signup, a hosted deployment, or a participant bundle;
- GitHub Actions signing, a repository-stored signing key, or a GitHub Actions secret containing a
  signing key;
- a claim that GitHub Artifact Attestations secure this private repository on its current plan;
- a blind `curl | sh` path, a user-supplied source checkout, or unreviewed host prerequisites;
- an automatic rollback following a data-format migration.

The descendant release prototype PRs (#213, #216, and #217) predate this corrected design. They
must be rebased, reconciled, and independently re-reviewed; none is approved merely because it is
stacked on this design PR.

### Release lineage after public source launch

The new public home has a rewritten lineage rooted at
`2e1281517bd2a91a64d6c1cc04b54d9657b9098a`. New source deliveries use fresh
`<git-common-dir>` coordination state and reservations, with `prepareReleaseSource` and
`release-plan` operating on new-lineage commits. Never import private old-lineage pins, receipts,
admin grants, or recovery stores into that context.

The original private repository retains original commit objects, tracking refs, and historical
records for non-mutating `release-plan`, `release-preview`, and rollback-evidence verification
of the latest pre-cutover release. `release-ledger.jsonl` bytes remain unchanged across lineages.
Preview and planning do not establish executable rollback or deployment authority.

## 2. Trust architecture

### 2.1 Two independent channels are mandatory

An archive, public key, installer, verifier, or instruction file delivered in the same directory
is one attacker-controlled channel. A `cosign.pub` file shipped beside a signature therefore is
payload, **not** a trust root.

Before receiving a first bundle, each named participant receives a release authorization record
(RAR) through a different authenticated owner-controlled channel. It contains:

| Field | Purpose |
| --- | --- |
| `release_id`, version, revision, and expiration | Identifies exactly one intended release |
| `signing_key_id` and SHA-256 fingerprint | Pins the self-managed public key |
| `manifest_sha256` | Pins the exact signed manifest |
| `verifier_version` and `verifier_sha256` | Pins the bootstrap verifier before it executes |
| supported architecture | Prevents an archive swap between host architectures |
| owner contact and revocation location | Gives the participant a safe failure path |

The participant obtains the RAR from the already verified owner contact, not a link or message
that accompanied the bundle. The bundle may carry a copy for convenience, but the installer must
reject it unless every security field matches the separately supplied RAR exactly. A changed key,
manifest, verifier, release ID, or expiry is a hard failure requiring owner contact.

This is intentionally a two-step first use, not an unsafe claim of one-command bootstrap. Once a
host has a verified trust record and verifier, later releases can use the normal installer flow.

### 2.2 Key ownership, rotation, and revocation

The private signing key lives only on an operator-approved offline release workstation. Its
generation method, encrypted storage, recovery procedure, and access review are a hard pause.
The key never enters Git, a container image, CI, or a participant bundle.

Key rotation creates a new key ID and a new RAR through the same independent channel. A participant
must never accept a replacement key solely because the new bundle says it is rotated. Revocation
invalidates every RAR for the affected key and release IDs; affected hosts stop at verification and
require a newly authenticated RAR. Historical public keys remain available for audit, but old RARs
are not implicitly trusted after their expiry or revocation.

### 2.3 Signature format and pinned Cosign tooling

Cosign is a release-workstation dependency only. It is not a participant-host prerequisite.
Implementation must pin the exact Cosign release, binary checksum, and command behavior in
`release-tools.lock`, then execute a fixture test against that binary before a real signing run.

The expected self-managed-key blob flow is:

```sh
cosign sign-blob --key "$COSIGN_KEY" \
  --bundle release-manifest.sigstore.json \
  --tlog-upload=false \
  release-manifest.json

cosign verify-blob --key cosign.pub \
  --bundle release-manifest.sigstore.json \
  --insecure-ignore-tlog \
  release-manifest.json
```

The fixture must prove that this exact pinned version supports these options, works without a
network connection at verification time, rejects altered manifest bytes, and produces a bundle
whose public-key fingerprint matches the RAR. An implementation must not substitute the older
detached-signature syntax or silently omit an unsupported option. `--insecure-ignore-tlog` is
required because the signing command intentionally creates no Rekor entry. It only disables an
unavailable transparency-log check; it never replaces the RAR-pinned key, manifest hash, or
signature verification.

## 3. Release artifacts and supported hosts

### 3.1 Complete signed inventory

Every executable or configuration artifact is covered by `release-manifest.json`; a manifest that
covers only the Docker archive is invalid. A future per-architecture bundle has this shape:

```text
terrarium-tracker-<version>-<arch>/
  release-manifest.json
  release-manifest.sigstore.json
  cosign.pub
  release-verify-<arch>
  install.sh
  compose.yaml
  compose.env.example
  terrarium-tracker-<version>-<arch>.docker.tar
  sbom.spdx.json
  provenance.json
  OFFLINE-VERIFY.md
```

The manifest has an integer `release_schema_version`, a release ID, app revision, architecture,
data-format compatibility range, and a `files` array. Each file entry records a normalized
relative path, byte length, SHA-256, and purpose. The image entry additionally records the
versioned local tag and expected image ID. It rejects paths outside the bundle, duplicate paths,
symlinks, extra executable files, and bytes that differ from the manifest.

`cosign.pub`, `release-verify-*`, `install.sh`, `compose.yaml`, and
`compose.env.example` are all ordinary signed payloads. Their integrity becomes meaningful only
after the RAR pins the key and verifier independently.

### 3.2 Bootstrap verifier

The initial bootstrap uses a small, architecture-specific static `release-verify` program. It
uses a maintained Cosign verification library rather than hand-rolled signature cryptography.
The RAR pins its exact SHA-256; before running it, the participant runs the host's standard
`sha256sum` against the separately received RAR. The verifier then:

1. checks the RAR expiry, architecture, verifier hash, manifest hash, and public-key fingerprint;
2. verifies the Cosign manifest bundle without a network connection;
3. streams and checks every manifest file before executing `install.sh` or loading an image;
4. rejects unexpected files, unsafe paths, and all mismatches with a copyable failure code.

Choosing the implementation language, reproducible build toolchain, and maintained verification
library for `release-verify` is an explicit A2-12.5 design gate. No bundle implementation starts
until that choice has an owner-approved threat review and a repeatable binary-build test.

### 3.3 Supported-host contract

Supported hosts are Linux x86_64 or arm64 systems with:

- Docker Engine running;
- the Docker Compose plugin (`docker compose`);
- standard `sha256sum` for first-use verifier bootstrap;
- a non-root user already authorized to use Docker;
- an owner-created installation directory and bind-mounted data directories.

Node.js and Cosign are not supported participant-host prerequisites. The bundle includes its
verified Compose file and configuration template; no participant must reconstruct Compose from a
checkout, web page, or memory. Docker Engine or Compose installation is an out-of-band host setup
task, never an action performed by the bundle installer.

## 4. Internal and offline delivery lanes

| Lane | Purpose | Release identity | Trust boundary |
| --- | --- | --- | --- |
| Internal registry | Maintainer-controlled image use | Registry digest plus the release manifest | Authenticated registry access and operator review |
| Offline bundle | Supervised participant LAN install | RAR-pinned signed manifest, archive hash, and local image ID | Independent RAR channel plus verified local payload |

The registry tag is human-readable convenience only. It is never the security identity: every
internal deployment records a digest, and every offline deployment records a signed archive hash
and loaded image ID. A release workflow must reserve a unique release ID in a durable release
ledger before publication and refuse re-use. The workflow must fail closed if it cannot establish
whether the ID is unused.

GitHub Artifact Attestations are not available for private repositories on GitHub Free, Pro, or
Team plans. Therefore the design does not use `actions/attest-build-provenance`, `gh attestation
verify`, or an unavailable GitHub attestation as a release gate. SBOM and provenance may be
generated as signed release artifacts, but are evidence only until a separately implemented,
tested verifier gives them an explicit enforcement role.

Actual registry publication is a manual, operator-approved operation. It is not a required CI
check and it must not run on pull requests or ordinary pushes.

The implemented A2-12.3 preparation path and EV-04 dual-namespace cutover preparation reserve a
release identity in the git-tracked ledger, then validate that existing reservation before a manual,
non-publishing multi-architecture dry run. The closed repository policy (`lib/image-repository-policy.js`)
defaults to `old` (`ghcr.io/mv2sa/terrarium-tracker`) and supports `gaia` (`ghcr.io/mv2sa/gaia-terrarium-tracker`),
failing closed on any other input. Compose `internal` mode accepts only digest-addressed images for
both namespaces (`^ghcr\.io\/mv2sa\/(?:terrarium-tracker|gaia-terrarium-tracker)@sha256:[a-f0-9]{64}$`).
Release reservation convenience checks inspect both namespaces and git tags on origin. The workflow
has `contents: read` only, produces a disposable OCI output, and removes it on both success and
failure. It has no registry login, image/tag/ledger write, signing, artifact upload, or GitHub-native
attestation step. A blocking static parity check rejects those operations and keeps the workflow and
local fallback aligned with their shared command contract. A read-only verifier
(`scripts/release-ci/verify-dual-image.js`) verifies both repository tags and digests across four
raw index references (`docker buildx imagetools inspect --raw`), checks multi-arch platform descriptor
parity (`linux/amd64` and `linux/arm64`), permits only recognized BuildKit attestations, and emits
sanitized rollback JSON without executing live network queries during CI.

The homelab server is the sole known live deployment pulling the old private GHCR path, and the
current workstation is the intended eventual manual publisher. This topology is architectural
planning input only—not authorization for image publication, credential configuration, workflow
dispatch, host restart, deployment migration, or repository renaming. Publication commands and
migration runbooks are deliberately omitted; see [`docs/features/evergreen-ghcr-cutover.md`](features/evergreen-ghcr-cutover.md)
for the verification contract, while real publication and shared-runtime restart remain governed by
the [section 9](#9-hard-pauses) hard pauses.

## 5. Verified installation and privilege boundary

The installer is invoked only by `release-verify` after the complete inventory verifies. It runs
as the invoking non-root user and must never call `sudo`, change group membership, recursively
`chown`, or install Docker/Compose. If host administration is needed, the owner performs it
outside the bundle and reruns verification afterward.

The install command accepts an explicit new installation root and explicit existing data paths.
Before any write, it:

1. canonicalizes each path without following a final-component symlink;
2. rejects duplicate, nested, root, home-root, or symlinked installation/data paths;
3. creates only new directories below the verified installation root;
4. refuses to overwrite `.env`, Compose state, or a prior release record without a separate
   explicit update action;
5. checks that the verified image's fixed non-root UID:GID can access the supplied data paths
   without mutating their ownership.

The checkout Compose file defaults to a root-compatible development build while existing bind
mount ownership is still migrated. Its `TERRARIUM_IMAGE_MODE` policy accepts only the development
build tuple, a digest-addressed internal runtime tuple, or an architecture-suffixed offline runtime
tuple with pulling disabled; `npm run check:compose-env` rejects mutable or mixed-mode values. The
verified installer will write the internal/offline tuple atomically, use `docker compose up -d
--no-build`, and preserve the Docker network MTU at `1280` or lower. The installer creates a
`.env` with `0600` permissions and cryptographically random bootstrap material, keeps secrets out
of logs, and does not print generated credentials.

Only after verification does it run `docker load`, inspect the selected image, and require that
its image ID and local tag equal the manifest. It writes a durable release journal, then runs
`docker compose up -d --no-build`. The read-only `/api/version` endpoint is explicitly exempted
from Local Auth for pre-login health checks and returns only version, revision, data-format, and
uptime metadata; it exposes no path, credential, image reference, or personal data.

## 6. Update, recovery, and rollback contract

### 6.1 Durable journal and locking

One release operation may run per installation root. The lock and journal reside under that root,
not in terrarium data. Journal transitions are `prepared`, `verified`, `starting`, `healthy`,
`rollback-starting`, and `resolved`. Each transition uses a temporary file, `fsync` of the file,
atomic rename, and `fsync` of the parent directory.

On restart, the installer reads the journal before touching Compose. It resumes only the recorded
health or rollback action; it never repeats a completed update, generates a new secret, or
rewrites data paths. A malformed journal fails closed and gives the owner its location and the
verified release IDs needed for recovery.

### 6.2 Data-format compatibility

The signed manifest declares `min_supported_app_data_format_version` and
`max_supported_app_data_format_version`. Before a switch, the installer reads the current
on-disk marker using a read-only compatibility probe from the verified target image. A missing,
malformed, or out-of-range marker blocks update and rollback. A fresh installation may initialize
format version 2 only after healthy startup or a verified supervised migration has created the
marker.

A populated legacy or format-1 checkout may move to format 2 only through the journaled supervised
operation. The app is stopped first; the target image produces a deterministic occupancy-schema-v2
plan binding registry, exact source and expected output bytes, installation timezone, and one frozen
instant. Before any mutation, the operation verifies notes backup/restore preview, exact migration-
owned preimages, authority snapshot, old-image/config artifacts, space, Pi continuity, and UID/ACL
preparation. It then fsyncs `migration.state=in_progress` together with
`incompatible_writes=true`; only after this irreversible boundary may the dedicated target-image CLI
write baselines/Markdown/aliases/manifests. Normal server and catch-up startup never migrate.

After all planned output hashes verify, the marker is exclusively created at format 2 or advanced
from an exact format-1 preimage through a marker-specific CAS, bound to operation and plan hashes.
The ordinary format-2 probe must then report `migration_required=false` before target startup.
Automatic old-image rollback is permanently forbidden after the migration boundary. Recovery is
either target resume, or explicit operation-and-backup-confirmed targeted restoration of only the
migration-owned registry/baseline/Markdown/terrarium-manifest/marker preimages; observations, auth,
and sensor authority are never restored by that path.

For a populated installation, an update is permitted only after the versioned Blue Whale
preflight reports a current verified backup and enough space for the operation. The installer
does not treat a printed reminder as a substitute for this gate. The journaled Evergreen format-2
operation is the current internal existing-data interface; it is not a general participant installer
or permission to bypass the release pauses below.

Automatic health rollback is allowed only when source and target both support the same current
data format and the target reports no migration. A format-changing migration is a supervised,
explicitly confirmed operation. If it fails after changing data, the installer does not start an
older image: it stops, preserves the journal, and directs recovery from the verified backup.

### 6.3 Data ownership and failure behavior

Update and rollback never delete, recreate, rename, or recursively alter real bind-mounted data.
Disk-full, image-load, journal, health, or compatibility failures remain visible and preserve the
current data directories. A first install that fails health may remove only directories newly
created under its installation root; it must not loop or claim rollback succeeded.

## 7. Implementation slices and acceptance gates

| Slice | Scope | Required evidence |
| --- | --- | --- |
| A2-12.0 | This design and tracker contract | Documentation, tracker/index checks, threat review |
| A2-12.1 | Reproducible non-root image | Locked dependencies, pinned base digest, UID/GID test, no release push |
| A2-12.2 | Verified Compose/runtime policy | Signed Compose inventory, local-tag/pull-policy tests, MTU preservation |
| A2-12.3 | Internal release preparation | Durable unique-release ledger and manual non-publishing OCI dry run; no GitHub private attestation dependency |
| A2-12.4 | Per-architecture archive export | Archive/image-ID/checksum fixtures; no participant delivery |
| A2-12.5 | Manifest, static verifier, and signature protocol | Approved verifier toolchain, RAR mismatch tests, exact pinned-Cosign fixture |
| A2-12.6 | Offline key procedure | Explicit owner approval of key generation/storage; no key in repository or CI |
| A2-12.7 | Bundle assembly | Signed complete inventory and two-channel bootstrap rehearsal on disposable hosts |
| A2-12.8 | Reproducibility evidence | Repeatable verifier build and signed SBOM/provenance comparison |
| A2-13.1 | Fresh-install installer | Path containment, non-root, no-overwrite, and verify-before-load tests |
| A2-13.2 | Version/health endpoint | Pre-auth privacy tests and health checks at configured port |
| A2-13.3 | Configuration generation | Secret permissions, no placeholder values, no log disclosure |
| A2-13.4 | Release journal/recovery | Lock, crash-resume, fsync-order, and idempotency tests |
| A2-13.5 | Format-equal update/rollback | Health failure rollback with real bind mounts unchanged |
| A2-13.6 | Existing-data compatibility gate | Unknown/range/migration refusal and Blue Whale preflight integration |
| A2-13.7 | Supervised evidence | Disposable amd64 and arm64 fresh-install/update rehearsal before any participant bundle |

Every implementation PR must run focused tests, the complete local CI suite on its final SHA, and
the applicable threat review. A real registry push, signing key, bundle transfer, deployment, or
shared-server restart is never test evidence and requires the matching pause approval.

## 8. Threat model

| Threat | Required mitigation |
| --- | --- |
| Bundle and public key replaced together | Independent RAR pins the key, manifest, and verifier before any payload executes |
| Verifier replaced in the bundle | Participant checks verifier SHA-256 against the separately received RAR |
| Installer or Compose file replaced | Complete signed inventory is verified before either is used |
| Private-repository attestation unavailable | No GitHub Artifact Attestation is claimed as a gate; release trust remains local and explicit |
| Host lacks Node or Cosign | Neither is a participant-host dependency; the verified static verifier owns signature checking |
| Host-path or privilege escalation | No sudo/chown/install operations; canonical path containment and explicit data-path checks |
| Registry tag reuse | Unique durable release ID and digest/image-ID recording; tags are not trusted identities |
| Data loss after a migration | Mandatory Blue Whale backup preflight, signed format ranges, and no automatic post-migration rollback |
| Crash during update | Locked, fsync-backed state machine resumes only recorded pending work |
| Disk full or health failure | Fail visibly without data deletion; auto-rollback only for format-equal, non-migrating updates |

## 9. Hard pauses

The owner must explicitly approve before:

1. selecting and building the static verifier toolchain;
2. generating a signing key or deciding its encrypted offline storage and recovery procedure;
3. creating a real registry image or signing a real manifest;
4. sharing a RAR or bundle with any participant;
5. selecting a hosted deployment, storing deployment credentials, or sending an external invite;
6. running a supervised installer on real participant data or hardware;
7. restarting or tearing down the shared product server.

No design merge changes these pauses.

## 10. References

- Sigstore blob signing and verification:
  <https://docs.sigstore.dev/cosign/signing/signing_with_blobs/>
- Sigstore self-managed signing keys:
  <https://docs.sigstore.dev/cosign/key_management/signing_with_self-managed-keys/>
- Docker multi-platform builds:
  <https://docs.docker.com/build/ci/github-actions/multi-platform/>
- Docker image exporters:
  <https://docs.docker.com/build/exporters/oci-docker/>
- Docker Compose plugin installation:
  <https://docs.docker.com/compose/install/>
- GitHub Artifact Attestation availability:
  <https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations>
- Project contracts:
  [`docs/features/evergreen-ghcr-cutover.md`](features/evergreen-ghcr-cutover.md),
  [`docs/projects/project-amora-2.md`](projects/project-amora-2.md), and
  [`AGENTS.md`](../AGENTS.md)

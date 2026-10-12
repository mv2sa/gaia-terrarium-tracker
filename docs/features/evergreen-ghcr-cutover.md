# Dual-namespace GHCR cutover and verification contract

Feature-specific contract for dual-namespace GitHub Container Registry (GHCR) image distribution,
environment validation, release reservation, and read-only verification during Project Evergreen
Phase EV-04.

This document defines the interface and verification semantics for supporting both the historical
and new Gaia package paths without executing any publication, credentialed registry operations,
shared-runtime restarts, or repository rename operations.

## 1. Closed repository policy and selectors

Image repository resolution is centralized in `lib/image-repository-policy.js` and provides a
strictly closed mapping:

| Selector | Resolved repository | Status |
| --- | --- | --- |
| `old` (or omitted/undefined) | `ghcr.io/mv2sa/terrarium-tracker` | Default historical repository |
| `gaia` | `ghcr.io/mv2sa/gaia-terrarium-tracker` | Future Gaia repository |

Any unrecognized selector, empty string, non-string type, or alternative namespace throws an
immediate error (`Invalid image repository selector`) and fails closed. The default selector remains
`old` across all consumers until migration is authorized.

## 2. Compose runtime mode image allowlist

The Compose preflight validator in `scripts/check-compose-env.js` enforces strict allowlists for
`TERRARIUM_IMAGE_MODE`:

- **`internal` mode:** Accepts only immutable, digest-addressed images matching
  `^ghcr\.io\/mv2sa\/(?:terrarium-tracker|gaia-terrarium-tracker)@sha256:[a-f0-9]{64}$`. Mutable
  tags, arbitrary third-party repositories, malformed digests, and non-pinned UID/GID configurations
  are rejected.
- **`development` mode:** Preserves the local build tuple (`terrarium-tracker-dev:<tag>`).
- **`offline` mode:** Preserves architecture-suffixed bundle images (`terrarium-tracker-beta:<semver>-<arch>`).
- **Invariants:** Container identifiers (`terrarium-monitor`), Dockerfile source metadata,
  Compose networking behavior, and the Tailscale-compatible MTU limit (`1280`) remain unchanged.

## 3. Non-publishing release dry runs

Release dry-run tooling (`.github/workflows/release-dry-run.yml` and `scripts/release-ci/local-dry-run.sh`)
produces disposable local multi-architecture OCI archives (`type=oci`) to validate build definitions
without network publication:

- No registry authentication (`docker login`, `gh auth login`, or `docker/login-action`).
- No publication or push operations (`--push`, `push: true`, `docker push`, `oras push`, `skopeo copy`, or `docker buildx imagetools create`).
- No workflow token escalation (`packages: write` or `contents: write` are forbidden; workflow is restricted to `contents: read`).
- No ledger mutations during dry runs.
- Blocking parity verification (`scripts/release-ci/dry-run-parity.js`) runs in CI to guarantee that
  the workflow and local fallback script remain synchronized with `scripts/release-ci/command-manifest.js`.

## 4. Dual-namespace release reservation

Before any release build, `scripts/release-ci/reserve-release-id-cli.cjs` reserves a strict SemVer release
identity in `release-ledger.jsonl`. When convenience registry checks are enabled, the reservation
service checks both `ghcr.io/mv2sa/terrarium-tracker:<version>` and
`ghcr.io/mv2sa/gaia-terrarium-tracker:<version>` for collision, alongside git tags on `origin`. The
append-only git-tracked ledger remains the sole durable authority for release identities.

## 5. Read-only dual image index verifier

The verifier script `scripts/release-ci/verify-dual-image.js` inspects published multi-arch image
indexes across both namespaces without mutating any state.

### 5.1 CLI invocation

```sh
node scripts/release-ci/verify-dual-image.js \
  --version <reserved-semver> \
  --expected-digest <sha256:64-hex> \
  [--ledger <path-to-release-ledger.jsonl>]
```

### 5.2 Verification protocol

1. **Reservation check:** Confirms the version exists in `release-ledger.jsonl` with valid SemVer and 40-character commit SHA.
2. **Four raw index inspections:** Calls `docker buildx imagetools inspect --raw` for exactly four references:
   - `ghcr.io/mv2sa/terrarium-tracker:<version>`
   - `ghcr.io/mv2sa/gaia-terrarium-tracker:<version>`
   - `ghcr.io/mv2sa/terrarium-tracker@<expected-digest>`
   - `ghcr.io/mv2sa/gaia-terrarium-tracker@<expected-digest>`
3. **Root digest matching:** Hashes raw payload bytes from each inspect call with SHA-256 and verifies exact match against `--expected-digest`.
4. **Platform descriptor validation:** Strict parsing ensures the index contains exactly one `linux/amd64` and one `linux/arm64` runnable manifest descriptor.
5. **Attestation handling:** Only recognized BuildKit attestations (`platform: unknown/unknown`, `annotations["vnd.docker.reference.type"]: "attestation-manifest"`) referencing one of the two runnable platform digests are permitted.
6. **Child digest parity:** Verifies that child platform manifest digests for `linux/amd64` and `linux/arm64` are identical across all four inspected references.

### 5.3 Output structure

On success, the verifier emits sanitized JSON to standard output:

```json
{
  "schema_version": 1,
  "version": "2.1.0",
  "revision": "37cda38171050a49852230492cbdaee0ef1c6d12",
  "index_digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "platforms": {
    "linux/amd64": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    "linux/arm64": "sha256:2222222222222222222222222222222222222222222222222222222222222222"
  },
  "old_ref": "ghcr.io/mv2sa/terrarium-tracker@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "new_ref": "ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "cutover_target": "ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "rollback_target": "ghcr.io/mv2sa/terrarium-tracker@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

### 5.4 Test evidence policy

Live network registry queries are strictly forbidden as CI or PR acceptance evidence. Verifier unit
and integration tests (`tests/verify-dual-image.test.js`) execute using mocked inspection runners
and deterministic synthetic payload fixtures only.

## 6. Operational context and pause boundaries

- **Deployment topology:** The homelab server is the sole known live deployment pulling the historical
  image path. The maintainer's primary workstation is the intended eventual publication client.
- **Planning input only:** Recording deployment topology and workstation roles is architectural planning
  input only. It does NOT constitute authorization for image publication, credential configuration,
  workflow dispatch, homelab host restart, production migration, or repository renaming.
- **Hard pauses:** All operational execution remains governed by the hard pauses defined in
  [`docs/release-distribution.md §9`](../release-distribution.md#9-hard-pauses). Publication commands
  and migration runbooks are deferred until explicit pause approvals are granted.

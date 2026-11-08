# Blue Whale C05-a — Ubuntu AES-ZIP feasibility probe

## Scope and status

This is the contract for an isolated, generated-data candidate experiment, not Gaia product AES
support. The bounded slice is implemented, independently reviewed and approved, with focused tests
passing; its exact evidence and remaining limits are recorded in the tracker. Major CI,
full-suite/release gates, publication, merge and deployment require a later explicit Owner green light.
Actual commands, pins, results and remaining limitations belong in the
[canonical tracker](../projects/project-blue-whale.md).

The Owner amended the blocking verification target to Ubuntu when the assistant cannot independently
exercise the original macOS target. This environment has no available macOS runtime. Gaia's existing
plain-archive controls and Linux 7-Zip are therefore the local controls. Windows/WinZip and macOS/Keka
application compatibility remain deferred and unqualified, not passed or necessary to run Gaia's
Ubuntu server. No library or new archive format is adopted by this experiment.

## Observable result

- An explicitly pinned candidate creates AES-256 ZIP and Linux 7-Zip independently reads it.
- Linux 7-Zip creates AES-256 ZIP and the candidate independently reads it.
- Every selected generated entry matches its expected normalized name, byte length and SHA-256 after
  authenticated completion. An internal library round trip or successful process exit alone is not proof.
- File-backed/chunked input and output expose streaming, backpressure and cancellation behavior at
  the recorded probe sizes. This does not qualify the full 512-MiB operating envelope or complete C05-b.

The existing plain archive/streaming/cleanup/V1-reader/V2-writer tests remain independent controls.
They do not become AES evidence merely because the same fixtures are used.

## Fixed safety constraints

- Reuse a mature candidate; do not implement cryptography. Reject ZipCrypto and weaker encryption.
- Keep production quotas unchanged: 5,000 entries, 50 MiB per entry and 512 MiB total/upload. Private
  test limits can be lower, never higher. Check both metadata and actual streamed-byte growth.
- Generate disposable passwords in memory. Never place passwords in arguments, environment values,
  plaintext files, shell interpolation, reports, logs or assertion dumps. Do not claim guaranteed
  erasure of JavaScript strings.
- Prove the selected 7-Zip version's safe password-input channel before running the native matrix.
  A missing or unsuitable artifact is a typed blocked/nonzero result, not a skipped pass or an installer.
- Preserve existing path, normalized-duplicate, symlink, size/count and ownership boundaries. Do not
  let independent-tool extraction of an unvalidated archive write arbitrary filesystem destinations.
- Decrypted data remains private and unverified until authentication and fidelity checks complete.
  Wrong passwords, deliberate ciphertext/authentication-tag corruption and truncation cannot produce
  a verified-success artifact. Header corruption alone is not an authentication proof.
- Cancellation must settle the owned stream/process and preserve sources and foreign sentinels.
  Cleanup removes only created resources; cleanup failures cannot mask the primary classification.
- AES ZIP leaves filenames and central-directory metadata visible and potentially mutable. Path
  validation is an application boundary, not a claim that AES authenticates the entire ZIP container.

## Isolation and evidence

Candidate packages/binaries live in the separately authorized private artifact workspace. The
production dependency graph, current archive readers/writers, key storage, C08 evidence and source
delivery journals are not changed. Test-only helpers and an explicitly invoked profile own the probe;
there is no new runtime service, default-enabled job, archive framework or recovery harness.

Evidence must distinguish exact versions and verified hashes from version strings alone; generated
positive/negative cases from live/private data; focused diagnostics from major CI receipts; and
observed small-probe behavior from full-limit resource qualification. Reports contain only sanitized
pins, case outcomes, counts/hashes and measured limits. They never contain passwords or payload bytes.

Completion of this bounded candidate-evidence card does not select a library or authorize C06
encryption integration, C07 key lifecycle, backup activation, live-data recovery, scheduling,
retention, schema/trust migration or C09 physical/NAS qualification.

## Explicit local commands

Use the existing locked project toolchain; these commands do not install candidate packages. Prepare
the separately approved private artifact root from the exact public pins and restrict its directories
to mode `0700`. Do not point the root at live notes or application-data directories.

```sh
node node_modules/jest/bin/jest.js --runInBand --coverage=false \
  --runTestsByPath tests/blue-whale-c05a.test.js

# C05_ARTIFACT_ROOT is a nonsecret path to the separately verified private tools.
C05_ARTIFACT_ROOT="$PRIVATE_C05_ARTIFACT_ROOT" \
  node node_modules/jest/bin/jest.js --runInBand --coverage=false \
  --testMatch '**/tests/profiles/blue-whale-c05a.profile.js' \
  --runTestsByPath tests/profiles/blue-whale-c05a.profile.js
```

The explicit profile creates only private generated fixtures and sanitized reports under that root.
It accepts a case row only after case cleanup, removes the owned probe root before publishing a
passing report, and throws on cleanup failure while recording incomplete evidence. A selected run or
incomplete case set cannot claim the full local profile passed. Preserve the command's exit status as
well as the report; a report is not an independent review, major-CI receipt or delivery authorization.

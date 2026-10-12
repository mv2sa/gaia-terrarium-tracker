# BW-C20 fixture-only native-ledger pilot evidence and research evaluation

## Authorization and governance

The Owner decisions recorded in the [Blue Whale tracker](../projects/project-blue-whale.md)
authorize generated-fixture research: explicit new-version schema design, transaction-final
positive witnessing, incremental-verification comparison, measurement before limits, and
retention of both candidate repositories (Restic and BorgBackup). This document and its companion
curated receipt [`docs/features/blue-whale-bw-c20-native-ledger-pilot-receipt.json`](blue-whale-bw-c20-native-ledger-pilot-receipt.json)
record the captured experimental evidence from the frozen integrated non-injected candidate run
following git stash mode normalization. Historical evidence from the initial pre-normalization
capture is preserved in companion receipt [`docs/features/blue-whale-bw-c20-native-ledger-pilot-capture-7581fca-receipt.json`](blue-whale-bw-c20-native-ledger-pilot-capture-7581fca-receipt.json).

**Production F/I, live schema migration, archive activation, deployment, and engine/format adoption
remain strictly HELD.** This research is an extension of the existing third durable-admission
harness, not a fourth harness or a 21st workpackage. Application runtime modules, production openers,
live database files, credentials, and deployment configurations are unchanged.

## Execution CLI, source provenance, and raw artifact hashes

### Non-injected CLI execution

The parent integration lane executed the default non-injected durable-admission runner with exit
code `0`:

```sh
node tools/blue-whale/bw-c20-durable-admission/run.js \
  --component-comparison \
  --execute \
  --scratch-root <freshprivate> \
  --tools-dir <verified> \
  --scales 128,512,2048 \
  --cuts 2 \
  --engines restic,borg \
  --trace-mode classic
```

### Source tree provenance and integrity closure

- **Authoritative code-tree digest:** `9dfc89ef3271551d898e00931642468d167c7ddcbe1cbd07d2211b7aea9da7b1`
- **File count:** 559 files under algorithm `sha256-root-relative-v2+scope`
- **Descriptive Git base HEAD:** `df65aca72a7022a15d8bc867dfd8664151309145` (`dirty: true`; descriptive only — the code-tree digest is the sole authoritative identity and is not commit-qualified)
- **Closure verification:** Source code unchanged (`codeUnchanged: true`); pre-run and post-run source closures and manifests are identical. Declared report, source manifests, and measurement references were checked; credentials and live keys were never inspected.

### Exact raw artifact digests

Every raw artifact produced by the frozen research run was independently verified against its
SHA-256 digest before curation:

| Artifact | Location in frozen evidence root | SHA-256 Digest |
| --- | --- | --- |
| Component comparison raw report | `component-comparison.raw.json` | `b504b273a2ea3fc7b438ce6808607b96bbd51375d9e384ae022a29aa075fa26e` |
| Pre-run source manifest | `source-manifest.pre.json` | `ffd8fae81054d3750b11815ae02d92f951bfdb33a6d637b628e0f553e7bb5164` |
| Paired cost receipt | `costs/paired-cost-receipt.json` | `41ff25d46ccd291918f79f2dc92a2af6c43881ce300aee6fc2ed0bb878391d42` |
| Pre-run provenance | `costs/.pre-run-provenance.json` | `4f56b1d6e4319ee3299e8ca5686a63f53ad355727cc8999a53c12a39ffbffcdd` |
| Post-run provenance | `costs/.post-run-provenance.json` | `4f56b1d6e4319ee3299e8ca5686a63f53ad355727cc8999a53c12a39ffbffcdd` |

## Database scopes and named dependency-injection cohorts

Four database accounting and qualification outcomes remain distinct:

1. **Structural coverage:** The canonical 47-table inventory remains binding: 34 active included
   tables, seven historical migration tables with explicit blocked-mutation dispositions, and six
   dropped table touches contributing table-name touches only without payload. All 41 projected typed
   tables and 98 original triggers are preserved verbatim.
2. **Exercised in frozen runner:** The runner exercises real native methods through dependency-injection
   seams for ingest batches, Purpose updates, observation appends, and resident-profile put (profile
   delete is exercised in control cut C2).
3. **Supported research cohort:** Qualified in focused test suites: ingest gaps, Purpose, rename,
   and assignment lifecycle phase boundaries, including accepted-receipt versus blocked-commit
   isolation.
4. **Current native admission:** Evaluated as **`BLOCKED`** (`fullPointAdmission: false`). Candidate
   research schema V11 is admitted only by the tools-owned research opener; the unchanged production
   opener rejects research schema V11.

## Dual-engine component reconstruction and control comparison

The experiment verified component reconstruction against an independent source oracle across both
candidate storage engines using Linux bubblewrap (`bwrap`) child namespace isolation.

### Candidate repository engine pins

- **Restic:** 0.19.1 (SHA-256 `20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639`)
- **BorgBackup:** 1.4.5 (SHA-256 `1410e28609be3080d0e3ab27a78f5c586a29fd0c75c2aa6415fcde1293bcd923`)
- Both engines are retained as research candidates; performance ranking remains `NOT_RANKED`.

### Namespace isolation and source denial

All child extraction and reconstruction phases executed under bubblewrap isolation. All six checked
source paths were positively denied inside the child namespace (`sourceDenied: true`,
`pathsCheckedCount: 6`, `allDeniedInChild: true`). The child reconstructed files exclusively from
the repository transport payload.

### Cut reconstruction and earlier-cut preservation

- **Cut 1 (C1):** Reconstructed all 41 projected typed tables and seven declared file fixtures
  (`N` observations and baselines, `R` active and archived profiles). Legacy Class A framed table-root
  equality and Class B content equality matched for both Restic and Borg.
- **Cut 2 (C2):** Reconstructed all 41 projected typed tables and six declared file fixtures
  (`resident-forest-1-archived.json` was deleted via native profile delete). Legacy Class A and
  Class B equality matched for both Restic and Borg.
- **C1 reconstructed again AFTER C2:** Re-extracted Cut 1 from the repository after Cut 2 was
  already committed. All 41 tables and all seven original files matched. Archive IDs matched the
  original C1 IDs exactly for both engines:
  - Restic C1 archive IDs: application `87cd58a27896f07e99227c6843103aada92d0310e93456c0ba33ce3f190765d8`,
    media `b46e9dc308d4ee722f7201842af18412a589bbc19df9de141c10609a9abc71c8`
  - Borg C1 archive IDs: application `501f2ef343b7bec611c58de4ceb054d2f0d7de2407251313f6fa1d63fdcfeaf6`,
    media `1e62d8aa16024aee27cc7cc8a80bf8a9b19e1029b36d863a144f5e6492489222`
  - Restic C2 archive IDs: application `638e54e9f9d55035f209e4b57e04f938d74b1b0d746e703a9831bc8c65f27dd5`,
    media `5999c18845751bf0f413bb47367e69ccad7f7b7846ef92b176325b534f6f7070`
  - Borg C2 archive IDs: application `1ce8fb4c95f2a5167d2b1e5aa066c06c56ad4df570e8e804736f0423841c5461`,
    media `1f916b61ecdfbb62702b29327b2c044ef011282808ba86063f4eef6c4efb9f58`
- **Independent source oracle:** Cut 2 comparison verified against source oracle snapshot
  `oracle-bb96580562230881a00500c6df73cbc3bf2857d7b888cff2310602a53eab4fa4`, independently pinned
  at C2's source state. C1's separate oracle was pinned before C2 mutations; both were materialized
  later from their held SQL and file handles.
- **Media entity T:** Source private `.bw-research-incarnation` is excluded from portable content, and
  the separate neutral control-media artifact manifest carries no source `T` entity, publication, or
  cursor; the private source incarnation marker and control-media artifact are not conflated.
- **Idle component C3:** Verified that an idle cut produces unchanged cursors (`authority seq 4`,
  `files seq 5`) and null fragments; it carries metadata only.
- **Base hydration:** Fresh positive component base hydration remains **UNQUALIFIED** pending a trusted
  handoff contract; native writer process continuity measurements do not qualify cross-process base
  hydration.

## Paired writer cost measurement (six cells)

The cost measurement protocol evaluated six cells across three history scales (128, 512, 2,048
pre-existing events) and two process conditions (fresh worker processes versus reused single process),
producing 12 matched variant streams.

### Workload and measurement protocol

- **Step 1 (Warm-up):** Charged and reported separately. Executes startup, health validation, initial
  state digest, warm-up preparation, warm-up native write, witness read, and warm-up state digest.
- **Step 2 (Measured Delta):** Evaluates a fixed 32-event ingest batch, Purpose update, observation
  append, and profile PUT only (profile delete is exercised in control cut C2). Public intent input
  size is identical across variants: 16,587 bytes for scales 128 and 512; 16,619 bytes for scale 2,048.
- **Process condition separation:** Fresh execution spawns three distinct worker processes for warm-up,
  measured write, and idle inspection; reused execution executes all phases within a single long-lived
  process.
- **Ingest ACK scan:** The native ACK-history scan is explicitly included in the measured native write
  window; it is not hidden in setup.
- **Controlled classic I/O:** Every window and root trace envelope verified an exact 42-byte
  read in `probe.trace`.
- **Artifact audit:** An exhaustive audit verified 180 total window artifact references (36 window
  references × 5 artifact references: config, output, trace, time, calibration) and 102 unique physical
  artifact hashes (96 worker files: 24 workers × 4, plus 6 calibration probe traces) under the known cell
  roots.

### Measured signed deltas (coupled minus bare)

The table below reports exact observed values from `costs/paired-cost-receipt.json`:

| Cell | Scale | Process Condition | Wall Duration (ms) | Root CPU (ms) | User CPU (ms) | Sys CPU (ms) | Source Reads (B) | DB/WAL Reads (B) | DB/WAL Writes (B) | Logical Hashed (B) | Write-Window Bare Max RSS (KB) | Write-Window Coupled Max RSS (KB) |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 128-fresh | 128 | fresh | 121.39180900000001 | 65.743 | 50.388 | 15.355 | 827 | 7738 | 70040 | 1497848 | 83048 | 95344 |
| 128-reused | 128 | reused | 111.55902999999999 | 50.925000000000004 | 42.249 | 8.676 | 827 | 7738 | 70040 | 1497848 | 84672 | 100632 |
| 512-fresh | 512 | fresh | 108.77968 | 64.198 | 53.157999999999994 | 11.04 | 827 | 7738 | 70040 | 1497848 | 95888 | 101320 |
| 512-reused | 512 | reused | 118.711971 | 50.609 | 40.854000000000006 | 9.754999999999999 | 827 | 7738 | 70040 | 1497848 | 100668 | 122188 |
| 2048-fresh | 2048 | fresh | 117.819782 | 59.30200000000001 | 52.87800000000001 | 6.424 | 827 | 7738 | 70040 | 1497947 | 123124 | 129096 |
| 2048-reused | 2048 | reused | 104.64507700000001 | 48.364999999999995 | 43.985 | 4.38 | 827 | 7738 | 70040 | 1497947 | 136284 | 143752 |

- In all six cells, signed source reads are exactly **827 B** (2,530 B coupled minus 1,703 B bare).
- In all six cells, signed DB/WAL reads are exactly **7,738 B** (7,738 B coupled minus 0 B bare).
- In all six cells, signed DB/WAL writes are exactly **70,040 B**.
- Signed source writes are **0 B** (both bare and coupled wrote 771 B).
- Bare witness reads/writes and staging writes remain **null** (not measured zero).
- Write-window cumulative maxRSS is recorded per Linux kernel `rusage` semantics without subtraction or synthetic deltas.

### Per-worker process resource envelopes

Whole-process resource metrics recorded by the process harness (`traceArtifacts[variant][window].process.metrics`)
disclose the actual maximum resident set size for each spawned worker. In the fresh condition, each
window runs in a distinct process; in the reused condition, all windows share a single long-lived process
envelope (non-additive across windows):

| Cell | Process Condition | Variant | Phase / Window | Process Relationship | Whole-Process Elapsed (s) | Whole-Process User CPU (s) | Whole-Process Sys CPU (s) | Whole-Process Max RSS (KB) |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: |
| 128-fresh | fresh | bare | warmup | Distinct spawned worker | 0.26 | 0.19 | 0.07 | 83516 |
| 128-fresh | fresh | bare | write | Distinct spawned worker | 0.26 | 0.2 | 0.07 | 83048 |
| 128-fresh | fresh | bare | idle | Distinct spawned worker | 0.19 | 0.18 | 0.06 | 77028 |
| 128-fresh | fresh | coupled | warmup | Distinct spawned worker | 0.51 | 0.34 | 0.13 | 95016 |
| 128-fresh | fresh | coupled | write | Distinct spawned worker | 0.5 | 0.36 | 0.13 | 95344 |
| 128-fresh | fresh | coupled | idle | Distinct spawned worker | 0.32 | 0.27 | 0.09 | 87424 |
| 128-reused | reused | bare | warmup | Shared reused process (non-additive) | 0.31 | 0.25 | 0.08 | 84672 |
| 128-reused | reused | bare | write | Shared reused process (non-additive) | 0.31 | 0.25 | 0.08 | 84672 |
| 128-reused | reused | bare | idle | Shared reused process (non-additive) | 0.31 | 0.25 | 0.08 | 84672 |
| 128-reused | reused | coupled | warmup | Shared reused process (non-additive) | 0.7 | 0.47 | 0.2 | 100632 |
| 128-reused | reused | coupled | write | Shared reused process (non-additive) | 0.7 | 0.47 | 0.2 | 100632 |
| 128-reused | reused | coupled | idle | Shared reused process (non-additive) | 0.7 | 0.47 | 0.2 | 100632 |
| 512-fresh | fresh | bare | warmup | Distinct spawned worker | 0.3 | 0.27 | 0.08 | 96136 |
| 512-fresh | fresh | bare | write | Distinct spawned worker | 0.32 | 0.27 | 0.1 | 95888 |
| 512-fresh | fresh | bare | idle | Distinct spawned worker | 0.26 | 0.25 | 0.08 | 87528 |
| 512-fresh | fresh | coupled | warmup | Distinct spawned worker | 0.59 | 0.43 | 0.15 | 99520 |
| 512-fresh | fresh | coupled | write | Distinct spawned worker | 0.53 | 0.4 | 0.15 | 101320 |
| 512-fresh | fresh | coupled | idle | Distinct spawned worker | 0.36 | 0.32 | 0.11 | 91804 |
| 512-reused | reused | bare | warmup | Shared reused process (non-additive) | 0.42 | 0.34 | 0.11 | 100940 |
| 512-reused | reused | bare | write | Shared reused process (non-additive) | 0.42 | 0.34 | 0.11 | 100940 |
| 512-reused | reused | bare | idle | Shared reused process (non-additive) | 0.42 | 0.34 | 0.11 | 100940 |
| 512-reused | reused | coupled | warmup | Shared reused process (non-additive) | 0.82 | 0.59 | 0.2 | 122188 |
| 512-reused | reused | coupled | write | Shared reused process (non-additive) | 0.82 | 0.59 | 0.2 | 122188 |
| 512-reused | reused | coupled | idle | Shared reused process (non-additive) | 0.82 | 0.59 | 0.2 | 122188 |
| 2048-fresh | fresh | bare | warmup | Distinct spawned worker | 0.55 | 0.49 | 0.12 | 122760 |
| 2048-fresh | fresh | bare | write | Distinct spawned worker | 0.52 | 0.49 | 0.13 | 124148 |
| 2048-fresh | fresh | bare | idle | Distinct spawned worker | 0.46 | 0.46 | 0.12 | 117304 |
| 2048-fresh | fresh | coupled | warmup | Distinct spawned worker | 0.74 | 0.63 | 0.18 | 128588 |
| 2048-fresh | fresh | coupled | write | Distinct spawned worker | 0.76 | 0.65 | 0.17 | 129096 |
| 2048-fresh | fresh | coupled | idle | Distinct spawned worker | 0.57 | 0.54 | 0.15 | 121044 |
| 2048-reused | reused | bare | warmup | Shared reused process (non-additive) | 0.78 | 0.72 | 0.16 | 136284 |
| 2048-reused | reused | bare | write | Shared reused process (non-additive) | 0.78 | 0.72 | 0.16 | 136284 |
| 2048-reused | reused | bare | idle | Shared reused process (non-additive) | 0.78 | 0.72 | 0.16 | 136284 |
| 2048-reused | reused | coupled | warmup | Shared reused process (non-additive) | 1.11 | 0.94 | 0.25 | 143752 |
| 2048-reused | reused | coupled | write | Shared reused process (non-additive) | 1.11 | 0.94 | 0.25 | 143752 |
| 2048-reused | reused | coupled | idle | Shared reused process (non-additive) | 1.11 | 0.94 | 0.25 | 143752 |

### Bare variant measured windows

| Cell | Phase | Wall Duration (ms) | Root CPU (ms) | User CPU (ms) | Sys CPU (ms) | Source Reads (B) | Source Writes (B) | DB Reads (B) | DB Writes (B) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 128-fresh | warmup | 55.542381 | 13.645 | 9.612 | 4.033 | 1747 | 771 | 0 | 107152 |
| 128-fresh | write | 51.748914 | 13.244 | 13.161 | 0.083 | 1703 | 771 | 0 | 107152 |
| 128-fresh | idle | 0.055965 | 0.03 | 0.026 | 0.004 | 0 | 0 | 0 | 0 |
| 128-reused | warmup | 47.344123 | 12.616999999999999 | 10.789 | 1.828 | 1747 | 771 | 0 | 107152 |
| 128-reused | write | 24.847585 | 8.74 | 7.631 | 1.109 | 1703 | 771 | 0 | 107120 |
| 128-reused | idle | 0.084287 | 0.075 | 0.065 | 0.01 | 0 | 0 | 0 | 0 |
| 512-fresh | warmup | 37.831685 | 14.831 | 10.159 | 4.672 | 1747 | 771 | 0 | 98912 |
| 512-fresh | write | 41.090783 | 14.063 | 12.362 | 1.701 | 1703 | 771 | 0 | 115392 |
| 512-fresh | idle | 0.041886 | 0.03 | 0.026 | 0.004 | 0 | 0 | 0 | 0 |
| 512-reused | warmup | 41.449174 | 14.855 | 8.619 | 6.236 | 1747 | 771 | 0 | 98912 |
| 512-reused | write | 27.783567 | 9.366 | 5.422 | 3.944 | 1703 | 771 | 0 | 115360 |
| 512-reused | idle | 0.086263 | 0.072 | 0.06 | 0.012 | 0 | 0 | 0 | 0 |
| 2048-fresh | warmup | 40.754644 | 14.283 | 11.866 | 2.417 | 1747 | 771 | 0 | 103032 |
| 2048-fresh | write | 36.171709 | 17.246 | 14.504 | 2.742 | 1703 | 771 | 0 | 115392 |
| 2048-fresh | idle | 0.048272 | 0.038 | 0.033 | 0.005 | 0 | 0 | 0 | 0 |
| 2048-reused | warmup | 42.690598 | 13.434000000000001 | 10.958 | 2.476 | 1747 | 771 | 0 | 103032 |
| 2048-reused | write | 26.347579 | 9.940999999999999 | 6.957 | 2.984 | 1703 | 771 | 0 | 115360 |
| 2048-reused | idle | 0.088399 | 0.07999999999999999 | 0.071 | 0.009 | 0 | 0 | 0 | 0 |

### Coupled variant measured windows

| Cell | Phase | Wall Duration (ms) | Root CPU (ms) | User CPU (ms) | Sys CPU (ms) | Source Reads (B) | Witness Reads (B) | Source Writes (B) | Witness Writes (B) | DB Reads (B) | DB Writes (B) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 128-fresh | warmup | 186.120802 | 82.032 | 67.624 | 14.408 | 2618 | 626 | 771 | 7817 | 7738 | 168952 |
| 128-fresh | write | 173.140723 | 78.987 | 63.549 | 15.438 | 2530 | 760 | 771 | 8403 | 7738 | 177192 |
| 128-fresh | idle | 10.988658 | 10.501 | 9.45 | 1.051 | 0 | 0 | 0 | 0 | 7738 | 0 |
| 128-reused | warmup | 169.489232 | 84.551 | 60.115 | 24.436 | 2618 | 626 | 771 | 7817 | 7738 | 168952 |
| 128-reused | write | 136.406615 | 59.665000000000006 | 49.88 | 9.785 | 2530 | 0 | 771 | 8133 | 7738 | 177160 |
| 128-reused | idle | 9.803976 | 15.513 | 13.901 | 1.612 | 0 | 0 | 0 | 0 | 7738 | 0 |
| 512-fresh | warmup | 151.218595 | 76.77499999999999 | 70.112 | 6.663 | 2618 | 626 | 771 | 7817 | 7738 | 160712 |
| 512-fresh | write | 149.870463 | 78.261 | 65.52 | 12.741 | 2530 | 760 | 771 | 8403 | 7738 | 185432 |
| 512-fresh | idle | 10.460169 | 10.054 | 8.255 | 1.799 | 0 | 0 | 0 | 0 | 7738 | 0 |
| 512-reused | warmup | 166.555915 | 76.811 | 68.632 | 8.179 | 2618 | 626 | 771 | 7817 | 7738 | 160712 |
| 512-reused | write | 146.495538 | 59.975 | 46.276 | 13.699 | 2530 | 0 | 771 | 8133 | 7738 | 185400 |
| 512-reused | idle | 10.466262 | 19.637999999999998 | 17.697 | 1.941 | 0 | 0 | 0 | 0 | 7738 | 0 |
| 2048-fresh | warmup | 148.419055 | 77.148 | 60.534 | 16.614 | 2618 | 629 | 771 | 7842 | 7738 | 164832 |
| 2048-fresh | write | 153.991491 | 76.548 | 67.382 | 9.166 | 2530 | 765 | 771 | 8436 | 7738 | 185432 |
| 2048-fresh | idle | 10.296473 | 9.839 | 9.603 | 0.236 | 0 | 0 | 0 | 0 | 7738 | 0 |
| 2048-reused | warmup | 157.432282 | 79.17699999999999 | 67.919 | 11.258 | 2618 | 629 | 771 | 7842 | 7738 | 164832 |
| 2048-reused | write | 130.992656 | 58.306 | 50.942 | 7.364 | 2530 | 0 | 771 | 8166 | 7738 | 185400 |
| 2048-reused | idle | 10.483513 | 16.283 | 16.283 | 0 | 0 | 0 | 0 | 0 | 7738 | 0 |

### Startup and witness read observations

| Cell | Bare Startup Wall (ms) | Bare Startup CPU (ms) | Coupled Startup Wall (ms) | Coupled Startup CPU (ms) | Coupled Witness Read Wall (ms) | Coupled Witness Logical Bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 128-fresh | 49.743172 | 44.887 | 120.832531 | 86.57199999999999 | 12.373769 | 26018 |
| 128-reused | 44.77275 | 40.471999999999994 | 122.070657 | 84.576 | 11.669264 | 26018 |
| 512-fresh | 73.9837 | 89.251 | 141.978076 | 130.25 | 12.938917 | 26018 |
| 512-reused | 71.8175 | 87.27 | 147.274366 | 133.195 | 11.606087 | 26018 |
| 2048-fresh | 157.404445 | 187.55599999999998 | 224.818233 | 224.66 | 12.507064 | 26085 |
| 2048-reused | 152.769675 | 179.016 | 225.461089 | 226.661 | 11.662752 | 26085 |

## Verification semantics and limitations

- **Controlled classic I/O only:** Measurements were gathered under classic traced execution where
  `io_uring_setup` returns `ENOSYS`. Default runtime I/O and production performance are **not measured**.
- **Physical source I/O:** Syscall-traced bytes reflect userspace system-call requests, not disk-controller
  or filesystem-block writes. Physical source I/O is **not measured**.
- **Child namespace resources:** Namespace child CPU and memory allocations remain **not measured**.
- **Parent setup syscalls:** Setup duration and CPU were tracked logically; parent-side syscall bytes
  remain **unknown** (never reported as zero).
- **Whole-workflow status:** The end-to-end production workflow is **incomplete**.
- **Resource ceilings and bounds:** No constant-time, O(1), or universal resource ceilings are claimed.
- **Engine ranking:** Both Restic and BorgBackup remain unranked candidate tools.
- **Original receipt summary preservation:** The original receipt's conservative qualification scope
  (`summary.qualifyingCells: 0`, `qualificationScope: "Local matched write-window observations only; syscall I/O is not qualified by this receipt"`)
  is preserved without alteration. The curation in this evidence document establishes controlled local
  observations under classic tracing (`CLASSIC_TRACED_COMPLETE`), not a production or whole-workflow
  qualification.

## Status and Owner holdings

- Native A/N/T/R admission: **`BLOCKED`** (`fullPointAdmission: false`)
- Candidate schema version: Tools-research V11 variant only; production V10 openers reject it
- Production holds: Production `BW-C20:F` (Foundation) and `BW-C20:I` (Integrated Proof) implementation,
  live database schema migration, archive activation, production restore, engine/wire format selection,
  power-loss durability guarantees, machine authentication, RTO commitments, Pi/hardware actuation,
  automated backup scheduling, and retention/GC remain strictly **`HELD`**.

## Delivery, local gate acceptance, and hosted CI status

- **PR merge:** [PR #895](https://github.com/mv2sa/terrarium-tracker/pull/895) merged into `master` at
  `1bfb4000f6ce6b0560221bfccb7cd2cbbe769963` from reviewed head `0253a75d64c8787c733e72f51d4cc84c82ecde55`.
- **Pre-merge local gate:** The canonical pre-merge full local gate (`npm run ci:all -- --scratch-parent <approveddiskbacked>`)
  passed all 39 blocking commands and all three visual test suites with exit code 0.
- **Merged source-tree fingerprint:** Verified identical post-merge at
  `9dfc89ef3271551d898e00931642468d167c7ddcbe1cbd07d2211b7aea9da7b1` (559 files under algorithm
  `sha256-root-relative-v2+scope`), matching the captured code tree exactly.
- **Post-merge focused verification:** Parent executed focused verification directly on exact merged
  HEAD `1bfb4000f6ce6b0560221bfccb7cd2cbbe769963` with the real pinned engines environment configured:
  all 22 tests passed across four focused suites (`comparison-native`, `control-native`, `bridge-security`,
  and `cost-evidence-security`) with zero source modifications, establishing positive merged-source execution
  evidence distinct from the pre-merge full gate and the externally blocked hosted CI run.
- **Hosted CI historical result:** [Hosted CI run 37965207634](https://github.com/mv2sa/terrarium-tracker/actions/runs/37965207634)
  on merge commit `1bfb4000` failed all four jobs before runner startup due to external account spending/billing
  limits (`The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings`).
  No application or test suite ran. Hosted qualification was blocked at that checkpoint; the Owner's
  subsequent local-only acceptance below removes it as a research-delivery requirement.
- **Production holdings:** Native A/N/T/R admission remains **`BLOCKED`**, and all production implementation,
  live migration, archive activation, deployment, and engine/format adoption remain strictly **`HELD`**.

### Owner acceptance: local-only validation

The Owner accepts the exact passing local full gates as sufficient for this research delivery and
instructed this session not to use GitHub Actions. The pilot and delivery record are merged through
PRs #895 and #896; no hosted rerun or billing change is required for acceptance. Failed-to-start hosted
runs remain historical evidence, not passes. This decision changes the delivery acceptance criterion
only: all production holds and research qualification limitations above remain unchanged.

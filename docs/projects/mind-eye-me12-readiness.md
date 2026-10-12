# Mind Eye ME-12 P0 readiness evidence

## Readiness decision

P0 uses one repository analyzer, `vision.cli`, through `lib/vision-runner.js`. The live default is
`measurements_only`; keeper-visible learned anomalies require the explicit
`MIND_EYE_ROLLOUT_MODE=anomaly_detection` setting. Returning that single setting to
`measurements_only` preserves measurements, quality/global-change notices, learned state,
observations, and keeper history while suppressing relative anomalies. No mode invokes a learned
model or environmental control.

### IR-like color-context policy

An IR-like night presentation is deliberately `measurements_only_ir` with
`not_eligible_for_color_anomalies`. It continues deterministic measurements, quality notices, and
global-change evidence, but never enters a relative color baseline or creates a relative color
anomaly/review prompt. This is not a safety, welfare, or no-concern assessment.

Readiness requires an established baseline only for eligible non-IR color contexts. Audit and
remediation report IR-only contexts as exclusions rather than missing-learning failures. A future
non-IR night presentation follows the ordinary separately keyed night/camera/epoch evidence path;
it must qualify normally and cannot reinterpret or contaminate IR history.

The temporary identity-specific compatibility analyzer was removed after parity and source
migration. Configured notes roots contained zero executable, test, virtual-environment, bytecode,
or tool-cache artifacts under `scripts/` at ME-12 review time.

## Acceptance evidence

| Requirement | Evidence |
| --- | --- |
| Repository ownership and scope | `tests/vision-runner.test.js`, `tests/scripts-catch-up.test.js`, and Jest route/service integration assert one module command plus explicit resolved terrarium/state directories and identity. Unknown scope fails closed. |
| Generic separated output | `vision/runtime.py` composes `capture_context`, `quality`, `measurements`, `baseline`, `anomalies`, `hypotheses`, notices, and generic normalized regions. Forbidden identity/diagnosis search is clean in production vision Python. |
| Learning and warning policy | `vision/tests/test_runtime.py` completes 24 qualified frames over three days, keeps measurements-only notices, persists three-frame confirmation, emits one greater-than-20-point review event, never auto-resets, deduplicates the event, and verifies one-setting rollback. |
| Bounded durable state | `vision/tests/test_scene_baseline.py`, `test_runtime.py`, and `test_skeletons.py` cover 120-sample/90-day bounds, provenance, versioning, locks, fsync, atomic rename, corruption, concurrency, rebuild, and arbitrary-context isolation. |
| Append-only authority | Runtime tests verify decimal-safe one-write/fsync observation appends; vision-event service tests verify locked append-only keeper decisions. History-reader tests hash source JSONL and preserve blank/malformed lines. |
| Contrasting neutrality | Frozen ME-09 evidence reports 0/4 P0 false alerts versus 4/4 legacy alerts, 1/1 labeled-event recall, 0/1 duplicate events, and all four contamination cases suppressed. |
| Production baseline remediation | Explicit-scope, dry-run-first production remediation established both observed eligible day contexts at 24 qualified samples across three installation-local dates. One observed IR-only night context is explicitly excluded; one unobserved night context is not invented as eligible. The idempotency apply appended zero, an independent rebuild reproduced both established states, and the final privacy-safe audit found stable source hashes, schema/timezone/local-date integrity, no duplicate evidence, no IR baseline evidence, no prohibited IR color events, and no blockers. The app remains `measurements_only`. |
| UX acceptance | ME-11 frontend, smoke, design, visual, keyboard/focus, confirmation, partial/error/empty, and arbitrary-fleet tests are part of the final gate run. The flow states that evidence is not diagnosis/safety assessment and retains prior epochs. |
| Optional model | No semantic model is adopted. The default image has only pinned classical dependencies; the [adapter](../../vision/semantic_model.py), [fallback tests](../../vision/tests/test_semantic_model.py), and [ME-15 model card](mind-eye-me15-model-card.md) record deterministic classical fallback. |
| Operations | [`../operations/mind-eye.md`](../operations/mind-eye.md) covers rollout, one-setting rollback, read-only rebuild, clean reset, keeper epochs, model failure, deployment smoke, and MTU. |

The ME-09 machine evidence remains
[`../../vision/benchmarks/p0-shadow-evaluation-v1.evidence.json`](../../vision/benchmarks/p0-shadow-evaluation-v1.evidence.json).
Its frozen host budgets are p95 at most 250 ms/image, peak RSS at most 256 MiB, and one worker.

## Final live rollout audit

On 2026-07-13, the explicit-scope read-only rollout audit was run twice against the current live
notes, derived-state, camera-media, and installation-timezone roots while the configured rollout
mode remained `measurements_only`. Both runs returned `ready` with byte-for-byte identical
privacy-safe reports. Each run hashed the 59 authoritative files before and after its scan and
confirmed that the snapshot was unchanged; hash values are intentionally not published.

- Both eligible day contexts exceeded the 24-sample/three-local-date threshold (26 qualified
  samples across four and three local dates, respectively), with schema v2 and algorithm
  `1.0.0` learned state.
- One night context was a validated `measurements_only_ir` exclusion, and one was an explicit
  `not_observed` / `not_applicable_no_observed_context` policy status; neither is a blocker.
- The append-only inventory held 48 valid baseline-evidence events, with zero malformed evidence
  lines, duplicate ownership/isolation findings, timezone or local-date mismatches, IR evidence,
  prohibited IR color events, or detector-rebuild apply requirements.
- Camera ownership and source ownership were clean. The audit performed no writes or apply action.

## Final validation

- Jest: 99 suites and 1,259 tests passed with the 100% global coverage gate.
- Vision: 213 Python tests passed at 100% statement/branch coverage, plus the Node CLI contract.
- Frontend: 72 files and 569 tests passed the configured coverage thresholds.
- Browser: all four dashboard/first-paint/keeper-confirmation smoke tests and the full visual
  suite passed, including the desktop/mobile/tablet/interactive Mind Eye style-guide tests.
- Sensors: 40 pytest cases passed with a project-local writable `TERRARIUM_SENSORS_DIR`.
- Design, size, dead-code, baseline freeze, coverage-ignore, architecture, complexity, bundle,
  build, and all eight language/config linters passed.
- Deployment: native amd64 and emulated Raspberry Pi arm64 images built successfully. Both images
  imported the classical runtime, produced schema-v2 measurements in `measurements_only`, proved
  disabled-model classical fallback, and served the app from isolated mounts. Compose retained MTU
  `1280`.

## Seven-persona final review

| Persona | Decision |
| --- | --- |
| Engineer | Ready: explicit modes fail closed; command/path ownership, persistent confirmation, state concurrency, full gates, and deployment smoke are covered. |
| UX designer | Ready: evidence-led review remains keyboard and screen-reader operable, with explicit learning/error/empty states and reversible decisions. |
| Designer | Ready: ME-12 changed no frontend or CSS; ME-11's themed warning semantics, shared dialogs, focus return, responsive cards, style guide, and baselines remain the reviewed contract. |
| Data scientist | Ready: robust per-context distributions replace static thresholds; source history stays append-only and decimal-safe; state and scans are bounded. |
| Biologist | Ready: outputs separate measurements from hypotheses, avoid diagnosis/identity/absence claims, and cannot actuate care systems. |
| Zoologist | Ready: fleet review is terrarium-isolated and prioritized; stable enclosures stay quiet; rollback and epoch actions reduce risk without erasing history. |
| Product manager | Ready: P0 delivers lower false-alert noise, auditable keeper control, an explicit rollout path, and an immediate measurements-only rollback. |

## Follow-ups, not P0 blockers

- Monitor the first keeper-approved `anomaly_detection` week per context and compare false-alert,
  duplicate, insufficient-data, latency, and memory rates with the frozen ME-09 window.
- Keep the optional semantic model disabled unless a future accepted candidate beats every frozen
  per-signal gate and has approved licensing/checksums; see the
  [ME-15 model card](mind-eye-me15-model-card.md).

## Production-window benchmark follow-up

The first 2026-07-13 run's `270.4883 MiB` peak is retained as invalid and superseded, not optimized
away: it measured observer process-lifetime `RUSAGE_SELF`, not an isolated analyzer worker. Its
production-overlap claim is also invalid because any app descendant could be classified as a
worker. The previously reported latency and responsiveness observations do not clear the gate
without a correctly correlated rerun.

The corrected methodology validates fixtures outside one fresh low-priority analyzer child. The
child imports the full required runtime and performs one canonical `vision.cli`
`measurements_only` analysis, then pauses after completion while its parent reads only that PID's
Linux `VmHWM`. The independently reproduced peak is **69.4414 MiB**, passing the unchanged 256 MiB
threshold. Evidence contains exact privacy-safe methodology but no path, command line, call id,
PID, or content.

The aligned 1,800-second current-image rerun passed isolated memory (`69.5000 MiB`), p95 classical
latency (`1.3462 ms`), benchmark-failure, stall, and 1,799-probe responsiveness checks against one
stable registry-configured `measurements_only` app process. It covered a natural half-hour cron.
Three privately call-ID/PID/start-ticks-correlated canonical workers completed with CPU progress;
two scheduled completions processed two images with zero failures. No retired analyzer path or
unrelated descendant contributed to the measurement.

Authoritative pre/post hashes changed only through two prefix-preserving observation JSONL
appends: 27,702 bytes and two valid records attributable to the natural jobs. The post-window
audit was hash-stable and `ready` with zero malformed records or blockers; the one low-priority
observer/evaluator made zero production writes.

The aligned bounded-profile rerun observed two naturally scheduled current-profile workers with
zero failures or stalls. Production-worker `VmHWM` was `136.2422 MiB` and the fresh isolated child
was `64.9922 MiB`, both below 256 MiB. The matched production-resolution `measure_scene` p95 was
`84.4802 ms`, below the frozen 250 ms gate; fresh-child `64.2081 ms` and tiny-fixture
`1.2264 ms` remain diagnostics rather than gate inputs.
Authoritative writes were limited to two valid current-profile append-only records and the
post-window audit was `ready`. App p95 was `2.3968 ms`, the app stayed stable in
`measurements_only`, and the retired analyzer remained absent.

The natural `runner_child_lifecycle_ms` markers have two samples and a `429 ms` observed maximum;
they are operational only, not a p95, frozen latency, or end-to-end metric. Queue wait and parent
post-exit work remain unmeasured. **Gate: ready.** Frozen thresholds did not change. The exact
image, algorithm/profile, frozen config, observer, runner, and `measure_scene` source hashes match
the valid natural window; subsequent isolated profiling and postprocessing corrections changed no
runtime or natural-window collection input, so no new natural run is required.

## P1 final closure

**Final state: `evaluation cycle complete — rejected/dormant`; explicitly not adopted.** Closure
did not request or simulate semantic rollout approval and enabled no model behavior.

### Closure gate record

| Gate | Final result |
| --- | --- |
| Technical | Full Jest coverage, 375-test vision suite at 100% plus Node contract, 72-file/574-test frontend coverage suite, sensors, build, and every ratchet passed. |
| Deployment | Native amd64 image built and served the app; imports, schema-v2 `measurements_only` CLI, and disabled-model classical fallback passed. A2-12.1 later replaced the Dockerfile while preserving the pinned classical requirements, so ME-12's byte-for-byte ARM64 build/runtime evidence no longer applied to the new image. A2-12.1 re-established release-container evidence with a no-cache native ARM64 build and runtime identity proof at `d033838`; A2-12.3 remains the separate release-attestation workflow. This container proof does not satisfy any rejected candidate's ARM64 feasibility gate. Compose MTU remains `1280`. |
| Privacy and data | Dataset audit reproduced zero adoption-eligible labels, no operational source frames, no real consent/review claim, and an empty dormant queue. Append-only P0 data behavior is unchanged. |
| License and checksum | Every current candidate remains rejected; no unresolved weight terms were accepted. Criteria, inventory, schemas, manifests, documentation, no-op runtime, frozen decision, and conditional-integration SHA-256 chains reproduced. |
| Resource | No semantic inference or resource result was fabricated. Zero weights, model packages, optional runtimes, accepted configs, or heavy dependencies exist; candidate ARM64/resource gates remain failed. |
| UX and design | Design gate, frontend coverage, four browser smoke cases, and nine visual cases passed. The keeper surface remains status-only with no model controls, active label pairs, or semantic behavior. |

Classical CV remains the default and fallback. Disabled, missing, corrupt, slow, and invalid
semantic states fall back to classical behavior, and the ME-16 queue remains
`dormant_zero_approved_candidate_signals`.

### Seven-persona P1 closure review

| Persona | Decision |
| --- | --- |
| Engineer | Close rejected/dormant: deterministic evidence is reproducible, failure paths are covered, and no semantic runtime is reachable. |
| UX designer | Close rejected/dormant: no ineligible controls or dead-end rollout affordances were exposed; dormant status is explicit. |
| Designer | Close rejected/dormant: the existing themed status-only surface and visual baselines pass without semantic activation. |
| Data scientist | Close rejected/dormant: null semantic metrics are honest, frozen thresholds did not move, and generated data is excluded from adoption. |
| Biologist | Close rejected/dormant: no identity, diagnosis, welfare, or control claim is inferred from an unevaluated model. |
| Zoologist | Close rejected/dormant: classical monitoring remains available without adding keeper workload or requesting meaningless approval. |
| Product manager | Close rejected/dormant: the cycle records a durable no-adoption decision rather than shipping unsupported behavior. |

Restart requires a new candidate that passes preflight plus consented, provenance-bearing,
keeper-reviewed real validation and test data. Only a future signal that passes every frozen and
operational gate may proceed to a separate keeper adoption approval.

---
project: "Documentation Accuracy"
description: "Separate current capabilities from retired history and improve visual documentation entrances."
status: complete
availability: "not-applicable"
availability_note: "Documentation accuracy and navigation work; not an application feature."
current: "Documentation, availability tooling and branded entrances delivered; published candidate passed all 42 gates; metadata closeout awaits merge validation."
next: "Merge after the exact closeout gate and verify the merged tree. No deployment. Startup diagnostics remain separate in #1007."
updated: "2026-10-28"
---

# Documentation accuracy audit

## Delivery closeout

The documentation implementation, availability tooling and screenshot assets are delivered on the
published branch in commit `dc121699e689d727fc7053572970a3bf82ec2427`. Independent review approved
the implementation and subsequent preflight guidance. All 42 commands passed for published tree
`93ebd122d35e961174dc7f4c563d6d08fedd355f`, with independently verified receipt
`204b05da-316f-4cbe-970f-72725356ab66`.

The owner authorized merging this documentation work on 2026-10-28; deployment remains explicitly
excluded. `complete` records implementation delivery, not advance acceptance of these closeout
metadata changes. Their exact final gate, PR merge and merged-tree verification are recorded in
the pull request and owner handoff. The separate startup-diagnostics issue #1007 remains open.
Earlier pending/publication statements below are the preserved execution history, not a current
hold on the now-authorized merge.

## Outcome and scope

A newcomer can identify Gaia's current capabilities without learning project codenames or
mistaking retired implementations for available features. Preserve historical decisions and
delivery evidence, while explicitly separating project progress from capability availability.

The approved scope includes source-backed capability classification, durable generated index
labels, historical-document notices, cross-document accuracy corrections, and the approved SVG
logo plus current synthetic-data product screenshots on both documentation entrances.

## Decisions and preservation boundaries

- Preserve the existing project progress states independently of implementation availability.
- Distinguish current, optional/gated, partially retained, retired, unimplemented and non-product
  work; never infer current implementation from project completion alone.
- Keep historical tracker narratives, compatibility identifiers and original records intact.
- Do not confuse optional on-demand Gemini review with the retired automated AI care/report
  pipeline, or retained local media processing with retired resident-inference systems.
- Use plain capability names in introductory navigation; retain codenames as historical references.
- Reuse the approved canonical logo, not untracked artwork candidates. Screenshots must use
  isolated synthetic data, never private photos, care records, credentials or live integrations.
- No application behavior, deployment, hardware actuation, data migration or identifier rename.
- The owner approved a separate worktree; unrelated primary-checkout sensor edits and untracked
  artwork remain untouched. Marketplace configuration is private and is not a repository deliverable.

## Execution and evidence

The isolated baseline is `1377d27e` from `origin/master`. Before implementation,
`node scripts/check-project-docs.js`, `node scripts/check-docs-size.js` and `git diff --check`
passed. These are focused baseline checks, not full-gate or deployed-behavior evidence.

The implementation lanes have non-overlapping ownership: index tooling and focused tests;
descriptive documentation and existing tracker classification; landing pages and screenshot
assets. The integration owner retains generated index writes and behavior-defining guidance.
Janitor is a read-only, bounded audit, not authorization for general cleanup.

Initial Chronicler and Designer dispatches returned provider quota errors without observed
documentation or visual artifacts. Janitor returned a model cooldown refusal. These lanes are
not accepted or complete; do not bypass configured fallback/cooldown policy or overlap a writer
whose fallback ownership is unknown. The tooling lane remains separately tracked.

The owner subsequently authorized temporary `openai/gpt-6.1-sol` execution for the three blocked
lanes. Their retained specialist sessions were resumed with that explicit override; saved model
chains were not changed. Dependency installation completed successfully in the isolated checkout.

Janitor's static review identified three documentation reconciliation requirements: distinguish
retired automated AI from current optional review in install/privacy/architecture guidance;
supersede entire retired operational procedures rather than isolated subsections; and stop
treating the EX-01 interface snapshot as the authority for current Reports. The integration owner
verified representative citations, current review wiring, absence of the obsolete provider-audit
package command and identity modules, and stabilization defaults. These findings were passed to
the documentation lane; they authorize no runtime cleanup or application changes.

The visual lane delivered approved-logo entrances and three lossless synthetic Overview, Trends
and Reports captures with provenance and a refresh recipe in `docs/assets/product/README.md`.
The integration owner independently verified landing-page diffs, Markdown lint, documentation
budgets, whitespace, dimensions and relative image targets. Re-executing the isolated Playwright
capture test passed. Independent image review found no material privacy, clipping or hierarchy
defects across the three captures and desktop/narrow previews; full-resolution links compensate
for necessarily small embedded mobile UI text. Hosted GitHub rendering remains unverified.
No production UI or data was changed for these captures.

All 39 trackers now carry explicit, source-backed availability and assessment dates; the generated
index was regenerated and independently checked. Documentation corrections preserve the old
tracker bodies beneath visible retirement/supersession notices. The integration owner reran
Markdown lint, documentation budgets, project-index checks and whitespace validation, and the
license contract test passed. A relative-target audit checked 510 references: no new broken
targets were introduced; eight inherited source links in historical Mind Eye/Mugshot tracker
bodies remain explicitly labeled historical rather than rewritten or reactivated.

Initial controlled-toolset preparation timed out before readiness. Its recorded process no longer
existed and no active process referenced that toolset. After explicit owner approval, only that
run's abandoned preparation and full-gate locks were preserved in a private recovery directory;
the supported `--retire` command retained the incomplete toolset. Re-preparation runs without the
short timeout. A later clean preparation refusal identified ShellCheck as absent from the
controlled system path; caller-owned x86-64 ELF ShellCheck/Hadolint binaries were inspected and
supplied through supported explicit-tool flags after supported retirement. No lock or evidence
was deleted and no gate was waived.

A subsequent native-payload refusal was traced to inherited `umask 0002`: the five classified
Adafruit hardware payloads were caller-owned but group-writable. Preparation was retried from
a supported retired checkpoint with command-scoped `umask 077`, without changing global
configuration, payload classification or validation policy.

Private-toolset preparation then completed successfully. The integration owner independently
called `resolveGateToolset({cwd})`; toolchain and dependency fingerprint verification passed.
Preparation is not full-gate acceptance, and the full gate remains pending the final candidate.

Independent integration review found remaining current-looking retired instructions in
`DESIGN.md` (vision review, provider routing, photo awards and analysis overlays). These are a
must-fix documentation gap, not a new feature request. The documentation lane is reconciling
them and preserving the historical design rules in a routed archive before final review.

The correction now routes original analysis/provider/award design rules to
`docs/features/historical-analysis-design.md`, retaining existing guide headings as current or
explicitly retired pointers. The integration owner verified every one of the 57 removed nonblank
guide lines is present verbatim in the archive, then reran Markdown lint, documentation budgets
and whitespace checks successfully. `DESIGN.md` is 356 lines; reviewer recheck remains pending.

Independent reviewer recheck approved the integrated change with no material findings. The
integration owner then reran the 33 project-documentation/license tests, index and docs-budget
checks, Markdown lint and whitespace validation successfully. The exact full local gate remains
the final acceptance boundary; its receipt belongs in the owner handoff rather than a claim made
before execution.

Final full-gate and independent-review evidence is recorded in the owner handoff. The focused
checks above are not substitutes for that acceptance; no merge, push or deployment is claimed.

The first exact full-gate attempt failed: its Node corpus reported 23 failed suites and 28 failed
tests after inheriting the preparation-only `umask 077`. That mask privatized fixtures whose
security tests explicitly request exposed permissions. Under command-scoped `umask 022`, all
23 previously failing suites passed (476 tests) without application or test edits. The private
prepared toolset is unchanged; the complete gate must be rerun under the test-compatible mask.

The subsequent full run under `022` passed all 953 executed Node suites (17,106 tests) and
190 frontend suites, but one of 252 smoke tests failed before its body when the isolated worker
server exited during initialization. Other Arcadia/continuity/Owner browser suites passed;
blocking visuals were not reached, so this was not full acceptance. Read-only investigation
confirmed the startup origin but not the initiating exception, which existing sanitized logs
discard. The unchanged care-profile case then passed all six desktop/mobile repetitions.
No retries, exclusions, runtime patches or test changes were added; the full gate still needs a
fresh exact run. Sanitized startup-cause diagnostics are a separate potential follow-up, not
authorized runtime scope for this documentation change.

The subsequent complete gate passed all 42 commands. Receipt
`d55d5caa-9711-435c-a547-eb2602c5cee1` matched staged tree
`def92bae1fcc52e02227f22379d0a1b6af1d41e7`; independent receipt verification matched source,
policy, dependency, toolchain, environment and comparison-base identities. This is historical
acceptance for that exact tree, not a receipt for the later preflight addition.

On 2026-10-28 the owner approved a preparation-preflight subsection in
`docs/agent/validation-evidence.md`: explicit prerequisite tools, preparation `umask 077`,
validation `umask 022`, long-running preparation and safe interruption handling. Markdown lint,
documentation budgets and whitespace checks passed. The owner then authorized commit and push,
explicitly excluding deployment. Startup-cause diagnostics are tracked separately in
[#1007](https://github.com/mv2sa/terrarium-tracker/issues/1007), with sanitized fixed categories,
secret-exclusion tests and unchanged fail-closed startup requirements. The final expanded tree
requires its own exact full gate before publication; results belong in the owner handoff.

## Milestone ledger

| Step | State | Acceptance evidence |
| --- | --- | --- |
| Source-backed initial inventory | Complete, static inspection only | Current wiring, contracts and existing test assertions inspected; no live exercise claimed. |
| Isolated baseline | Complete | Project docs, documentation budgets and whitespace checks passed. |
| Availability metadata and generator | Focused verification complete | Integration owner independently ran all 32 parser/generator tests, file-size gate and whitespace checks successfully; full gate pending. |
| Documentation reconciliation | Complete, locally verified | 39 classifications and dates validated; index, lint, docs budgets, source spot checks and historical-link notices verified. |
| Branded entrances and screenshots | Complete, locally verified | Capture test, image targets, dimensions, lint and budgets independently pass; read-only image review found no material defects. Hosted rendering unverified. |
| Bounded maintenance review | Complete, static review | Three material documentation findings; representative source citations independently verified and passed to the documentation lane. |
| Independent integration review | Approved | Prior design-guidance finding resolved; no material findings on recheck. |
| Initial integrated full local gate | Complete | All 42 commands passed for tree `def92bae1fcc52e02227f22379d0a1b6af1d41e7`; receipt above. |
| Preparation preflight guidance | Complete, focused checks passed | Owner-approved workflow addition; no validation policy, tool version or runtime change. |
| Sanitized startup diagnostic follow-up | Filed | #1007; separate implementation, no deployment authorization. |
| Published documentation candidate | Complete | Commit `dc121699` pushed; all 42 commands passed for tree `93ebd122d35e961174dc7f4c563d6d08fedd355f`, with receipt recorded above. |
| Metadata closeout and merge | Authorized, final acceptance pending | Owner authorized merge without deployment; exact closeout gate, merge and merged-tree evidence go in the PR and owner handoff. |

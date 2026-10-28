---
project: "Sane Tiger"
description: "Blocking quality gates and structural regression ratchets."
status: complete
availability: "not-applicable"
availability_note: "Repository quality-gate engineering history, not an application capability; original gate counts are historical."
current: "All quality-gate tiers shipped"
next: "Keep blocking gates green"
updated: "2026-10-27"
---

# Project Sane Tiger — Tracker

> **STATUS: ✅ DONE / CLOSED (2026-07-11).** All tiers shipped. Eight linters plus the structural
> gate suite are blocking in CI. No open scope.

Follow-up to [Project Fat Suit](../fat-suit/project-fat-suit.md). Fat Suit made the codebase lean;
Sane Tiger keeps it that way by making the intended architecture and size self-enforcing.
Behavior-preserving; tooling and guardrails only.

## Problem this prevents

Fat Suit shrank `server.js` 13101 → 1148 and `public/app.js` 14407 → 1133, but nothing enforced
that they stayed that way. The retrospective showed how that rots: progress tracked by proxy
metrics, and **the size baseline doubling as a hiding place** — the monoliths sat grandfathered for
five phases while gates stayed green. Sane Tiger closed those escape valves so regressions fail
loudly in CI instead of accumulating silently.

## Goal

Lightweight `scripts/check-*.js` gates plus established linters, wired into `package.json`,
`.husky/pre-commit`, and `.github/workflows/ci.yml`.

## Delivered

### Tier 1 — structural gates

| Gate | Enforces | PR |
| --- | --- | --- |
| `check:baseline` | `.filesize-baseline.json` / `.knip-baseline.json` may only shrink; adding an entry or increasing a number fails | #150 |
| `check:coverage-ignores` | No blanket `istanbul ignore file` or factory/function-level ignore in `lib/**` + `routes/**`; only narrow, justified per-branch ignores | #151 |
| `check:architecture` | Module boundaries from `docs/backend-architecture.md` ("Module boundaries"), including composition-root exemptions and frontend feature/domain isolation | #152 |

### Tier 2 — budgets, complexity, and linters

| Gate | Enforces | PR |
| --- | --- | --- |
| `check:bundle` | Frontend bundle-size ceilings in `.bundle-budget.json`, checked against the built `dist/frontend` payload. Budgets carry headroom for normal feature growth; a failure means the payload jumped its ceiling (usually an accidental heavy dependency or inlined asset) | #153 |
| `check:complexity` | Max function length and parameter count; blocks new god-functions | #154 |
| ESLint / Ruff / Stylelint / html-validate | Language linting, shipped warn-first then graduated to blocking | #155–#167 |
| yamllint / markdownlint / shellcheck / hadolint | Config and docs linting, warn-first then blocking | #168, #169 |

Every linter shipped as one PR per language into a warn-only CI job, then graduated to blocking.
The four **language** linters graduated by moving their steps into existing blocking jobs (Ruff →
`python-tests`; Stylelint, ESLint, and html-validate → `node-tests`), retiring the
`Lint (warn-only)` job. The four **config/docs** linters shipped together in #168 as their own
`Lint config/docs (warn-only)` job, and that job itself was flipped to blocking in #169 once all
four reached zero findings. All eight linters run at zero findings.

Notable fixes made while clearing findings: a real `F821` undefined-name bug in Python; two CSS
deprecations (`word-break: break-word` → `overflow-wrap`, `clip` → `clip-path`); roughly 145
genuine dead-code sites removed for ESLint (net −635 lines); button-type, label, escaping, and
accessibility corrections for HTML; and a ~140-site inline-style migration to semantic/component
classes that stayed token-mapped and pixel-identical, with visual baselines unchanged.

## Decisions

| Decision | Choice |
| --- | --- |
| Ruleset philosophy | High-signal over exhaustive: hand-picked ESLint rules; Ruff `E4,E7,E9,F`; `stylelint-config-recommended` (not `-standard`, which produced ~1301 formatting findings vs 14 real ones); `html-validate:recommended` |
| Graduation path | Warn-first in a `continue-on-error` step, then move the step into a blocking job once findings are zero |
| Dependency philosophy | The earlier "prefer homegrown, avoid dependencies" reflex was **dropped** — it was keeping valuable linters off the table. Use established, pinned tools when they earn their keep; keep bespoke `check-*.js` scripts only where genuinely simplest |
| Table style | `MD060` pinned to `compact` so tables stay consistent and auto-fixable |
| Dockerfile pinning | `.hadolint.yaml` deliberately ignores only DL3008 (apt), because runtime packages are resolved from dated, immutable Debian snapshots that freeze a coherent package set per architecture rather than pinning individually. DL3013 (pip) was ignored initially but the exemption was removed once later container hardening pinned Python dependencies |

## Gotchas worth keeping

- **html-validate only auto-discovers dotfile configs (`.htmlvalidate.*`) or hyphenated flat names
  (`html-validate.config.*`).** A `htmlvalidate.config.mjs` is silently ignored and falls back to
  built-in defaults. Verify a config is live by toggling a rule and watching the count change.
- **ESLint `prefer-const` cannot fix a forward-declared `let` that is destructure-assigned later**
  (`let x; …; ({ x } = svc)`). Scope `prefer-const: off` to the composition root rather than
  forcing an impossible `const`.
- **`^_` ignore patterns** (`varsIgnorePattern`, `caughtErrorsIgnorePattern`,
  `destructuredArrayIgnorePattern`) are the correct way to honor the intentional-unused
  convention — not a way to hide dead code. When removing a dead `app.js` wrapper, de-export the
  now-dead feature export instead of aliasing it behind `_`.
- **`index.html` is size-baselined**, so HTML fixes must be in-place (attribute-only). Line-adding
  inline-disable directives would break `check:size`; use config-level rule disables or element
  swaps instead.
- **knip's empty, blocking baseline** needs `ignoreBinaries` entries for non-npm binaries such as
  `ruff` and `python3`; npm-provided binaries do not need them.

## Follow-ups (non-blocking)

- `MD004` normalized some bullet lists to its default style; set `MD004: {style: "dash"}` if dashes
  are preferred.
- Revisit the remaining DL3008 apt ignore if the base image moves off dated Debian snapshots to
  individually pinned runtime packages.

## Definition of done

- [x] Tier 1 gates implemented, blocking, and green on master.
- [x] Tier 2 bundle budget and complexity cap implemented.
- [x] All eight language and config/docs linters at zero findings and blocking.
- [x] `AGENTS.md` gate references updated as each gate landed.
- [x] No behavior regressions; existing gates stayed green throughout.

## Related documents

- [Project Fat Suit — Tracker](../fat-suit/project-fat-suit.md) — predecessor that modularized the
  monoliths; Sane Tiger locks in those gains.
- [Fat Suit — Final Report](../fat-suit/final-report.md) — headline outcomes and architecture summary.
- [Project Picasso — Tracker](project-picasso.md) — design system; Stylelint and html-validate
  gates were added here.

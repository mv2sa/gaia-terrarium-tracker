# Terrarium Tracker review overlay

Before reviewing, read the repository `AGENTS.md` and
`docs/agent/review-planning-guide.md`. Also read any relevant routed `docs/` guidance and
`.github` instructions when those files are present for the changed area. Do not duplicate those
documents here.

Review with these contracts in mind:

- Protect animal welfare and avoid unsafe care, confidence, or automation claims.
- Treat persisted observation data as append-only; preserve unrelated fields and untouched, blank,
  or unparseable lines.
- Keep sensor identity and calibration keyed by `(terrarium, label)`, not mux channel.
- Support arbitrary terrariums and generic resident fields; never fall back from an unknown
  explicit terrarium to real default data.
- Prefer focused tests and the repository's applicable gates, including the smallest relevant
  validation.

Report findings precisely, separating **must-fix** correctness, safety, welfare, integrity, or
blocking-gate issues from lower-risk **follow-up** work. Do not broaden the review silently.

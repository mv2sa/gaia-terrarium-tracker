---
project: "Trends Sensor Telemetry Export"
description: "Download the selected Trends window as spreadsheet-ready CSV or lossless JSON."
status: active
current: "CSV and JSON downloads implemented and focused-tested. Code and security reviews passed; synthetic Owner preview shared."
next: "Verify the integrated PR head through the primary queue, resolve review comments and publish exact-head evidence."
updated: "2026-12-18"
---

# Trends Sensor Telemetry Export

The [feature contract](../features/trends-export.md) owns the fields and interaction. The v2
compiler owns acquisition and measurement calculations. Preserve BW-C20 source pins, including
the Arcadia contract and base authorization policy. There is no persistence or hardware change.

## Milestone ledger

- TE-01: Isolated feature branch based on `63695fc`. The public v2 payload is the fidelity oracle.
- TE-02–04: Pure formatter, scoped route and publication-bound controls implemented. The
  authorization gate allows an invited Demo reader only inside the authenticated sandbox.
  The toolbar has local status text and uses the single existing workspace live region.
- TE-05: 87 focused formatter/route tests (formatter 100% on all four metrics), 273 additional
  backend checks, 4,785 frontend checks and 17 Trends browser checks passed. Browser evidence
  includes real downloads, 320/390/768/1280px at normal and 200% text, failure and retry,
  unsupported periods and synthetic Demo history. The style guide and Arcadia visual suites
  passed without replacing baselines. Both independent reviewers returned LGTM on the 29-file
  candidate. The Owner preview was shared in chat and opened in the file panel.
- TE-06: Integrated Bug-Fix Wave (#83), Blue Whale retention (#84) and Buzz Track 4 (#82) at
  `39fbe1f`. Regenerate the project index and frontend from their sources to resolve generated
  conflicts. Recheck the shared authorization table and style-guide ceiling on this base.
- TE-07–08: Require the queued full gate and external review on the final PR head. No release
  or deployment claimed.

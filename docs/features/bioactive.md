# Bioactive baseline data contract

`enclosure_baseline.json` owns an optional **top-level** `bioactive` boolean. It is
not registry metadata, an organism observation, or an occupancy field.

| Stored value | Effective applicability |
| --- | --- |
| Missing in existing, restored, or reattached data | On (legacy compatibility) |
| `true` | On |
| `false` | Off |
| Any other present value, including `null` | Invalid / unavailable |

Genuinely new occupied and resident-less creation persist `false` **before** the
authority epoch is calculated. Reattaching preserved data is not creation for this
purpose. Generic empty scaffolds, legacy normalization, reads, and pending-marker
recovery do not materialize a default. An existing explicit flag survives migration,
restore, reattachment, and unrelated baseline saves. The pure `bioactiveState` helper
is the shared effective-value and validation rule; it never mutates its input.

Baseline requests with a present non-boolean fail with HTTP 400 and
`BASELINE_BIOACTIVE_INVALID`. Malformed persisted authority is unavailable, not
silently treated as either on or off. Incoming backups with an invalid flag fail
preview/preflight before destination writes. Backup format and version are unchanged;
baseline export bytes remain unchanged. Existing authority migration and derived
Markdown regeneration rules still apply on restore without inventing a missing flag.

## Applicability is not deletion

Switching off changes applicability only. It does not assert that plants or cleanup
organisms are absent, inactive, dead, or removed. Saved `soil`, `plants`, and
`cleanup_crew` remain intact when the flag changes or an unrelated setting is saved.
Partial inventory object patches preserve omitted known and unknown nested keys;
explicit arrays remain list replacements. Unknown top-level baseline fields are
retained on unrelated saves. Existing mutation locks, epochs, and persistence rules
continue to govern changes.

Generated baseline Markdown and the existing Data Report keep recorded inventory
under the notice **Bioactive off — retained inventory; not presented as active.**
The Data Report's existing `baseline`, `logs`, and `telemetry` query switches retain
their current meaning: only the exact string `false` excludes a section. Turning
Bioactive off is not an export exclusion. This contract does not redesign reports or
derive biological activity from the flag.

Inventory rendering preserves ordinary string wording and grouping. Structured or unfamiliar
inventory values use a complete escaped JSON representation, retaining every field and mixed-array
value (including null, false and zero) without guessing a species/count schema. Markdown/HTML
punctuation is encoded as character references so it remains readable text, not executable markup.
This is a read-only presentation rule; baseline and backup source data are not converted.

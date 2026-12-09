# Gaia shape review tool

An interactive, zoomable review canvas for working versions of the Gaia brand mark. It enumerates
paths, shows advisory geometry checks, records human decisions, and exports a JSON or Markdown
handoff for the artist. The current comparison is **v8 → v9-human**, the owner's manual
node and loop cleanup. `v9-human-cleanup.svg` in this tool is the original editable human
Inkscape comparison artifact (retained byte-exact for inspection and history in the private archive);
the review `versions/` directory and its manifest are not included in the public tree. The production marks
in `brand/gaia/*.svg` represent the promoted canonical family, produced by sanitizing and
normalizing that lineage while preserving pixel-identical geometry.

This is a **development/review tool**, not a runtime asset. It is committed so the same tool is
available across sessions; it does not ship in the app, is not referenced by any build, and is never
served by the production app.

## Run it

The page fetches the manifest and version SVGs at runtime, so it needs an HTTP origin (a `file://` load is
blocked by the browser's CORS rule for `fetch`). From the repository root:

```sh
python3 -m http.server 8765
```

Then open:

```text
http://localhost:8765/tools/gaia-shape-review/
```

Stop the server with Ctrl-C when finished. `crypto.subtle` (used to display the source SHA-256)
requires a secure context; `http://localhost` qualifies, so no flags are needed.

### Reach it from another device (Tailscale)

On a Tailscale node you can expose the local server to the tailnet over HTTPS (still a secure
context, so the source SHA keeps working):

```sh
tailscale serve --bg --https=<port> http://127.0.0.1:8765
```

Then open `https://<node>.<tailnet>.ts.net:<port>/tools/gaia-shape-review/`.

Expose only the tool (including its `versions/` directory and scripts) and `brand/gaia/full.svg`,
not the whole repository — this tool is a review surface and the repo contains local-only state.
A minimal serve root with those paths is enough. Remove the mapping with
`tailscale serve --https=<port> off`.

## What it does

- **Enumerates paths in document order.** Each `<path>` gets a 0-based index for the selected
  version — the same handle `scripts/build-brand-assets.js` uses (`EXPECTED_CANONICAL[*].paths`).
  The header shows that version's path count from `versions/manifest.json` and flags a mismatch.
  The drawn `<circle>` elements are listed separately by id and are *not* part of the path numbering.
- **All three canonical sources share byte-identical geometry**, so a correction recorded against
  `full.svg` applies verbatim to `compact.svg` and `micro.svg`. Review one, correct all three.
- **Zoom/pan canvas** — wheel to zoom at the cursor, drag to pan, `Fit` / `100%` / `±`, and
  zoom-to-shape. Hover shows a `#index · fill` outline; click selects.
- **Calm selection** — selecting a shape on the canvas highlights it and fills in the detail panel
  **without moving the page or the list**. The toolbar **Zoom on select** toggle (on by default)
  controls whether selecting also re-frames the canvas; the detail panel's **Zoom to shape** button
  is always available.
- **Anchors and handles** — absolute and relative `M`/`L`/`H`/`V`/`C`/`Z` path data, including
  human v9 `m`/`c`/`v`/`z`, uses the shared parser. Numbered cyan dots mark anchors; amber dots
  mark cubic control handles. SVG transforms are applied to the overlay. Coral diamonds with a
  cross mark show advisory self-crossings for the selected path, even with **Anchors** off.
- **Suspect geometry** — the header's **suspects N** counts paths with at least one advisory
  finding, not total findings. The accessible **Suspect geometry** toggle filters the list and
  dims other paths; it combines with the fill filter and list search. Dashed coral row badges are
  detector advisories, separate from human annotations. Parsing, metrics and detection run once
  per version load, not during pan, zoom, selection or filtering.
- **Fill filter** — isolate one of the eight palette colors to reduce clutter while reviewing a
  layer.
- **Detail panel** — index, id, fill, `d` length, local bounding box, transform, node/cubic/line
  counts and subpath closure. Findings name their zero-based source segment indices and local
  coordinates. These segment indices refer to the normalized parser sequence, including the
  move and close commands, not the cyan anchor labels or a character offset in `d`.
  The separate **Human annotation** field includes **Intentional — keep** and a free-text note.
  Choosing intentional leaves the advisory visible and records the human decision in a green
  `keep` mark; it does not silently dismiss or rewrite a detector finding.
- **Handoff** — `Export JSON`, `Copy JSON`, `Copy Markdown`, and `Import JSON` (round-trip).
  Annotations autosave to `localStorage`, keyed by source path + source SHA-256, so a new artwork
  revision starts with a clean slate and old revisions are retained.

Keyboard: `↑`/`↓` step through filtered shapes in Review or aligned pairs in Compare; `f` fits
the active canvas (both panes in Compare). List rows also support Enter/Space selection. Wheel,
drag, touch pan and two-finger pinch zoom remain available.

## Versions and comparison

When the private archive's review artifacts are available, review works against a **version**, not
the canonical file. Versions live in `versions/` and are listed by `versions/manifest.json`. Without
them, the tool falls back to the canonical full mark. `brand/gaia/*.svg` stays authoritative for production assets;
the `v9-human` artifact here preserves the original human Inkscape comparison version, distinct
from the sanitized and normalized canonical production family promoted to `brand/gaia/`.

- Switch versions with the header **version** selector — the header names the version file and shows
  its SHA-256, so path indices are always tied to the version you are looking at.
- Annotations autosave keyed by that version's SHA, so each version keeps its own correction set.
- **Compare** mode renders two versions (A/B) side by side, each with independent pan/zoom, plus a
  **Link pan & zoom** toggle to line differences up. Panes stack A above B on narrow screens.
  Changing either version preserves the inspection scale and focal point; when linked, both
  panes synchronize again once loading completes. Resize keeps that same artwork point centered
  instead of fitting the whole mark. **Fit** remains a deliberate action.
- The first comparison defaults A to the current manifest version's **basedOn**, and B to that
  current version: **v8 → v9-human** today. Both selectors remain available for other rounds.
- **True-index alignment** maps paths in document order using normalized fill + transform
  signatures and geometry tie-breaks. Clicking either pane highlights the mapped counterpart,
  not the same numeric row. The pane headers and comparison strip show both true indices,
  node/cubic/line deltas (**B − A**) and the canonical local-geometry category: `identical`,
  `changed same topology`, `changed node/segment count`, `added`, `deleted`, or `unsupported`.
  In this round, **v8 #124 is deleted**; **v8 #125 ↔ v9-human #124**, and the later indices shift
  by one. Arrow-key stepping includes unmatched additions and deletions.
- **Manual blink** shares one artwork canvas while keeping both version headers, true-index
  selection labels and the comparison strip visible. Click **Show B** / **Show A**, or focus that
  button and press Enter/Space, to switch by hand. The visible-version status always names the
  active side. Entry keeps the most recently inspected pane's scale and centered artwork point.
  Pan/zoom is linked while blinking, including resize; the previous link preference is restored
  on exit. If the panes were independent, their exact pre-blink scale and translations are restored
  separately. If linked, exit keeps the current blink inspection point in both panes.
  There is no timer, flashing animation or transition, including with reduced-motion preferences;
  turn Manual blink off to return to the side-by-side or narrow-screen stacked layout.

### Advisory limits

The detector reports consecutive duplicate anchors, zero-length line/cubic chords and proper
self-crossings. Unsupported commands (`S`, `Q`, `T`, `A` and lowercase forms) and invalid syntax
are disclosed; no partial anchor/handle geometry is drawn for those paths. Displayed coordinates
are local SVG units; crossing markers are transformed into the artwork's coordinate space.
An unsupported added/deleted path keeps its membership category but has unavailable metric deltas
and an explicit syntax/unsupported-command disclosure, rather than partial counts.

Findings are **suspect/advisory**, not a verdict about the artwork. Intentional overlaps and loops
can remain; no findings is not approval. Endpoint touches, tangencies and collinear overlaps are
not crossing findings. Adaptive sampling and numeric tolerances can miss small features. These
checks do not judge aesthetic quality, rendered occlusion, gaps between separate shapes or
whole-artwork equivalence. Alignment is an ordered signature match, not semantic identity:
recolors or transform changes can appear as additions/deletions, and reordered/repeated shapes
need human review. Canonical geometry comparison concerns local path coordinates only.

Blink is a visual aid, **not a raster pixel-difference**. This tool performs **no automatic repair,
SVG rewriting, approval or promotion**. Artist edits and canonical promotion remain deliberate
separate steps.

Record a round as `versions/corrections/<round>.json` (the tool's export), then regenerate with the
deterministic applier:

```sh
node versions/apply-corrections.js \
  --base versions/v0-original.svg \
  --corrections versions/corrections/v1-round-1.json \
  --out versions/v1-round-1.svg \
  --overrides versions/corrections/v1-round-1-overrides.json
```

It applies `delete` and `recolor` automatically and geometry changes from an overrides map
(`{ "14": { "d": "…" } }`), writes atomically, and prints the resulting path count and SHA-256.
Add the new version (id, label, file, sha256, bytes, paths, `basedOn`, `corrections`) to
`versions/manifest.json`. Promoting an approved version to `brand/gaia/*.svg` is a separate,
deliberate step that regenerates the full brand pipeline.

## Annotation file shape

```json
{
  "source": "brand/gaia/full.svg",
  "sourceSha256": "14df6815215c2041d765c832743b8b584b5166df0b77dab3470ad4d61a0d861",
  "reviewedAt": "2026-09-28T00:00:00.000Z",
  "totalPaths": 280,
  "shapes": {
    "194": { "action": "fix", "note": "anchor 3 bulges left; smooth it" },
    "242": { "action": "delete", "note": "stray artifact" }
  }
}
```

`action` is one of `ok`, `intentional`, `fix`, `delete`, `recolor`, `merge`, `other`. Only non-`ok`
or non-empty entries are exported; intentional annotations round-trip through autosave, JSON
import and export even without a note. `shapes` retains the existing **human annotations** contract.

Exports also include a separate `analysis` object with schema `gaia-shape-analysis/v1`,
`advisory: true`, a deterministic `summary` (`totalPaths`, `suspectPaths`, `totalFindings`, sorted
`byType`) and a `paths` array in true-index order. Each record contains `index`, `id`, `fill`,
`transform`, `supported`, `metrics`, and the deterministic `findings` array with source indices,
coordinates when available, and reasons. Metrics on unsupported records are parser counts only;
the UI does not present them as complete geometry. Analysis contains no timestamp, DOM node or
human decision. The top-level `reviewedAt` may still vary between exports.

Markdown has separate **Advisory analysis**, **Path metrics** and **Human annotations** sections.
Import requires `source`, `sourceSha256` and `totalPaths` to exactly match the active version.
Every annotation key must be a zero-based integer in that version's path range, every action must
be in the allowlist above, and notes must be text. The entire batch is checked before any decision
or autosave changes. A mismatch or invalid entry rejects the whole import with a visible message;
there is no override. In particular, a v8 handoff cannot attach v8 #124 to v9-human #124.

After those checks, import reads only `shapes`; exported analysis is reference evidence, never
imported as a human annotation or used to override the freshly loaded version's checks. Use the
matching source version for the artist's handoff, not a different revision with similar indices.

Fill/id metadata is displayed as escaped text. Swatches preview only plain hex colors or the
small supported named-color set, never CSS declarations or external URLs; other fills still
appear as text and remain filterable.

## Contract this tool depends on

- Per-version path order and count in the manifest (0-based; v8 has 153, v9-human has 152).
- `path-utils.js` loads synchronously before the analysis UI and app; missing helpers produce a
  visible failure rather than silently falling back to a limited parser.
- The eight-color palette and the `0 0 1024 1024` viewBox, enforced by
  `scripts/build-brand-assets.js`.

If the artwork changes, re-open the page — it always reads the current source and reports its hash.

# Camera history and keeper uploads

Timeline is the single view for camera history and keeper uploads. The later
[Overview and Timeline contract](overview-timeline.md#ui-design-and-interaction) supersedes the
retired separate **Camera & Notes** and **Uploads** views: legacy `tab-observations` links alias
Timeline, and `tab-uploads` links alias Timeline with only Uploads selected.

- Camera, Uploads and Notes are independent native source toggles with `aria-pressed`, initially on.
  No selected source shows a choose-source explanation, not a false empty-history claim.
- **Camera** entries render raw camera projections and their source times. Historical inference
  fields are never rendered. Missing timestamps remain visible as **Needs timestamp review**.
- **Uploads** entries render the original keeper photo and capture time (upload time when
  unavailable). `GET /api/uploads` returns an array of `{filename,url,taken_at,uploaded_at}`, and
  `POST /api/upload` retains its multipart photo contract. There is no queued analysis, provider
  polling, award, sighting, edit-analysis, reanalysis, or report-photo action.
- **Notes** entries render caretaker notes through the existing scoped endpoint, without checkboxes
  or report compilation.
- Only thumbnail URLs appear as image sources. A missing or failed derivative shows an explicit
  preview-unavailable state; the image is still a keyboard-accessible button that opens the original
  in the shared focus-managed lightbox. Entries use existing glass cards, responsive image layouts,
  lazy images, and loading/empty/retry states.
- The Timeline tab's `.upload-dropzone` is the single upload affordance. Tapping or clicking it, or
  pressing Enter/Space, opens the file picker; dropping image files uploads them through the same
  batch path. While a batch uploads the dropzone shows progress and `aria-busy="true"` and ignores
  duplicate activation. State the JPEG limit (25 MiB per file) before selection. A rejected file
  does not skip later eligible files. Report each outcome and the batch total. Retry sends only
  files the server confirms it did not store; on a lost response, check Timeline first.
- Upload batches capture their enclosure before the first request. A switch cannot redirect later
  files to a different enclosure. Late reads cannot replace the current enclosure’s gallery.
  Active batches block accidental page unload. Diagnostics identify the operation, never filenames.
  Storage publishes a private copy under an exclusive name. A collision, copy failure or failed
  staging cleanup cannot authorize removal of an existing original.
- Upload gallery paging remains 24 photos at a time. Showing more moves focus to the first newly
  revealed photo, preserving a keyboard path through the gallery.

Original files and historical records stay untouched by frontend retirement. Original historical
analysis downloads are a separate Owner-only Settings archive, described in
[`retained-frontend.md`](retained-frontend.md).

## Photo storage requirement

The filesystem backing each enclosure's `photos` directory must let the Gaia service create
hard links from its private `photos/.cache` staging area to the same directory's public photos.
Keep both on the same filesystem. This applies to Timeline uploads and the Timeline copy of each
resident reference photo. Gaia completes the private copy before linking it to a new filename;
it never replaces a same-name original or copies directly into a visible file.

If a link is unsupported or denied and no new file appeared, Timeline shows **Storage needs hard
links**. The Owner should check the mount and service permissions before selecting the file again.
Batch Retry excludes that file. If publication cannot be confirmed, check Timeline before resending.

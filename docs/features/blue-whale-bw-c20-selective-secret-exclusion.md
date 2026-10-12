# BW-C20:F selective v2 misplaced-secret exclusion

## Scope

Foundation's misplaced-secret safety requirement adds one shared path policy to selective v2
capture classification and restore-manifest admission. This change does not adopt an incremental
engine, migrate authority schema, activate the archive, or complete BW-C20:F.

The legacy v1 exporter/reader and `isAuthProtectedPath()` remain unchanged. V1's frozen historical
behavior must not be confused with the new selective v2 protection. Specialized profile/continuity
formats retain their separate positive payload contracts.

## Exact policy

Within a selected registered terrarium, any path component matching one of the following patterns
case-insensitively excludes the file or the entire matching directory subtree:

- `.env`, or `.env.` followed by a nonempty variant.
- A component ending in `.key` or `.pem`, including `.key` and `.pem` themselves.
- Exactly `support.log`.

Near matches such as `.environment`, `.env_backup`, `.env.`, `monkey`, and `my_support.log` are
not matched. This is a filename policy, not content scanning or proof that arbitrarily named
credentials are absent. No general hidden-file, SSH-key, or nested-auth wildcard is introduced.

The existing registry selection and unknown-terrarium behavior remains authoritative. Legitimate
safe unclassified data stays included as `core` with `class: unclassified`; the change must not
silently reduce the intended durable backup scope.

## Capture and restore

`lib/auth-data-protection.js` owns the additive shared predicate. Selective v2 classification uses
it before every eligible category and the unclassified fallback. Matching paths return the existing
`auth-protected-paths` reason with `itemize: false`: aggregate counts are allowed, but secret
filenames and canary bytes must not appear in payloads, omissions, or itemized exclusions.

Selective-manifest validation consumes the same classifier. Direct selective v2 restore-path
admission also rejects the same path policy before content reads or writes. This is an additive
selective v2 rule, not a blanket change to the legacy restore-apply helper.

No source file is rewritten, deleted, truncated, or moved by this policy. Pending continuity
reservations remain outside portable authority history and are not deleted by secret exclusion.

An older selective v2 archive containing a now-prohibited path is rejected as a whole, including
its otherwise legitimate animal records. Do not weaken admission or edit the only retained archive
to recover it. Preserve the original; an explicitly reviewed offline salvage procedure must produce
a separate compatible archive before normal restore can proceed. This change supplies no automatic
salvage or permission to manipulate a live source. V1 remains readable under its frozen contract.

The `.key` suffix can also match legitimate files such as Keynote documents. Their exclusion is a
deliberate trade-off of the reviewed filename policy, not content-based credential detection. Rename
or relocate such a source only through an independently authorized normal keeper operation; backup
classification itself never renames or deletes it.

## Evidence and acceptance

Focused generated-fixture tests cover exact/mixed-case matches, directory subtrees, legitimate
near matches, unselected/unregistered privacy reasons, unchanged v1 behavior, shared selective
manifest/path refusal, and real selective export with canary secrets. They verify source bytes
remain unchanged and that exclusions disclose counts rather than secret names or content.

Independent policy/security review and integrated exact-candidate full local validation remain
required before delivery acceptance. The canonical command is
`npm run ci:all -- --scratch-parent <approved-disk-backed-parent>` with the prepared Node 22.22.1
toolset. GitHub Actions is not queried, triggered, awaited, or required.

The bounded policy/security review approved the exact selective v2 scope with no must-fix findings.
Parent verification reproduced 70 passing cases across the four reviewed suites; the earlier five-
suite focused matrix also passed all 73 cases. These focused results are not integrated full-gate
acceptance or complete Foundation qualification.

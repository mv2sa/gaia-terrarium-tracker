# Selected-test source lint execution realms

The selected-test diagnostic lints its complete bounded JavaScript helper closure. It does not
execute helper code or infer a general JavaScript type system. The implementation is in
`scripts/local-ci/test-source-lint*.js`; focused controls are in
`tests/local-ci-test-source-lint.test.js` and
`tests/local-ci-test-source-lint-browser-realms.test.js`.

## Original-source safety remains first

Static imports, fixture-copy relationships, dynamic loader restrictions, canonical paths, symlink
refusal and source/AST/closure limits are checked against the original source before realm planning.
Projection never hides an import or removes a file from the reported closure. Unsupported analysis
fails explicitly; it does not skip a helper or downgrade a diagnostic to a warning.

## Two explicit lint realms

- Ordinary test/helper code retains the explicit CommonJS Node/Jest engine and `no-undef: error`.
- A classified browser callback is independently linted as a script with browser globals, without
  CommonJS, Node or Jest globals. Its parameters and local bindings are available; outer Node captures
  are not implicitly transferred into the browser.
- For the Node pass only, classified callback expressions are replaced in memory by a placeholder
  and whitespace. Source length and LF/CRLF are retained. Receivers, serialized arguments and other
  surrounding Node expressions remain subject to ordinary lint.
- Inline rule-disable comments and ambient ESLint configuration cannot relax either pass.

The browser engine must explicitly be a **script** engine. Checking only its configured global map
is insufficient: CommonJS supplies `module` and `exports` independently of that map. Individual
positive/negative controls exercise the effective behavior, not just configuration properties.

## Narrow reviewed helper-port contract

Only `tests/smoke/trends-loading-helpers.js` has reviewed Page parameter ports, at parameter zero of
these top-level declarations:

- `installChartPaintInstrumentation`
- `assertAllCardsCovered`
- `assertSensorMetadata`
- `collectLayoutMetrics`

Classification checks the Playwright import, the lexical parameter binding and reassignment/shadowing.
Locator provenance is limited to unwritten `const` chains from the reviewed Page's `locator` method.
Supported inline callback boundaries are Page `addInitScript` / `evaluate` and Locator `evaluate`.
Arbitrary receivers, aliases and other callback forms do not acquire browser globals. Unsupported
forms on recognized ports fail closed rather than silently broadening the contract.

This is a reviewed repository-helper contract, not proof that arbitrary objects are genuine Playwright
instances. Receiver-member mutation is not a general object-effect analysis; changes to these helper
ports require explicit review. Do not copy the path/function contract to another helper just to make
an unrelated diagnostic green.

## Diagnostics and acceptance boundaries

Callback diagnostics are mapped back to original file positions. Direct controls cover same-line
callbacks, parameter defaults, UTF-16 Unicode offsets, LF and CRLF. U+2028/U+2029 line-separator
mapping remains a documented diagnostic-location limitation; an unmappable result fails, never passes.

The selected diagnostic still reports actual selected files, omitted stages and unassessed impact.
It does not replace the exact full gate or publish acceptance. In particular, the public readiness
projection deliberately retains `ready:false` and `fullGateRequired:true`; neither realm support nor
a passing selected-source replay grants source-publication or deployment authority.

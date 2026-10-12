// Stylelint configuration (Project Sane Tiger).
//
// CSS linter of the multi-language lint suite. Now BLOCKING: `npm run lint:css` runs in the
// node-tests CI job (findings fail the build). Graduated from the warn-only lint job once its
// findings hit zero.
//
// Uses stylelint-config-recommended (errors-only) rather than -config-standard on purpose: the
// standard preset is dominated by notation/formatting preferences (~1300 findings here, mostly
// color-function/alpha-value notation) that would drown the real signal, whereas recommended
// surfaces genuine problems (deprecated properties/values, duplicate selectors, invalid values) —
// the same deliberately-tiny, high-signal stance as the JS/Python linters.
export default {
  extends: 'stylelint-config-recommended',
  ignoreFiles: [
    // Generated bundle (scripts/build-css.js output); lint the 16 source partials in public/css/ instead.
    'public/index.css',
    'node_modules/**',
    'dist/**',
    'coverage/**'
  ],
  rules: {
    // Advisory source-ordering rule, deliberately disabled. Every occurrence in this codebase is an
    // intentional base-vs-more-specific-context pair (e.g. `.sidebar-nav .tab-btn` before base
    // `.tab-btn`, or `.card:hover` before `.card`), where the *specificity* — not source order —
    // already resolves the cascade, so the reported "descending specificity" has no visual effect.
    // Reordering those blocks across the partials would churn the visual baselines for zero
    // correctness benefit. All genuine-correctness rules in stylelint-config-recommended stay active.
    'no-descending-specificity': null
  }
};
